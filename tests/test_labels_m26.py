"""M26: Tesseract-first hybrid with a selective PaddleOCR fallback. Synthetic data only (invented label text on a character grid);
PaddleOCR is replaced by fake readers / a fake worker except for one real-model smoke test (skipped when the assets are absent)."""
from __future__ import annotations

import json
import sys
import time

import pytest
from PIL import Image, ImageDraw, ImageFont

from labels_support import make_png, words_from_text
from value_scope.labels import benchmark, paddle_ocr
from value_scope.labels import hybrid as H
from value_scope.labels import pipeline as P
from value_scope.labels.classify import classify
from value_scope.labels.derive import apply_derivation
from value_scope.labels.models import OcrResult
from value_scope.labels.ocr import OcrError
from value_scope.labels.paddle_ocr import lines_to_words
from value_scope.labels.parse import cluster_lines, parse_panel

TRUSTED = ("present", "zero", "less_than")
HEAD = "Supplement Facts\nServing Size 1 Capsule\nServings Per Container 30\nAmount Per Serving   % Daily Value\n"
HEAD_NO_SPC = "Supplement Facts\nServing Size 1 Capsule\nAmount Per Serving   % Daily Value\n"
DENSE = "".join(f"{n} {v} mg {p}%\n" for n, v, p in (("Zinc", 11, 100), ("Copper", 2, 200), ("Iron", 8, 44), ("Calcium", 200, 15),
                                                    ("Magnesium", 100, 24), ("Potassium", 99, 2), ("Sodium", 10, 1), ("Manganese", 2, 87),
                                                    ("Chromium", 3, 9), ("Selenium", 5, 9)))


# ---------------------------------------------------------------- helpers

def p_lines(block: str, score: float = 0.95) -> list[dict]:
    """Paddle-style LINE boxes on the same grid as labels_support.words_from_text (x = 40 + col*12, top = 20 + line*40)."""
    out = []
    for i, line in enumerate(block.strip("\n").splitlines()):
        x = 40
        for chunk in line.split("|"):
            if chunk.strip():
                start = len(chunk) - len(chunk.lstrip())
                out.append({"text": chunk.strip(), "score": score,
                            "box": [x + start * 12, 20 + i * 40, x + (start + len(chunk.strip())) * 12, 44 + i * 40]})
            x += (len(chunk) + 1) * 12
    return out


def t_parse(block: str, conf: float = 95.0):
    words = words_from_text(block, conf=conf)
    lines = cluster_lines(words)
    panel, sig = parse_panel(words, lines)
    return words, lines, panel, sig


def p_parse(block: str, score: float = 0.95):
    words = lines_to_words(p_lines(block, score), 1.0)
    panel, _ = parse_panel(words, cluster_lines(words))
    return panel


def t_entry(block: str, conf: float = 95.0) -> dict:
    words, lines, panel, sig = t_parse(block, conf)
    mean = round(sum(w.conf for w in words) / len(words), 1) if words else None
    cls = classify(sig, len(words), mean)
    ocr = OcrResult(engine="tesseract", psm=6, word_count=len(words), truncated=False, mean_conf=mean, source=None, words=words, lines=lines)
    if cls.label == "likely_label":
        apply_derivation(panel)
    else:
        panel = None
    return dict(box=(0, 0, 1000, 1000), score=1.0, method="whole_image", ocr=ocr, cls=cls, panel=panel, crop=None, reason=None)


class FakeReader:
    def __init__(self, *replies):
        self.replies = list(replies)
        self.calls = 0

    def __call__(self, im, timeout_s, startup_s):
        self.calls += 1
        r = self.replies[min(self.calls - 1, len(self.replies) - 1)]
        if isinstance(r, Exception):
            raise r
        return r


def run_apply(t_block: str, reader, *, conf: float = 95.0, policy: str = "t2", tesseract_calls: int = 1, **cfg):
    ent = t_entry(t_block, conf)
    before = ent["panel"].model_dump() if ent["panel"] is not None else None
    hrun = H.HybridRun.start(H.HybridConfig(policy=policy, reader=reader, **cfg))
    block, trace = H.apply(hrun, entries=[ent], best=ent, extra=[], whole_im=Image.new("L", (1000, 1000), 255), whole_scale=1.0,
                           tesseract_calls=tesseract_calls)
    return ent, before, block, trace


