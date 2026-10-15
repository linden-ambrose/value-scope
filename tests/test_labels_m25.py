"""M25: PaddleOCR adapter, engine plumbing, benchmark harness, and parser-level adversarial checks with paddle-style (line-level)
word boxes. Synthetic data only. The real-model smoke test is skipped ONLY when the isolated venv/models are absent."""
from __future__ import annotations

import json
import sys
import time
from pathlib import Path

import pytest
from PIL import Image, ImageDraw, ImageFont

from labels_support import make_png
from value_scope.labels import benchmark, paddle_ocr
from value_scope.labels import pipeline as P
from value_scope.labels.classify import classify_crop, variant_quality
from value_scope.labels.localize import Candidate
from value_scope.labels.models import Preprocessing
from value_scope.labels.ocr import OcrError
from value_scope.labels.paddle_ocr import lines_to_words
from value_scope.labels.parse import cluster_lines, parse_panel

TRUSTED = ("present", "zero", "less_than")


# ---------------------------------------------------------------- line -> word box splitting

def test_line_split_allocates_boxes_proportionally_and_in_order():
    w = lines_to_words([{"text": "Zinc 11 mg", "score": 0.9, "box": [100, 50, 200, 70]}], 1.0)
    assert [x.text for x in w] == ["Zinc", "11", "mg"]
    # 10 chars incl. 2 spaces -> 10 px per char: Zinc 100-140, 11 150-170, mg 180-200
    assert [(x.left, x.width) for x in w] == [(100, 40), (150, 20), (180, 20)]
    assert all(x.top == 50 and x.height == 20 and x.conf == 90.0 for x in w)


def test_line_split_scales_back_to_original_pixels():
    w = lines_to_words([{"text": "ab cd", "score": 1.0, "box": [300, 90, 600, 150]}], 3.0)
    assert (w[0].left, w[0].top, w[0].height) == (100, 30, 20) and w[0].conf == 100.0
    assert w[1].left + w[1].width == 200


def test_lines_are_ordered_by_top_then_left_and_blank_lines_dropped():
    lines = [{"text": "b", "score": .5, "box": [0, 40, 10, 50]}, {"text": "   ", "score": .5, "box": [0, 0, 10, 10]},
             {"text": "", "score": .5, "box": [0, 0, 10, 10]}, {"text": "c", "score": .5, "box": [50, 0, 60, 10]},
             {"text": "a", "score": .5, "box": [0, 0, 10, 10]}]
    assert [x.text for x in lines_to_words(lines, 1.0)] == ["a", "c", "b"]
    assert lines_to_words([], 1.0) == []


def test_unicode_and_degenerate_boxes():
    w = lines_to_words([{"text": "Selenium 55 µg", "score": 0.8, "box": [0, 0, 150, 20]}], 1.0)
    assert [x.text for x in w] == ["Selenium", "55", "µg"]
    tiny = lines_to_words([{"text": "a b", "score": 0.8, "box": [5, 5, 6, 6]}], 1.0)
    assert all(x.width >= 1 and x.height >= 1 for x in tiny)
    assert lines_to_words([{"text": "x", "score": 0.8, "box": [5, 5, 5, 5]}], 1.0) == []


def test_provenance_marks_geometry_approximate():
    p = paddle_ocr.provenance({"paddleocr": "3.7.0"})
    assert p["engine"] == "paddle" and p["word_boxes"] == "split_from_line" and p["paddleocr_version"] == "3.7.0"
    assert "PP-OCRv5_mobile_det" in p.values() and "PP-OCRv5_mobile_rec" in p.values()


# ---------------------------------------------------------------- missing environment / subprocess handling

def test_missing_venv_or_models_is_an_informative_error(tmp_path, monkeypatch):
    monkeypatch.setenv(paddle_ocr.ENV_PYTHON, str(tmp_path / "nope" / "python"))
    assert "paddle python not found" in (paddle_ocr.availability() or "")
    s = paddle_ocr.PaddleSession()
    with pytest.raises(OcrError) as ei:
        s.read_lines(Image.new("L", (8, 8), 255), 1.0)
    assert ei.value.code == "paddle_not_available"
    monkeypatch.setenv(paddle_ocr.ENV_PYTHON, sys.executable)
    monkeypatch.setenv(paddle_ocr.ENV_MODELS, str(tmp_path))
    assert "PP-OCRv5_mobile_det" in (paddle_ocr.availability() or "") and "never downloaded" in paddle_ocr.availability()


