"""M26 Tesseract-first hybrid with a selective PaddleOCR fallback (experimental; NOT exposed in the normal CLI).

1. Trigger policy (pure, deterministic): from the FINISHED Tesseract result of one panel (classification, rows and their statuses,
   numeric-token confidence, servings header, segments) decide whether PaddleOCR reads that panel's crop. No truth, no product ids.
   - ``t1``: a likely-label panel with a dense table (>= DENSE_MIN_AMOUNT_ROWS amount-bearing rows) whose read is weak: at least
     UNTRUSTED_FRAC_MIN of the amount-bearing rows untrusted, or digit-token confidence below NUMERIC_CONF_MAX. A sparse panel
     (few rows, e.g. a one-ingredient Supplement Facts) never triggers on row counts.
   - ``t2``: ``t1`` OR a likely-label panel with a recognised heading whose servings-per-container header is missing or was
     nulled by a conflict gate.
2. PaddleOCR (M25 adapter) reads the SAME crop pixels as the Tesseract read (the preprocessed crop, or the preprocessed whole
   image when the whole image was chosen): ``base`` (default: one read), optionally a second read (``upscale_2x`` for small text,
   else ``otsu``) within the caps. Each read is parsed independently by the existing parser and the M22-M24 gates; the variant
   gate compares the chosen Paddle read with the other Paddle read and the UN-gated Tesseract reads of the same crop. Caps: Paddle-read crops per image, total
   OCR calls per image (Tesseract + Paddle), per-image and per-run Paddle wall time INCLUDING worker startup/restart, reply size.
   Any Paddle error/timeout/invalid output -> the Tesseract result unchanged plus a fallback reason in the ``hybrid`` block.
3. Combination (fail-closed): trusted Tesseract rows are kept unless ANY Paddle read (any confidence) reads the same nutrient with
   a different amount/unit/comparator, a different known basis, or the same table line as a credibly different nutrient ->
   untrusted (``hybrid_engine_disagreement``) and the key is disputed in every overlapping output panel. A trusted Paddle row may
   fill a nutrient Tesseract did not trust only when it passed the variant gate (another read of the crop, either engine, read the
   same amount text + unit), all Paddle reads agree, no Tesseract read of an
   overlapping region (any variant, any confidence, incl. the whole image) reads it differently, and the panels are not split
   into different products. Rows are copied whole from one engine (never assembled from both). Agreement never raises trust.
   Servings: Tesseract's are kept; a different Paddle count -> null (``hybrid_servings_disagreement``); a Paddle count is used
   only when no Tesseract read has any count and >= 2 Paddle reads agree (``servings_from_paddle``). Derived per-container amounts
   only combine a row and a servings count from the same engine.
With the hybrid disabled, or PaddleOCR unavailable at run start, the report is byte-identical to the Tesseract report."""
from __future__ import annotations

import math
import re
import time
from dataclasses import dataclass, field
from typing import Any, Callable

from PIL import Image

from .classify import classify_crop, variant_quality
from .models import OcrResult, Panel, Row, Word
from .names import nutrient_key
from .ocr import MAX_VARIANT_PIXELS, MAX_WORDS, SMALL_TEXT_PX, OcrError, render_variant, variant_feasible
from .paddle_ocr import STARTUP_TIMEOUT_S, availability, get_session, lines_to_words, provenance as paddle_provenance
from .parse import cluster_lines, parse_panel

POLICIES = ("t1", "t2")
DENSE_MIN_AMOUNT_ROWS = 8
UNTRUSTED_FRAC_MIN = 0.5
NUMERIC_CONF_MAX = 0.75
PADDLE_VARIANTS = ("base", "otsu")  # the second read follows the M22 variant plan: upscale_2x for small text (if feasible), else otsu
MAX_PADDLE_LINES = 2000
_TRUSTED = ("present", "zero", "less_than")
_SERVINGS_GATES = ("servings_variant_disagreement", "servings_line_gated", "hybrid_servings_disagreement")
FLAG_CONFLICT = "hybrid_engine_disagreement"
FLAG_SERVINGS = "hybrid_servings_disagreement"
FLAG_FILLED = "filled_from_paddle"
FLAG_SERVINGS_FROM_PADDLE = "servings_from_paddle"