def comb(t_block: str, p_blocks: list[str], *, t_conf: float = 95.0, overlap: list[str] = (), chosen: int = 0):
    _, _, t, _ = t_parse(t_block, t_conf)
    target = t.model_copy(deep=True)
    apply_derivation(target)
    p_reads = [p_parse(b) for b in p_blocks]
    over = [t] + [t_parse(b)[2] for b in overlap]
    res = H.combine(target, [t], over, {}, p_reads[chosen].model_copy(deep=True) if p_reads else None, p_reads, paddle_variant="base")
    return target, res


def row(panel, name):
    rs = [r for r in panel.rows if r.name == name]
    assert rs, f"no row {name}: {[r.name for r in panel.rows]}"
    return rs[0]


# ---------------------------------------------------------------- 1. trigger policy

def test_dense_table_with_mostly_untrusted_rows_triggers_t1_and_t2():
    ent = t_entry(HEAD + DENSE, conf=40.0)
    assert ent["cls"].label == "likely_label"
    for pol in ("t1", "t2"):
        d = H.decide(pol, ent["cls"], ent["panel"], ent["ocr"])
        assert d.trigger and d.reason.startswith("t1:dense_table"), d


def test_dense_clean_table_does_not_trigger():
    ent = t_entry(HEAD + DENSE)
    d = H.decide("t2", ent["cls"], ent["panel"], ent["ocr"])
    assert not d.trigger and d.reason == "table_read_ok" and d.metrics["untrusted_frac"] < 0.5


def test_sparse_supplement_panel_does_not_trigger_on_few_rows():
    ent = t_entry(HEAD + "Creatine 5 g\nZinc 11 mg 100%\nCopper 2 mg 200%\nVitamin C 90 mg 100%\n")
    assert ent["cls"].label == "likely_label"
    for pol in ("t1", "t2"):
        d = H.decide(pol, ent["cls"], ent["panel"], ent["ocr"])
        assert not d.trigger and d.reason == "sparse_table"


def test_missing_servings_header_triggers_t2_only():
    ent = t_entry(HEAD_NO_SPC + "Zinc 11 mg 100%\nCopper 2 mg 200%\nVitamin C 90 mg 100%\n")
    assert not H.decide("t1", ent["cls"], ent["panel"], ent["ocr"]).trigger
    d = H.decide("t2", ent["cls"], ent["panel"], ent["ocr"])
    assert d.trigger and d.reason == "t2:servings_header_missing"


def test_non_label_never_triggers():
    ent = t_entry("Directions take two capsules daily with water\nKeep out of reach of children\n", conf=30.0)
    for pol in ("t1", "t2"):
        d = H.decide(pol, ent["cls"], ent["panel"], ent["ocr"])
        assert not d.trigger and d.reason == "not_likely_label"
    with pytest.raises(ValueError):
        H.decide("t9", ent["cls"], ent["panel"], ent["ocr"])


def test_decision_is_deterministic_and_text_free():
    ent = t_entry(HEAD + DENSE, conf=40.0)
    a = H.decide("t2", ent["cls"], ent["panel"], ent["ocr"])
    b = H.decide("t2", ent["cls"], ent["panel"], ent["ocr"])
    assert a == b and all(isinstance(v, (int, float, str, type(None))) for v in a.metrics.values())


# ---------------------------------------------------------------- 3. combination adversarials (fail-closed)

@pytest.mark.parametrize("t,p,name,unit", [("0.9", "9", "Copper", "mg"), ("0.5", "5", "Fiber", "g"), ("11", "17", "Zinc", "mg"),
                                           ("400", "400", "Folate", "mcg|mg")])