def test_run_refuses_paddle_when_unavailable_without_falling_back(tmp_path, monkeypatch):
    monkeypatch.setenv(paddle_ocr.ENV_PYTHON, str(tmp_path / "missing"))
    from value_scope.labels.inputs import InputError
    d = tmp_path / "imgs"
    d.mkdir()
    make_png(d / "a.png")
    with pytest.raises(InputError, match="paddle engine unavailable"):
        P.run(d, engine="paddle")


def _fake_env(tmp_path, monkeypatch, body: str) -> None:
    """A fake 'paddle worker' (stdlib only) standing in for the venv: python = sys.executable, worker = the given script."""
    script = tmp_path / "fake_worker.py"
    script.write_text(body, encoding="utf-8")
    models = tmp_path / "models" / "official_models"
    for m in (paddle_ocr.DET_MODEL, paddle_ocr.REC_MODEL):
        (models / m).mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv(paddle_ocr.ENV_PYTHON, sys.executable)
    monkeypatch.setenv(paddle_ocr.ENV_MODELS, str(tmp_path / "models"))
    monkeypatch.setattr(paddle_ocr, "WORKER", script)


HELLO = 'import sys, json, time\nprint(json.dumps({"ready": True, "versions": {"paddleocr": "x"}}), flush=True)\n'


def test_fake_worker_roundtrip_and_cleanup(tmp_path, monkeypatch):
    _fake_env(tmp_path, monkeypatch, HELLO + 'for l in sys.stdin:\n    r = json.loads(l)\n'
              '    print(json.dumps({"id": r["id"], "lines": [{"text": "Zinc 5 mg", "score": 0.9, "box": [0, 0, 90, 10]}]}), flush=True)\n')
    s = paddle_ocr.PaddleSession()
    lines = s.read_lines(Image.new("L", (8, 8), 255), 10.0)
    assert lines[0]["text"] == "Zinc 5 mg" and s.versions == {"paddleocr": "x"}
    lines = s.read_lines(Image.new("L", (8, 8), 255), 10.0)  # same process, second request
    assert s.calls == 2
    tmp = Path(s._tmp)
    assert tmp.is_dir() and not list(tmp.glob("in*.png"))  # request images removed after each read
    proc = s.proc
    s.close()
    assert proc.poll() is not None and not tmp.exists() and s.proc is None


def test_timeout_kills_the_worker(tmp_path, monkeypatch):
    _fake_env(tmp_path, monkeypatch, HELLO + 'for l in sys.stdin:\n    time.sleep(60)\n')
    s = paddle_ocr.PaddleSession()
    proc = None
    t0 = time.monotonic()
    with pytest.raises(OcrError) as ei:
        s.start()
        proc = s.proc
        s.read_lines(Image.new("L", (8, 8), 255), 0.5)
    assert ei.value.code == "ocr_timeout" and time.monotonic() - t0 < 20
    assert proc is not None and proc.poll() is not None and s.proc is None


def test_worker_crash_and_error_reply_are_reported(tmp_path, monkeypatch):
    _fake_env(tmp_path, monkeypatch, HELLO + 'for l in sys.stdin:\n    sys.exit(3)\n')
    with pytest.raises(OcrError) as ei:
        paddle_ocr.PaddleSession().read_lines(Image.new("L", (8, 8), 255), 10.0)
    assert ei.value.code == "ocr_failed"
    _fake_env(tmp_path, monkeypatch, HELLO + 'for l in sys.stdin:\n    print(json.dumps({"id": json.loads(l)["id"], "error": "boom"}), flush=True)\n')
    s = paddle_ocr.PaddleSession()
    with pytest.raises(OcrError, match="boom"):
        s.read_lines(Image.new("L", (8, 8), 255), 10.0)
    s.close()


def test_run_closes_the_session(tmp_path, monkeypatch):
    _fake_env(tmp_path, monkeypatch, HELLO + 'for l in sys.stdin:\n    print(json.dumps({"id": json.loads(l)["id"], "lines": []}), flush=True)\n')
    d = tmp_path / "imgs"
    d.mkdir()
    make_png(d / "a.png", size=(64, 64))
    rep = P.run(d, engine="paddle", localize="none")
    assert rep.engine == "paddle" and paddle_ocr._session is None
    assert rep.images[0].ocr.provenance["word_boxes"] == "split_from_line" and rep.images[0].ocr.psm is None
    assert "provenance" in P.to_json(rep)


# ---------------------------------------------------------------- deterministic harness