Reader = Callable[[Image.Image, float, float], list[dict[str, Any]]]  # (image, read timeout s, startup timeout s) -> lines


# ---------------------------------------------------------------- 1. trigger policy (pure)

@dataclass(frozen=True)
class Decision:
    trigger: bool
    reason: str
    metrics: dict[str, Any]


def tesseract_metrics(cls, panel: Panel | None, ocr: OcrResult | None) -> dict[str, Any]:
    """Runtime evidence of one finished Tesseract panel (counts and ratios only, no text)."""
    rows = panel.rows if panel is not None else []
    amount = [r for r in rows if r.amount_text is not None]
    untrusted = [r for r in amount if r.status not in _TRUSTED]
    nums = [w.conf for w in (ocr.words if ocr is not None else []) if any(c.isdigit() for c in w.text)]
    spc = panel.servings_per_container if panel is not None else None
    if spc is not None and spc.value is not None:
        servings = "present"
    elif spc is not None and set(spc.flags) & set(_SERVINGS_GATES):
        servings = "conflicted"
    else:
        servings = "missing"
    return {
        "label": cls.label if cls is not None else None,
        "heading": cls.features.heading if cls is not None else None,
        "amount_rows": len(amount),
        "untrusted_amount_rows": len(untrusted),
        "untrusted_frac": round(len(untrusted) / len(amount), 3) if amount else 0.0,
        "numeric_conf": round(sum(nums) / len(nums) / 100.0, 3) if nums else 0.0,
        "servings": servings,
        "segments": len(panel.segment_boundaries) + 1 if panel is not None else 0,
    }


def decide(policy: str, cls, panel: Panel | None, ocr: OcrResult | None) -> Decision:
    if policy not in POLICIES:
        raise ValueError(f"unknown hybrid policy {policy!r}")
    m = tesseract_metrics(cls, panel, ocr)
    if panel is None or m["label"] != "likely_label":
        return Decision(False, "not_likely_label", m)
    dense = m["amount_rows"] >= DENSE_MIN_AMOUNT_ROWS
    if dense and m["untrusted_frac"] >= UNTRUSTED_FRAC_MIN:
        return Decision(True, "t1:dense_table_mostly_untrusted", m)
    if dense and m["numeric_conf"] < NUMERIC_CONF_MAX:
        return Decision(True, "t1:dense_table_low_numeric_conf", m)
    if policy == "t2" and m["heading"] is not None and m["servings"] != "present":
        return Decision(True, f"t2:servings_header_{m['servings']}", m)
    return Decision(False, "sparse_table" if not dense else "table_read_ok", m)


# ---------------------------------------------------------------- configuration and per-run state

@dataclass(frozen=True)
class HybridConfig:
    policy: str
    max_invocations: int = 1  # panels (crops) read by PaddleOCR per image
    paddle_variants: int = 1  # reads per invocation: base, then (2) upscale_2x for small text else otsu; dev tie-break chose 1
    max_total_ocr_calls: int = 14  # per image, Tesseract + PaddleOCR
    max_image_s: float = 60.0  # PaddleOCR wall time per image, incl. worker startup/restart
    max_total_s: float = 600.0  # PaddleOCR wall time per run
    timeout_s: float = 30.0  # per PaddleOCR read
    reader: Reader | None = None  # tests inject a fake; default: the M25 worker session

    def __post_init__(self) -> None:
        if self.policy not in POLICIES:
            raise ValueError(f"unknown hybrid policy {self.policy!r}")
        if not 1 <= self.paddle_variants <= len(PADDLE_VARIANTS) or self.max_invocations < 0:
            raise ValueError("invalid hybrid caps")

    def parameters(self) -> dict[str, int | float | str]:
        return {"hybrid_policy": self.policy, "hybrid_max_invocations": self.max_invocations, "hybrid_paddle_variants": self.paddle_variants,
                "hybrid_max_total_ocr_calls": self.max_total_ocr_calls, "hybrid_max_image_s": self.max_image_s,
                "hybrid_max_total_s": self.max_total_s}