def test_trusted_tesseract_row_read_differently_by_paddle_becomes_untrusted(t, p, name, unit):
    tu, pu = (unit.split("|") * 2)[:2]
    target, res = comb(HEAD + f"{name} {t} {tu}\n" + "Vitamin C 90 mg 100%\n", [HEAD + f"{name} {p} {pu}\n" + "Vitamin C 90 mg 100%\n"])
    assert H.FLAG_CONFLICT in row(target, name).flags
    r = row(target, name)
    assert r.status == "unparsed" and r.amount is None and H.FLAG_CONFLICT in r.flags and H.FLAG_CONFLICT in target.flags
    assert any(c["kind"] == "amount_unit" for c in res["conflicts"]) and len(res["disputes"][H._key(r)]) == 2
    assert row(target, "Vitamin C").status == "present"  # agreeing rows are kept as Tesseract's, not upgraded


def test_low_confidence_paddle_read_still_disputes():
    target, _ = comb(HEAD + "Zinc 11 mg 100%\n", [])
    _, _, t, _ = t_parse(HEAD + "Zinc 11 mg 100%\n")
    p = p_parse(HEAD + "Zinc 17 mg 100%\n", score=0.2)
    tgt = t.model_copy(deep=True)
    H.combine(tgt, [t], [t], {}, None, [p], paddle_variant="base")
    assert row(tgt, "Zinc").status == "unparsed"


def test_b1_vs_b12_on_the_same_line_is_an_identity_conflict():
    target, res = comb(HEAD + "Vitamin B12 2.4 mcg 100%\n", [HEAD + "Vitamin B1 2.4 mcg 100%\n"])
    assert row(target, "Vitamin B12").status == "unparsed" and [c["kind"] for c in res["conflicts"]] == ["identity"]
    assert not res["filled"]  # the B1 reading never fills a row


def test_paddle_fills_untrusted_tesseract_row_only_without_conflicting_reads():
    # Tesseract read the row with low confidence (untrusted); Paddle trusted the same value -> Paddle's own trust, never verified
    t_block = HEAD + "Zinc 11 mg 100%\n"
    _, _, t, _ = t_parse(t_block, conf=30.0)
    assert row(t, "Zinc").status not in TRUSTED
    target, res = comb(t_block, [HEAD + "Zinc 11 mg 100%\n"], t_conf=30.0)
    z = row(target, "Zinc")
    assert z.status == "present" and z.amount == 11 and H.FLAG_FILLED in z.flags and "filled_from_paddle:base" in z.flags
    assert z.verified is False and z.source == "label_extraction" and len([r for r in target.rows if r.name == "Zinc"]) == 1
    # a conflicting Tesseract read of the same nutrient (any confidence) blocks the fill
    target, res = comb(t_block.replace("11", "17"), [HEAD + "Zinc 11 mg 100%\n"], t_conf=30.0)
    assert all(r.status not in TRUSTED for r in target.rows if r.name == "Zinc") and not res["filled"]


def test_overlapping_whole_image_read_that_contradicts_blocks_the_fill():
    target, res = comb(HEAD + "Zinc 11 mg 100%\n", [HEAD + "Zinc 11 mg 100%\n"], t_conf=30.0, overlap=[HEAD + "Zinc 17 mg 100%\n"])
    assert not res["filled"] and all(r.status not in TRUSTED for r in target.rows if r.name == "Zinc")


def test_duplicate_nutrient_read_twice_differently_by_paddle_is_disputed():
    target, res = comb(HEAD + "Zinc 11 mg 100%\n", [HEAD + "Zinc 11 mg 100%\nZinc 15 mg 136%\n"])
    assert row(target, "Zinc").status == "unparsed" and "zinc" in res["disputes"]
    target, res = comb(HEAD + "Copper 2 mg 100%\n", [HEAD + "Copper 2 mg 100%\nZinc 11 mg 100%\nZinc 15 mg 136%\n",
                                                   HEAD + "Copper 2 mg 100%\nZinc 11 mg 100%\nZinc 15 mg 136%\n"])
    assert "zinc" not in res["filled"] and not [r for r in target.rows if r.name == "Zinc" and r.status in TRUSTED]