def test_benchmark_output_is_deterministic_in_content_and_order(tmp_path):
    from labels_support import write_fixture
    fx = tmp_path / "fx"
    fx.mkdir()
    imgs = tmp_path / "imgs"
    imgs.mkdir()
    for i, n in enumerate(("b.png", "a.png")):
        make_png(imgs / n, seed=i)
        write_fixture(fx, n, "Supplement Facts\nServing Size 1 Capsule\nAmount Per Serving\nZinc 10 mg 90%")
    manifest = tmp_path / "m.json"
    manifest.write_text(json.dumps([{"path": str(imgs / n), "product_id": None, "offer_id": None} for n in ("b.png", "a.png")]))
    outs = []
    for k in range(2):
        out = tmp_path / f"out{k}"
        assert benchmark.main(["--input", str(manifest), "--engines", "fixture", "--out-dir", str(out), "--fixture-dir", str(fx), "--in-process"]) == 0
        outs.append(out)
    assert (outs[0] / "fixture.json").read_text() == (outs[1] / "fixture.json").read_text()
    t0, t1 = (json.loads((o / "timing.json").read_text()) for o in outs)
    assert list(t0["engines"][0]["per_image"]) == list(t1["engines"][0]["per_image"]) == sorted(t0["engines"][0]["per_image"])
    assert t0["engines"][0]["images"] == 2
    assert sorted(p.name for p in outs[0].iterdir()) == ["fixture.json", "timing.fixture.json", "timing.json"]


def test_benchmark_rejects_unknown_or_duplicate_engines(tmp_path):
    m = tmp_path / "m.json"
    m.write_text("[]")
    for eng in ("nope", "paddle,paddle"):
        with pytest.raises(SystemExit):
            benchmark.main(["--input", str(m), "--engines", eng, "--out-dir", str(tmp_path / "o")])


# ---------------------------------------------------------------- adversarial parser-level checks with line-level boxes

def paddle_words(block: str, *, x_off: int = 0, y_off: int = 0, score: float = 0.95):
    """Line-level boxes (as PaddleOCR returns), split into words by the adapter. One box per text line; ``|`` in a line starts a
    second, separately detected box (a second column / second product)."""
    lines = []
    for i, line in enumerate(block.strip("\n").splitlines()):
        x = 40 + x_off
        for chunk in line.split("|"):
            chunk = chunk.rstrip()
            if chunk.strip():
                start = len(chunk) - len(chunk.lstrip())
                lines.append({"text": chunk.strip(), "score": score, "box": [x + start * 12, 20 + y_off + i * 40, x + (start + len(chunk.strip())) * 12, 44 + y_off + i * 40]})
            x += (len(chunk) + 2) * 12
    return lines_to_words(lines, 1.0)


def _run(block: str, index: int, quality: float | None = None, transform: str = "base", score: float = 0.95) -> dict:
    words = paddle_words(block, score=score)
    lines = cluster_lines(words)
    panel, sig = parse_panel(words, lines)
    texts = [ln.text for ln in lines]
    cls, ev = classify_crop(sig, panel, texts, words, 90.0, 0.0)
    ocr = P.OcrResult(engine="paddle", psm=None, word_count=len(words), truncated=False, mean_conf=90.0, source=None, words=words, lines=lines,
                      provenance=paddle_ocr.provenance())
    return dict(index=index, transform=transform, psm=None, extra=1.0, ocr=ocr, panel=panel, sig=sig, cls=cls, ev=ev, texts=texts,
                quality=variant_quality(ev) if quality is None else quality, rules=0.0)


def _finish(*runs: dict) -> dict:
    pre = Preprocessing(steps=["grayscale"], exif_transpose_applied=False, original_size=(100, 100), processed_size=(100, 100), scale=1.0)
    ent = dict(runs=list(runs), cand=Candidate(0, 0, 100, 100, 0.5, "ruled"), cpre=pre, prov={"rotation_deg": 0.0, "warp": "none"})
    P._finish_crop(ent)
    return ent


HEAD = "Supplement Facts\nServing Size 1 Capsule\nServings Per Container 30\nAmount Per Serving   % Daily Value\n"
ANCHOR = "Vitamin C 90 mg 100%\n"


def _rows(ent: dict) -> dict:
    return {r.name: r for r in ent["panel"].rows}


@pytest.mark.parametrize("a,b,name,unit", [("0.9", "9", "Copper", "mg"), ("0.5", "5", "Iron", "g"), ("11", "17", "Zinc", "mg")])
def test_value_disputes_stay_untrusted_across_variants(a, b, name, unit):
    reads = [_run(f"{HEAD}{ANCHOR}{name} {v} {unit}", i, quality=9.0 - i, transform=t)
             for i, (v, t) in enumerate([(a, "base"), (b, "upscale_2x"), (a, "otsu")])]
    ent = _finish(*reads)
    assert not [r for r in ent["panel"].rows if r.name == name and r.status in TRUSTED]