@dataclass
class HybridRun:
    config: HybridConfig
    unavailable: str | None = None  # PaddleOCR unavailable at run start: hybrid not engaged, report byte-identical
    spent_s: float = 0.0
    invocations: int = 0
    calls: int = 0
    versions: dict[str, str] = field(default_factory=dict)

    @classmethod
    def start(cls, config: HybridConfig) -> "HybridRun":
        return cls(config=config, unavailable=None if config.reader is not None else availability())

    @property
    def engaged(self) -> bool:
        return self.unavailable is None

    def read(self, im: Image.Image, timeout_s: float, startup_s: float) -> list[dict[str, Any]]:
        if self.config.reader is not None:
            return self.config.reader(im, timeout_s, startup_s)
        s = get_session()
        try:
            return s.read_lines(im, timeout_s, startup_timeout_s=startup_s)
        finally:
            self.versions = dict(s.versions)


def validate_lines(lines: Any) -> list[dict[str, Any]]:
    """Reject anything that is not the adapter contract (bounded list of {text: str, score: 0..1, box: 4 finite numbers})."""
    if not isinstance(lines, list) or len(lines) > MAX_PADDLE_LINES:
        raise ValueError("paddle reply is not a bounded list of lines")
    for ln in lines:
        if not isinstance(ln, dict) or not isinstance(ln.get("text"), str) or len(ln["text"]) > 500:
            raise ValueError("paddle line without text")
        sc, box = ln.get("score"), ln.get("box")
        if isinstance(sc, bool) or not isinstance(sc, (int, float)) or not 0.0 <= float(sc) <= 1.0:
            raise ValueError("paddle line score out of range")
        if (not isinstance(box, list) or len(box) != 4 or any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v)
                                                               for v in box)):
            raise ValueError("paddle line box invalid")
    return lines


# ---------------------------------------------------------------- 2. Paddle reads of one crop

def _paddle_read(lines: list[dict[str, Any]], scale: float, transform: str, index: int, rules: float, versions: dict[str, str],
                *, split_glued: bool = False) -> dict:
    words: list[Word] = lines_to_words(lines, scale, split_glued=split_glued)
    truncated = len(words) > MAX_WORDS
    words = words[:MAX_WORDS]
    ln = cluster_lines(words)
    mean_conf = round(sum(w.conf for w in words) / len(words), 1) if words else None
    ocr = OcrResult(engine="paddle", psm=None, word_count=len(words), truncated=truncated, mean_conf=mean_conf, source=None, words=words, lines=ln,
                    provenance=paddle_provenance(versions))
    panel, sig = parse_panel(words, ln)
    texts = [x.text for x in ln]
    cls, ev = classify_crop(sig, panel, texts, words, mean_conf, rules)
    return dict(index=index, transform=transform, psm=None, extra=1.0, ocr=ocr, panel=panel, sig=sig, cls=cls, ev=ev, texts=texts,
                quality=variant_quality(ev), rules=rules)


# ---------------------------------------------------------------- 3. combination (fail-closed)

def _rv(r: Row):
    from .pipeline import _read_value
    return _read_value(r)


def _key(r: Row) -> str:
    return nutrient_key(r.name, r.suggested_nutrient_id)


def _same_line(a, b) -> bool:
    """Two row boxes (same coordinate frame) on the same table line: vertical centre of one inside the other, and horizontal
    overlap >= half of the narrower box."""
    ca, cb = a.top + a.height / 2, b.top + b.height / 2
    if not (b.top <= ca <= b.top + b.height or a.top <= cb <= a.top + a.height):
        return False
    ov = min(a.left + a.width, b.left + b.width) - max(a.left, b.left)
    return ov >= 0.5 * max(1, min(a.width, b.width))


_DIGITS_RE = re.compile(r"\d+")