def test_unknown_nutrient_is_filled_unmapped():
    target, res = comb(HEAD + "Glorbium Extract 5 mg\n", [HEAD + "Glorbium Extract 5 mg\n"], t_conf=30.0)
    g = [r for r in target.rows if r.status in TRUSTED]
    assert len(g) == 1 and g[0].suggested_nutrient_id is None and g[0].name == "Glorbium Extract" and H.FLAG_FILLED in g[0].flags


def test_split_panels_of_different_products_never_fill():
    two = ("Supplement Facts | Supplement Facts\nServing Size 1 Capsule | Serving Size 2 Capsules\nAmount Per Serving | Amount Per Serving\n"
           "Zinc 10 mg 90% | Zinc 40 mg 360%\nCopper 1 mg 100% | Copper 2 mg 200%")
    target, res = comb(HEAD_NO_SPC + "Biotin 30 mcg 100%\n", [two])
    assert not res["filled"] and target.servings_per_container is None
    assert not [r for r in target.rows if r.name in ("Zinc", "Copper")]


def test_servings_disagreement_nulls_tesseract_count():
    target, res = comb(HEAD + "Zinc 11 mg 100%\n", [HEAD.replace("30", "60") + "Zinc 11 mg 100%\n"])
    spc = target.servings_per_container
    assert spc.value is None and H.FLAG_SERVINGS in spc.flags and res["servings"] == "nulled_on_disagreement"
    assert not target.container_amounts or all(not c.derived for c in target.container_amounts)


def test_servings_from_paddle_only_when_tesseract_has_none_and_paddle_reads_agree():
    t_block = HEAD_NO_SPC + "Zinc 11 mg 100%\n"
    target, res = comb(t_block, [HEAD + "Zinc 11 mg 100%\n", HEAD + "Zinc 11 mg 100%\n"])
    assert target.servings_per_container.value == 30 and H.FLAG_SERVINGS_FROM_PADDLE in target.servings_per_container.flags
    # derived per-container amounts never mix a Tesseract row with a Paddle servings count
    assert not [c for c in target.container_amounts if c.derived]
    # a single Paddle read, or two that disagree / one missing -> no count
    for reads in ([HEAD + "Zinc 11 mg\n"], [HEAD + "Zinc 11 mg\n", HEAD.replace("30", "60") + "Zinc 11 mg\n"], [HEAD + "Zinc 11 mg\n", t_block]):
        target, res = comb(t_block, reads)
        assert target.servings_per_container is None or target.servings_per_container.value is None
    # an ambiguous (directions-like) servings line is gated by the existing parser/gates, never adopted
    target, _ = comb(t_block, [HEAD_NO_SPC + "Take 2 servings daily\nZinc 11 mg\n"] * 2)
    assert target.servings_per_container is None or target.servings_per_container.value is None


# ---------------------------------------------------------------- 2. invocation, caps and fallback (fake reader)

DENSE_LOW = HEAD + DENSE


def test_triggered_image_reads_the_chosen_crop_once_and_records_provenance():
    rd = FakeReader(p_lines(DENSE_LOW))
    ent, before, block, trace = run_apply(DENSE_LOW, rd, conf=40.0)
    assert rd.calls == 1 and block["paddle_calls"] == 1 and trace[0]["triggered"]
    tgt = block["targets"][0]
    assert tgt["status"] == "combined" and tgt["crop_id"] == "whole_image" and tgt["coordinate_frame"] == "original_pixels"
    filled = [p for p in block["rows"] if p["engine"] == "paddle"]
    assert filled and all(p["trigger"].startswith("t1:") and p["model"].startswith("PP-OCRv5") and p["source_text"] for p in filled)
    assert all(r.verified is False for r in ent["panel"].rows)