def test_single_unit_disagreement_between_mg_and_mcg_is_not_trusted():
    ent = _finish(_run(f"{HEAD}{ANCHOR}Selenium 55 mcg", 0, quality=9.0), _run(f"{HEAD}{ANCHOR}Selenium 55 mg", 1, quality=5.0))
    assert not [r for r in ent["panel"].rows if r.name == "Selenium" and r.status in TRUSTED]


def test_b1_b12_d3_names_are_not_confused_and_numbers_stay_attached():
    p, _ = parse_panel(*(lambda w: (w, cluster_lines(w)))(paddle_words(HEAD + "Vitamin B1 1.2 mg 100%\nVitamin B12 25 mcg 1000%\nVitamin D3 50 mcg 250%")))
    by = {r.name: r for r in p.rows}
    assert by["Vitamin B1"].amount == 1.2 and by["Vitamin B12"].amount == 25 and by["Vitamin D3"].amount == 50
    assert by["Vitamin B12"].unit == "mcg"


def test_percent_dv_only_row_is_never_a_trusted_amount():
    p, _ = parse_panel(*(lambda w: (w, cluster_lines(w)))(paddle_words(HEAD + "Magnesium 25%")))
    assert not [r for r in p.rows if r.name == "Magnesium" and r.status in TRUSTED]


def test_warning_lines_do_not_become_rows():
    block = HEAD + ANCHOR + "WARNING: Keep out of reach of children. Take 2 capsules daily."
    p, _ = parse_panel(*(lambda w: (w, cluster_lines(w)))(paddle_words(block)))
    assert not [r for r in p.rows if r.status in TRUSTED and r.name not in ("Vitamin C",)]


def test_ambiguous_servings_header_is_not_a_trusted_servings_value():
    ent = _finish(_run("Supplement Facts\nServing Size 2 Capsules or 1 Scoop\nServings Per Container 30 or 60\nAmount Per Serving\n" + ANCHOR, 0),
                  _run("Supplement Facts\nServing Size 2 Capsules or 1 Scoop\nServings Per Container 30 or 60\nAmount Per Serving\n" + ANCHOR, 1, quality=5.0))
    spc = ent["panel"].servings_per_container
    assert spc is None or spc.value is None or spc.value not in (60.0,)


def test_as_source_form_keeps_the_nutrient_amount_not_the_source_amount():
    p, _ = parse_panel(*(lambda w: (w, cluster_lines(w)))(paddle_words(HEAD + "Magnesium (as magnesium citrate 500 mg) 100 mg 25%")))
    mg = [r for r in p.rows if r.name.startswith("Magnesium")]
    assert mg and all(r.amount != 500 for r in mg if r.status in TRUSTED)


def test_two_products_side_by_side_do_not_cross_values():
    block = ("Supplement Facts | Supplement Facts\nServing Size 1 Capsule | Serving Size 2 Capsules\nAmount Per Serving | Amount Per Serving\n"
             "Zinc 10 mg 90% | Zinc 40 mg 360%\nCopper 1 mg 100% | Copper 2 mg 200%")
    words = paddle_words(block)
    p, _ = parse_panel(words, cluster_lines(words))
    trusted = {(r.name, r.amount) for r in p.rows if r.status in TRUSTED}
    for name, ok in (("Zinc", {10, 40}), ("Copper", {1, 2})):
        assert {a for n, a in trusted if n == name} <= ok  # never a merged/crossed value
    assert not [r for r in p.rows if r.status in TRUSTED and r.amount in (1040, 10.40)]


# ---------------------------------------------------------------- real-model smoke test

_why_absent = paddle_ocr.availability()


@pytest.mark.skipif(_why_absent is not None, reason=f"paddle venv/models absent: {_why_absent}")
def test_real_paddle_model_reads_a_synthetic_image():
    im = Image.new("L", (900, 220), 255)
    d = ImageDraw.Draw(im)
    try:
        font = ImageFont.truetype("DejaVuSans.ttf", 48)
    except OSError:
        pytest.skip("DejaVuSans.ttf not available to draw the synthetic image")
    d.text((30, 20), "Supplement Facts", fill=0, font=font)
    d.text((30, 110), "Zinc 15 mg", fill=0, font=font)
    s = paddle_ocr.PaddleSession()
    try:
        words = lines_to_words(s.read_lines(im, 180.0), 1.0)
    finally:
        s.close()
    text = " ".join(w.text for w in words).lower()
    assert "zinc" in text and "15" in text and s.versions.get("paddleocr")
    assert all(0 <= w.left < 900 and 0 <= w.top < 220 and w.width >= 1 for w in words)