def _identity_clash(mine: Row, other: Row) -> bool:
    """``other`` sits on the same table line as ``mine`` but names a different nutrient credibly: its name is recognised (not
    flagged ``unrecognized_nutrient_name``) or the digit tokens of the names differ ("B1" vs "B12", "B6" vs "B12")."""
    if _key(mine) == _key(other) or not _same_line(mine.bbox, other.bbox):
        return False
    return "unrecognized_nutrient_name" not in other.flags or _DIGITS_RE.findall(mine.name) != _DIGITS_RE.findall(other.name)


def _readings(panels: list[Panel]) -> dict[str, set]:
    out: dict[str, set] = {}
    for p in panels:
        for r in p.rows:
            v = _rv(r)
            if v is not None:
                out.setdefault(_key(r), set()).add(v)
    return out


def _bases(panels: list[Panel]) -> dict[str, set]:
    out: dict[str, set] = {}
    for p in panels:
        for r in p.rows:
            if _rv(r) is not None and r.basis != "unknown":
                out.setdefault(_key(r), set()).add(r.basis)
    return out


def _internal_disputes(panels: list[Panel]) -> set[str]:
    """Keys read with more than one distinct (comparator, value, unit) across the reads (any row, segment, basis, confidence)."""
    return {k for k, vals in _readings(panels).items() if len(vals) > 1}


def _servings_values(panels: list[Panel]) -> set[float]:
    vals: set[float] = set()
    for p in panels:
        spc = p.servings_per_container
        if spc is not None and spc.value is not None:
            vals.add(spc.value)
        for h in p.segment_headers:
            if h.servings_per_container is not None and h.servings_per_container.value is not None:
                vals.add(h.servings_per_container.value)
    return vals


def _own_header_segments(p: Panel) -> int:
    if not p.segment_headers:
        return 1
    return sum("no_own_header" not in h.flags for h in p.segment_headers)