def test_two_paddle_reads_when_configured_and_call_caps_respected():
    rd = FakeReader(p_lines(DENSE_LOW))
    _, _, block, _ = run_apply(DENSE_LOW, rd, conf=40.0, paddle_variants=2)
    assert rd.calls == 2 and [r["variant"] for r in block["targets"][0]["paddle_reads"]] == ["base", "otsu"]
    rd = FakeReader(p_lines(DENSE_LOW))
    _, _, block, _ = run_apply(DENSE_LOW, rd, conf=40.0, paddle_variants=2, tesseract_calls=13, max_total_ocr_calls=14)
    assert rd.calls == 1  # total OCR-call cap: one call left
    rd = FakeReader(p_lines(DENSE_LOW))
    ent, before, block, _ = run_apply(DENSE_LOW, rd, conf=40.0, tesseract_calls=14, max_total_ocr_calls=14)
    assert rd.calls == 0 and block["targets"][0]["fallback_reason"] == "ocr_call_cap" and ent["panel"].model_dump() == before
    rd = FakeReader(p_lines(DENSE_LOW))
    _, _, block, trace = run_apply(DENSE_LOW, rd, conf=40.0, max_invocations=0)
    assert rd.calls == 0 and block is None and trace[0]["triggered"]


@pytest.mark.parametrize("reply,reason", [
    (OcrError("ocr_timeout", "x"), "paddle_ocr_timeout"), (OcrError("ocr_failed", "crash"), "paddle_ocr_failed"),
    (OcrError("paddle_not_available", "gone"), "paddle_paddle_not_available"), (OcrError("ocr_output_too_large", "big"), "paddle_ocr_output_too_large"),
    ([{"text": 5, "score": 0.9, "box": [0, 0, 1, 1]}], "paddle_invalid_output"), ([{"text": "a", "score": 7, "box": [0, 0, 1, 1]}], "paddle_invalid_output"),
    ([{"text": "a", "score": 0.5, "box": [0, 0, float("nan"), 1]}], "paddle_invalid_output"), ("not a list", "paddle_invalid_output"),
    ([{"text": "a", "score": 0.5, "box": [0, 0, 1, 1]}] * (H.MAX_PADDLE_LINES + 1), "paddle_invalid_output"),
])
def test_any_paddle_failure_leaves_the_tesseract_panel_unchanged(reply, reason):
    ent, before, block, trace = run_apply(DENSE_LOW, FakeReader(reply), conf=40.0)
    assert ent["panel"].model_dump() == before
    assert block["targets"][0]["status"] == "fallback" and block["targets"][0]["fallback_reason"] == reason and trace[0]["fallback"] == reason


def test_failure_on_second_read_also_falls_back_entirely():
    ent, before, block, _ = run_apply(DENSE_LOW, FakeReader(p_lines(DENSE_LOW), OcrError("ocr_timeout", "x")), conf=40.0, paddle_variants=2)
    assert ent["panel"].model_dump() == before and block["targets"][0]["fallback_reason"] == "paddle_ocr_timeout"


def test_time_caps_include_the_read_and_skip_when_exhausted():
    def slow(im, timeout_s, startup_s):
        time.sleep(0.3)
        return p_lines(DENSE_LOW)
    ent, before, block, _ = run_apply(DENSE_LOW, slow, conf=40.0, max_image_s=0.1)
    assert block["targets"][0]["fallback_reason"] == "paddle_image_time_cap" and ent["panel"].model_dump() == before
    ent, before, block, _ = run_apply(DENSE_LOW, slow, conf=40.0, max_total_s=0.0)
    assert block["targets"][0]["fallback_reason"] == "paddle_total_time_cap"
    seen = []
    def rec(im, timeout_s, startup_s):
        seen.append((timeout_s, startup_s))
        return []
    run_apply(DENSE_LOW, rec, conf=40.0, max_image_s=5.0, timeout_s=30.0)
    assert seen and seen[0][0] <= 5.0 and seen[0][1] <= 5.0  # read and worker startup bounded by the per-image budget


def test_untriggered_image_gets_no_block_and_no_read():
    rd = FakeReader(p_lines(HEAD + DENSE))
    ent, before, block, trace = run_apply(HEAD + DENSE, rd)
    assert block is None and rd.calls == 0 and ent["panel"].model_dump() == before and trace[0]["reason"] == "table_read_ok"