def combine(target: Panel, t_frame_reads: list[Panel], t_overlap_reads: list[Panel], t_disputed: dict[str, set],
            p_chosen: Panel | None, p_reads: list[Panel], *, paddle_variant: str) -> dict[str, Any]:
    """Mutates ``target`` (the finished Tesseract panel). ``t_frame_reads``: the UN-gated Tesseract reads of the same crop (same
    coordinate frame); ``t_overlap_reads``: every Tesseract read of an overlapping region (incl. the frame reads and the whole
    image); ``p_chosen``: the gated Paddle read (None when Paddle did not classify the crop as a label); ``p_reads``: the UN-gated
    Paddle reads. Returns the disputes to propagate and a summary of what changed."""
    from .pipeline import _derive_gated

    p_vals = _readings(p_reads)
    p_bases = _bases(p_reads)
    p_rows = [r for p in p_reads for r in p.rows]
    t_vals = _readings(t_overlap_reads)
    t_bases = _bases(t_overlap_reads)
    disputes: dict[str, set] = {}
    conflicts: list[dict[str, Any]] = []
    flags = set(target.flags)
    # -- conflicts on trusted Tesseract rows (segment-aware only when both engines segment the panel the same way)
    aligned = [p for p in p_reads if len(p.segment_boundaries) == len(target.segment_boundaries)] if target.segment_boundaries else []
    for r in target.rows:
        if r.status not in _TRUSTED:
            continue
        k = _key(r)
        mine = _rv(r) or (r.comparator, r.amount, r.unit)
        if target.segment_boundaries and len(aligned) == len(p_reads):
            theirs = {v for p in aligned for x in p.rows if _key(x) == k and x.segment_index == r.segment_index for v in [_rv(x)] if v is not None}
        else:
            theirs = p_vals.get(k, set())
        why = None
        if theirs - {mine}:
            why = "amount_unit"
        elif r.basis != "unknown" and p_bases.get(k, set()) - {r.basis}:
            why = "basis"
        else:
            other = next((x for x in p_rows if _identity_clash(r, x)), None)
            if other is not None:
                why = "identity"
                ov = _rv(other)
                if ov is not None:
                    theirs = theirs | {ov}
        if why is None:
            continue
        r.status, r.amount = "unparsed", None
        r.flags = sorted(set(r.flags) | {FLAG_CONFLICT})
        flags.add(FLAG_CONFLICT)
        disputes.setdefault(k, set()).update({mine} | theirs)
        conflicts.append({"key": k, "kind": why})
    # -- a key read differently by the two engines on this crop (any confidence), or differently by the Paddle reads, is disputed
    #    even when no trusted Tesseract row carried it (no fill may use it; overlapping panels are gated on it)
    t_frame_vals = _readings(t_frame_reads)
    for k, vals in p_vals.items():
        if len(vals) > 1 or t_frame_vals.get(k, set()) - vals:
            disputes.setdefault(k, set()).update(vals | t_frame_vals.get(k, set()))
    # -- fills
    filled: list[str] = []
    skipped: dict[str, int] = {}

    def skip(why: str) -> None:
        skipped[why] = skipped.get(why, 0) + 1

    # fills need a second read of the crop for the variant gate (another Paddle read or a Tesseract read of the same crop)
    fill_ok = (p_chosen is not None and len(p_reads) + len(t_frame_reads) >= 2 and not target.segment_boundaries and _own_header_segments(p_chosen) <= 1)
    if p_chosen is not None and not fill_ok:
        skip("fills_disabled:" + ("single_read" if len(p_reads) + len(t_frame_reads) < 2 else "segmented_panel"))
    have = {_key(r) for r in target.rows if r.status in _TRUSTED}
    p_disputed = _internal_disputes(p_reads)
    if fill_ok:
        assert p_chosen is not None
        frame_rows = [x for p in t_frame_reads for x in p.rows]
        for q in p_chosen.rows:
            if q.status not in _TRUSTED or q.unit is None:
                continue
            k = _key(q)
            qv = _rv(q)
            if k in have:
                continue
            if qv is None:
                skip("no_reading"); continue  # noqa: E702
            if k in disputes or k in t_disputed or k in p_disputed:
                skip("disputed"); continue  # noqa: E702
            if p_vals.get(k, set()) != {qv} or t_vals.get(k, set()) - {qv}:
                skip("conflicting_read"); continue  # noqa: E702
            if q.basis != "unknown" and (t_bases.get(k, set()) | p_bases.get(k, set())) - {q.basis}:
                skip("conflicting_basis"); continue  # noqa: E702
            if any(_identity_clash(q, x) for x in frame_rows):
                skip("identity_conflict"); continue  # noqa: E702
            row = q.model_copy(update={"index": 0, "segment_index": 0, "flags": sorted(set(q.flags) | {FLAG_FILLED, f"{FLAG_FILLED}:{paddle_variant}"})})
            old = next((i for i, x in enumerate(target.rows) if _key(x) == k and x.status not in _TRUSTED and FLAG_FILLED not in x.flags), None)
            if old is not None:
                target.rows[old] = row
            else:
                target.rows.append(row)
            have.add(k)
            filled.append(k)
        if filled:
            flags.add("rows_filled_from_paddle")
        for i, r in enumerate(target.rows):
            r.index = i
    # -- servings
    servings = "kept"
    pv = _servings_values(p_reads)
    spc = target.servings_per_container
    heads = [("top", spc)] + [(h.segment_index, h.servings_per_container) for h in target.segment_headers]

    def null(s):
        return s.model_copy(update={"value": None, "approximate": False, "flags": sorted(set(s.flags) | {FLAG_SERVINGS})})

    if any(s is not None and s.value is not None and pv - {s.value} for _, s in heads):
        target.servings_per_container = null(spc) if spc is not None and spc.value is not None and pv - {spc.value} else spc
        for h in target.segment_headers:
            if h.servings_per_container is not None and h.servings_per_container.value is not None and pv - {h.servings_per_container.value}:
                h.servings_per_container = null(h.servings_per_container)
        flags.add(FLAG_SERVINGS)
        servings = "nulled_on_disagreement"
    elif (spc is None or spc.value is None) and not target.segment_boundaries and p_chosen is not None and len(p_reads) >= 2:
        pc = p_chosen.servings_per_container
        gated = spc is not None and set(spc.flags) & set(_SERVINGS_GATES)
        n_with = sum(p.servings_per_container is not None and p.servings_per_container.value is not None for p in p_reads)
        why = None
        if pc is None or pc.value is None or set(pc.flags) & set(_SERVINGS_GATES):
            why = "paddle_none_or_gated"
        elif gated:
            why = "tesseract_gated"
        elif pv != {pc.value} or n_with != len(p_reads):
            why = "paddle_reads_disagree_or_missing"
        elif _servings_values(t_overlap_reads):
            why = "tesseract_read_a_count"
        elif _own_header_segments(p_chosen) > 1:
            why = "paddle_split_panel"
        if why is None:
            target.servings_per_container = pc.model_copy(update={"flags": sorted(set(pc.flags) | {FLAG_SERVINGS_FROM_PADDLE})})
            flags.add(FLAG_SERVINGS_FROM_PADDLE)
            servings = "from_paddle"
        else:
            servings = "not_filled:" + why
    target.flags = sorted(flags)
    # -- derived per-container amounts: row and servings count from the same engine only
    _derive_gated(target)
    s_paddle = servings == "from_paddle"
    by_index = {r.index: r for r in target.rows}
    def same_engine(c) -> bool:
        if not c.derived:
            return True
        src = c.derived_from.per_serving_row_index if c.derived_from is not None else c.source_row_index
        if src is None or src not in by_index:
            return False  # provenance unknown: dropped (fail closed)
        return (FLAG_FILLED in by_index[src].flags) == s_paddle

    target.container_amounts = [c for c in target.container_amounts if same_engine(c)]
    return dict(disputes=disputes, conflicts=conflicts, filled=filled, skipped=dict(sorted(skipped.items())), servings=servings)