def test_unavailable_paddle_disengages_the_hybrid(tmp_path, monkeypatch):
    monkeypatch.setenv(paddle_ocr.ENV_PYTHON, str(tmp_path / "missing" / "python"))
    hrun = H.HybridRun.start(H.HybridConfig(policy="t2"))
    assert not hrun.engaged and "paddle python not found" in hrun.unavailable
    ent = t_entry(DENSE_LOW, conf=40.0)
    before = ent["panel"].model_dump()
    block, trace = H.apply(hrun, entries=[ent], best=ent, extra=[], whole_im=Image.new("L", (10, 10)), whole_scale=1.0, tesseract_calls=1)
    assert block is None and ent["panel"].model_dump() == before and trace[0]["fallback"].startswith("paddle_unavailable")


def test_invalid_config_is_rejected():
    for kw in (dict(policy="p1"), dict(policy="t1", paddle_variants=3), dict(policy="t1", paddle_variants=0)):
        with pytest.raises(ValueError):
            H.HybridConfig(**kw)


# ---------------------------------------------------------------- adapter: oversized replies and startup budget (fake worker)

HELLO = 'import sys, json, time\nprint(json.dumps({"ready": True, "versions": {"paddleocr": "x"}}), flush=True)\n'


def _fake_env(tmp_path, monkeypatch, body: str) -> None:
    script = tmp_path / "fake_worker.py"
    script.write_text(body, encoding="utf-8")
    for m in (paddle_ocr.DET_MODEL, paddle_ocr.REC_MODEL):
        (tmp_path / "models" / "official_models" / m).mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv(paddle_ocr.ENV_PYTHON, sys.executable)
    monkeypatch.setenv(paddle_ocr.ENV_MODELS, str(tmp_path / "models"))
    monkeypatch.setattr(paddle_ocr, "WORKER", script)


def test_oversized_worker_reply_is_refused_and_the_worker_killed(tmp_path, monkeypatch):
    monkeypatch.setattr(paddle_ocr, "MAX_REPLY_CHARS", 1000)
    _fake_env(tmp_path, monkeypatch, HELLO + 'for l in sys.stdin:\n    print(json.dumps({"id": json.loads(l)["id"], "lines": [{"text": "x" * 5000}]}), flush=True)\n')
    s = paddle_ocr.PaddleSession()
    with pytest.raises(OcrError) as ei:
        s.read_lines(Image.new("L", (8, 8), 255), 10.0)
    assert ei.value.code == "ocr_output_too_large" and s.proc is None


def test_worker_startup_is_bounded_by_the_caller_budget(tmp_path, monkeypatch):
    _fake_env(tmp_path, monkeypatch, "import time\ntime.sleep(60)\n")
    s = paddle_ocr.PaddleSession()
    t0 = time.monotonic()
    with pytest.raises(OcrError) as ei:
        s.read_lines(Image.new("L", (8, 8), 255), 10.0, startup_timeout_s=0.5)
    assert ei.value.code == "ocr_timeout" and time.monotonic() - t0 < 15 and s.proc is None


def test_hybrid_run_falls_back_when_the_fake_worker_crashes(tmp_path, monkeypatch):
    _fake_env(tmp_path, monkeypatch, HELLO + 'for l in sys.stdin:\n    sys.exit(3)\n')
    hrun = H.HybridRun.start(H.HybridConfig(policy="t2"))
    assert hrun.engaged
    ent = t_entry(DENSE_LOW, conf=40.0)
    before = ent["panel"].model_dump()
    try:
        block, _ = H.apply(hrun, entries=[ent], best=ent, extra=[], whole_im=Image.new("L", (100, 100), 255), whole_scale=1.0, tesseract_calls=1)
    finally:
        paddle_ocr.close_session()
    assert block["targets"][0]["fallback_reason"] == "paddle_ocr_failed" and ent["panel"].model_dump() == before


# ---------------------------------------------------------------- pipeline: hybrid disabled / unavailable = byte-identical Tesseract output

def _label_image(path):
    im = Image.new("L", (900, 700), 255)
    d = ImageDraw.Draw(im)
    try:
        font = ImageFont.truetype("DejaVuSans.ttf", 32)
    except OSError:
        pytest.skip("DejaVuSans.ttf not available to draw the synthetic image")
    for i, t in enumerate(["Supplement Facts", "Serving Size 1 Capsule", "Amount Per Serving", "Zinc 11 mg", "Copper 2 mg"]):
        d.text((30, 30 + i * 60), t, fill=0, font=font)
    im.save(path)


@pytest.mark.skipif(P.tesseract_path() is None, reason="tesseract not installed")
def test_hybrid_disabled_or_unavailable_output_is_byte_identical(tmp_path, monkeypatch):
    d = tmp_path / "imgs"
    d.mkdir()
    _label_image(d / "label.png")
    make_png(d / "blank.png", size=(64, 64))
    base = P.to_json(P.run(d, engine="tesseract"))
    assert P.to_json(P.run(d, engine="tesseract", hybrid=None)) == base
    monkeypatch.setenv(paddle_ocr.ENV_PYTHON, str(tmp_path / "missing" / "python"))
    assert P.to_json(P.run(d, engine="tesseract", hybrid=H.HybridConfig(policy="t2"))) == base
    assert '"hybrid"' not in base


def test_hybrid_requires_tesseract_with_a_localizer(tmp_path):
    from value_scope.labels.inputs import InputError
    d = tmp_path / "imgs"
    d.mkdir()
    make_png(d / "a.png")
    with pytest.raises(InputError, match="hybrid"):
        P.run(d, engine="fixture", fixture_dir=tmp_path, hybrid=H.HybridConfig(policy="t1"))


def test_hybrid_cli_is_opt_in_t2_only_and_off_by_default():
    # M26 GO: the normal CLI exposes only `--hybrid {off,t2}`, default off; off passes no hybrid config at all
    from value_scope.labels import __main__ as cli
    parser = cli.build_parser()
    act = next(x for x in parser._actions if x.dest == "hybrid")
    assert act.default == "off" and list(act.choices) == ["off", "t2"]
    args = parser.parse_args(["--input", "x", "--output", "y", "--engine", "tesseract"])
    assert args.hybrid == "off"
    with pytest.raises(SystemExit):
        parser.parse_args(["--input", "x", "--output", "y", "--engine", "tesseract", "--hybrid", "t1"])
    src = open(cli.__file__, encoding="utf-8").read()
    assert '**({"hybrid": _hybrid_config(a)} if a.hybrid != "off" else {})' in src


def test_benchmark_rejects_unknown_or_duplicate_policies(tmp_path):
    m = tmp_path / "m.json"
    m.write_text("[]")
    for pol in ("p9", "t1,t1", "tesseract"):
        with pytest.raises(SystemExit):
            benchmark.main(["--input", str(m), "--policies", pol, "--out-dir", str(tmp_path / "o")])


# ---------------------------------------------------------------- real-model smoke test

_why_absent = paddle_ocr.availability()


@pytest.mark.skipif(_why_absent is not None, reason=f"paddle venv/models absent: {_why_absent}")
def test_real_paddle_reader_through_the_hybrid_run():
    im = Image.new("L", (900, 220), 255)
    d = ImageDraw.Draw(im)
    try:
        font = ImageFont.truetype("DejaVuSans.ttf", 48)
    except OSError:
        pytest.skip("DejaVuSans.ttf not available to draw the synthetic image")
    d.text((30, 20), "Supplement Facts", fill=0, font=font)
    d.text((30, 110), "Zinc 15 mg", fill=0, font=font)
    hrun = H.HybridRun.start(H.HybridConfig(policy="t2"))
    try:
        lines = H.validate_lines(hrun.read(im, 120.0, 120.0))
    finally:
        paddle_ocr.close_session()
    text = " ".join(x["text"] for x in lines).lower()
    assert "zinc" in text and "15" in text and hrun.versions.get("paddleocr")
    assert json.dumps(lines)  # JSON-serialisable contract