# ---------------------------------------------------------------- orchestration for one image

def _row_prov(panel: Panel, label: str, *, crop_id: str, frame: str, trigger: str, t_variant: str, paddle: dict[str, str] | None) -> list[dict]:
    out = []
    for r in panel.rows:
        fromp = FLAG_FILLED in r.flags
        src = next((f.split(":", 1)[1] for f in r.flags if f.startswith(FLAG_FILLED + ":")), None)
        p: dict[str, Any] = {"panel": label, "row_index": r.index, "engine": "paddle" if fromp else "tesseract", "crop_id": crop_id,
                             "variant": src if fromp else t_variant, "coordinate_frame": frame, "source_text": r.original_text, "trigger": trigger}
        if fromp and paddle:
            p["model"] = f"{paddle.get('det_model')}+{paddle.get('rec_model')}"
            p["version"] = paddle.get("paddleocr_version", "unknown")
            p["line_index_frame"] = "paddle_read"
        if FLAG_CONFLICT in r.flags:
            p["conflict"] = FLAG_CONFLICT
        out.append(p)
    return out


def apply(hrun: HybridRun, *, entries: list[dict], best: dict, extra: list[dict], whole_im: Image.Image, whole_scale: float,
          tesseract_calls: int) -> tuple[dict | None, list[dict]]:
    """Run the policy on the finished Tesseract result of one image. Returns (the ``hybrid`` block for the image result, or None
    when nothing triggered / the hybrid is not engaged; a trace for the benchmark). Mutates the output panels in place."""
    from .pipeline import _apply_crop_disputes, _gate_crop_panel, _overlaps

    cfg = hrun.config
    trace: list[dict] = []
    targets = [("main", best)] + [(f"extra:{i}", x) for i, x in enumerate(extra)]
    chosen: list[tuple[str, dict, Decision]] = []
    for label, x in targets:
        d = decide(cfg.policy, x["cls"], x["panel"], x["ocr"])
        trace.append({"panel": label, "triggered": d.trigger, "reason": d.reason, "metrics": d.metrics})
        if d.trigger and len(chosen) < cfg.max_invocations:
            chosen.append((label, x, d))
    if not hrun.engaged:
        for t in trace:
            t["fallback"] = f"paddle_unavailable: {hrun.unavailable}" if t["triggered"] else None
        return None, trace
    if not chosen:
        return None, trace
    started = time.monotonic()
    calls_left = cfg.max_total_ocr_calls - tesseract_calls
    blocks: list[dict] = []
    all_rows: list[dict] = []
    for label, x, d in chosen:
        is_whole = x is entries[0]
        crop_id = "whole_image" if is_whole else f"candidate:{next(i for i, o in enumerate(entries) if o is x) - 1}"
        frame = "original_pixels" if is_whole else "crop_pixels"
        blk: dict[str, Any] = {"panel": label, "crop_id": crop_id, "coordinate_frame": frame, "trigger": d.reason, "paddle_reads": [],
                               "status": "fallback", "fallback_reason": None}
        blocks.append(blk)
        img, scale = (whole_im, whole_scale) if is_whole else (x["cim"], x["cpre"].scale)
        rules = 0.0 if is_whole else x["cand"].features.get("rules", 0.0)
        reads: list[dict] = []
        fail = None
        n_reads = min(cfg.paddle_variants, calls_left)
        if n_reads < 1:
            fail = "ocr_call_cap"
        if is_whole:
            hts = sorted(w.height * scale for w in x["ocr"].words)
            small = bool(hts) and hts[len(hts) // 2] < SMALL_TEXT_PX
        else:
            small = bool(x.get("small_text"))
        plan = ["base", "upscale_2x" if small and variant_feasible(img, "upscale_2x") else "otsu"]
        blk["paddle_plan"] = plan[:max(n_reads, 0)]
        for j, transform in enumerate(plan[:max(n_reads, 0)]):
            img_left = cfg.max_image_s - (time.monotonic() - started)
            run_left = cfg.max_total_s - hrun.spent_s - (time.monotonic() - started)
            left = min(img_left, run_left)
            if left <= 0:
                if j == 0:
                    fail = "paddle_image_time_cap" if img_left <= run_left else "paddle_total_time_cap"
                break
            if j > 0 and reads and blk["paddle_reads"][0]["wall_s_est"] > left:
                break  # the second read would not fit in the remaining budget (a skipped read is not an error)
            vim, extra_scale = render_variant(img, transform)
            if vim.size[0] * vim.size[1] > MAX_VARIANT_PIXELS:
                fail = "paddle_pixel_cap"
                break
            t0 = time.monotonic()
            try:
                lines = validate_lines(hrun.read(vim, min(cfg.timeout_s, left), min(STARTUP_TIMEOUT_S, left)))
                hrun.calls += 1
                calls_left -= 1
                rd = _paddle_read(lines, scale * extra_scale, transform, j, rules, hrun.versions)
            except OcrError as exc:
                hrun.calls += 1
                calls_left -= 1
                fail = f"paddle_{exc.code}"
                break
            except (ValueError, KeyError, TypeError):
                hrun.calls += 1
                calls_left -= 1
                fail = "paddle_invalid_output"
                break
            reads.append(rd)
            blk["paddle_reads"].append({"variant": transform, "lines": len(lines), "words": rd["ocr"].word_count,
                                        "trusted_rows": sum(r.status in _TRUSTED for r in rd["panel"].rows), "segments": len(rd["panel"].segment_boundaries) + 1,
                                        "classification": rd["cls"].label, "wall_s_est": round(time.monotonic() - t0, 3)})
        if fail is None and time.monotonic() - started > cfg.max_image_s:
            fail = "paddle_image_time_cap"
        hrun.invocations += 1
        for pr in blk["paddle_reads"]:
            pr.pop("wall_s_est", None)  # wall time stays out of the report (deterministic output); the benchmark measures it
        if fail is not None or not reads:
            blk["fallback_reason"] = fail or "no_paddle_read"
            continue
        # Tesseract reads: the UN-gated reads of this crop (same frame) and of every overlapping entry (any frame)
        if is_whole:
            frame_reads = [_reparse(entries[0]["ocr"])]
        else:
            frame_reads = [r["panel"] for r in x.get("raw_runs", [])]
        overlap = list(frame_reads)
        for o in entries:
            if o is x or not _overlaps(o["box"], x["box"]):
                continue
            if o is entries[0]:
                overlap.append(_reparse(o["ocr"]))
            else:
                overlap += [r["panel"] for r in o.get("raw_runs", [])]
        # independent parse + the M22 gates (chosen = best bounded quality, ties: the earlier read). The variant gate compares the
        # chosen Paddle read with the other Paddle read AND the un-gated Tesseract reads of the same crop: a Paddle row needs another
        # read of the crop with the same amount text + unit (``ocr_variant_uncorroborated`` otherwise) and is dropped when another
        # trusted read disagrees. The row keeps Paddle's own trust (flagged ``filled_from_paddle``), never "verified".
        raw = [dict(r, panel=r["panel"].model_copy(deep=True)) for r in reads]
        pch = max(reads, key=lambda r: (r["quality"], -r["index"]))
        _gate_crop_panel(pch, [raw[i] for i, r in enumerate(reads) if r is not pch]
                         + [dict(panel=p.model_copy(deep=True)) for p in frame_reads])
        pcls, _ = classify_crop(pch["sig"], pch["panel"], pch["texts"], pch["ocr"].words, pch["ocr"].mean_conf, pch["rules"])
        p_chosen = pch["panel"] if pcls.label == "likely_label" else None
        for pr in blk["paddle_reads"]:
            pr["chosen"] = pr["variant"] == pch["transform"]
        res = combine(x["panel"], frame_reads, overlap, x.get("disputed") or {}, p_chosen, [r["panel"] for r in raw],
                      paddle_variant=pch["transform"])
        blk.update(status="combined", fallback_reason=None, paddle_classification=pcls.label,
                   paddle_trusted_after_gates=sum(r.status in _TRUSTED for r in pch["panel"].rows),
                   paddle_gate_flags=sorted({f for r in pch["panel"].rows for f in r.flags if f.startswith(("ocr_variant", "negative_context", "per_container"))}), conflicts=res["conflicts"], filled_keys=res["filled"],
                   fill_skips=res["skipped"], servings=res["servings"], disputed_keys=sorted(res["disputes"]))
        # disputes propagate to every OTHER output panel overlapping this crop (as the crop-dispute mechanism does)
        if res["disputes"]:
            for _, y in targets:
                if y is not x and y["panel"] is not None:
                    _apply_crop_disputes(y["panel"], y["box"], [dict(box=x["box"], disputed=res["disputes"])], flag=FLAG_CONFLICT)
        t_variant = "whole_image" if is_whole else f"{x.get('variant')}:psm{x['ocr'].psm}"
        all_rows += _row_prov(x["panel"], label, crop_id=crop_id, frame=frame, trigger=d.reason, t_variant=t_variant,
                              paddle=paddle_provenance(hrun.versions))
    hrun.spent_s += time.monotonic() - started
    block = {"policy": cfg.policy, "engine": "tesseract+paddle", "paddle": paddle_provenance(hrun.versions), "trigger": trace, "targets": blocks,
             "rows": all_rows, "paddle_calls": sum(len(b["paddle_reads"]) for b in blocks)}
    for t in trace:
        t["fallback"] = next((b["fallback_reason"] for b in blocks if b["panel"] == t["panel"]), None)
    return block, trace


def _reparse(ocr: OcrResult | None) -> Panel:
    """The UN-gated parse of a whole-image Tesseract read (the output panel may be None for a non-label or carry gate flags)."""
    if ocr is None:
        return Panel(servings_per_container=None, serving_size=None, columns=[], segment_boundaries=[], segment_headers=[], rows=[],
                     ignored_text=[], container_amounts=[], flags=[])
    panel, _ = parse_panel(ocr.words, ocr.lines)
    return panel


__all__ = ["Decision", "HybridConfig", "HybridRun", "POLICIES", "apply", "combine", "decide", "tesseract_metrics", "validate_lines"]
