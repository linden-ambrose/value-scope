"""M30 label pipeline (extraction stage + one-command script). SYNTHETIC data only: label images are drawn at test time (invented
text); PaddleOCR is replaced by the Tesseract stand-in reader (``--test-ocr-stub``), no real models, no private images."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest
from PIL import Image, ImageDraw, ImageFont

from value_scope.labels import label_pipeline as L
from value_scope.labels import paddle_ocr
from value_scope.labels.ocr import OcrError, tesseract_path

needs_tess = pytest.mark.skipif(tesseract_path() is None, reason="tesseract not installed")
REPO = Path(__file__).resolve().parents[1]
SCRIPT = REPO / "worker" / "scripts" / "label-pipeline.mjs"
HEAD = ["Supplement Facts", "Serving Size 1 Scoop (30 g)", "Servings Per Container 30", "Amount Per Serving    % Daily Value"]


def _font():
    try:
        return ImageFont.truetype("DejaVuSans.ttf", 30)
    except OSError:
        pytest.skip("DejaVuSans.ttf not available to draw synthetic images")


def draw(path: Path, lines: list[str], size=(1000, 900)) -> None:
    im = Image.new("RGB", size, "white")
    d = ImageDraw.Draw(im)
    f = _font()
    for k, t in enumerate(lines):
        d.text((40, 30 + 52 * k), t, fill="black", font=f)
    im.save(path)


def fixtures(d: Path) -> None:
    draw(d / "lab-a.png", HEAD + ["Vitamin C 90 mg 100%", "Magnesium 100 mg 24%", "Zinc 11 mg 100%", "Sodium 50 mg 2%", "Glorbium Extract 50 mg"])
    draw(d / "lab-c.png", HEAD + ["Vanilla Flavor", "Vitamin C 60 mg 67%", "Magnesium 200 mg 48%", "Zinc 5 mg 45%", "Sodium 100 mg 4%"])
    draw(d / "front.png", ["MEGA VITAMIN", "Delicious and nutritious", "Great taste every day"])


def panel(d: Path) -> None:
    """A ruled label panel inside a larger image: the localizer yields crop candidates (crop + variant Tesseract reads)."""
    im = Image.new("RGB", (1800, 1400), "white")
    dr = ImageDraw.Draw(im)
    f = _font()
    dr.text((1100, 100), "MEGA VITAMIN", fill="black", font=f)
    lines = HEAD + ["Vitamin C 90 mg 100%", "Magnesium 100 mg 24%", "Zinc 11 mg 100%", "Sodium 50 mg 2%"]
    dr.rectangle((60, 300, 820, 340 + 52 * len(lines)), outline="black", width=4)
    for k, t in enumerate(lines):
        dr.text((80, 320 + 52 * k), t, fill="black", font=f)
        if k >= 3:
            dr.line((60, 316 + 52 * k, 820, 316 + 52 * k), fill="black", width=2)
    im.save(d / "panel.png")


def manifest(d: Path, products: list[dict], name: str = "manifest.json") -> Path:
    p = d / name
    p.write_text(json.dumps({"schema": L.MANIFEST_SCHEMA, "marketplace": "US", "products": products}), encoding="utf-8")
    return p


BASE = [
    {"asin": "B0M30TEST1", "title": "Synthetic A", "images": ["front.png", "lab-a.png"]},
    {"asin": "B0M30TEST2", "title": "Synthetic B (shared image)", "images": ["lab-a.png"]},
    {"asin": "B0M30TEST3", "title": "Synthetic C", "variant": {"flavor": "Chocolate", "net_weight": "2 lb"}, "images": ["lab-c.png"]},
    {"asin": "B0M30TEST4", "title": "Synthetic D (no label)", "images": ["front.png"]},
]


# ---------------------------------------------------------------- manifest validation

def _err(tmp_path, products, **kw) -> str:
    with pytest.raises(L.PipelineError) as e:
        L.validate_manifest(manifest(tmp_path, products), **kw)
    assert e.value.code == L.EXIT_MANIFEST
    assert str(tmp_path) not in str(e.value)  # never an absolute path in a message
    return str(e.value)


def test_manifest_accepts_shared_images_and_resolves_relative_to_the_manifest(tmp_path):
    (tmp_path / "imgs").mkdir()
    for n in ("a.png", "b.png"):
        Image.new("RGB", (8, 8)).save(tmp_path / "imgs" / n)
    items = L.validate_manifest(manifest(tmp_path, [{"asin": "B0AAAAAAA1", "images": ["imgs/a.png", "imgs/b.png"]},
                                                    {"asin": "B0AAAAAAA2", "title": " T ", "variant": {"flavor": "x"}, "images": ["imgs/a.png"]}]))
    assert [i["asin"] for i in items] == ["B0AAAAAAA1", "B0AAAAAAA2"] and items[1]["title"] == "T"
    assert items[0]["paths"][0] == items[1]["paths"][0] == (tmp_path / "imgs" / "a.png").resolve()
    pm = L.product_manifest(items, tmp_path)
    prods = L.M.load_manifest(pm, max_products=L.MAX_PRODUCTS)
    assert [p["product_id"] for p in prods] == ["asin:US:B0AAAAAAA1", "asin:US:B0AAAAAAA2"] and prods[1]["variant"] == {"flavor": "x"}


@pytest.mark.parametrize("asin", ["b0aaaaaaa1", "B0AAAAAA1", "B0AAAAAAAA1", "B0AAAAAA-1", 12345678901, None])
def test_manifest_rejects_bad_asin(tmp_path, asin):
    Image.new("RGB", (8, 8)).save(tmp_path / "a.png")
    assert "asin" in _err(tmp_path, [{"asin": asin, "images": ["a.png"]}])


def test_manifest_rejects_duplicates_and_escaping_images(tmp_path):
    Image.new("RGB", (64, 64)).save(tmp_path / "a.png")
    (tmp_path / "empty.png").write_bytes(b"")
    ok = {"asin": "B0AAAAAAA1", "images": ["a.png"]}
    assert "duplicate" in _err(tmp_path, [ok, dict(ok)])
    # M31: a missing / empty / oversized image is no longer a manifest error but a per-product source_unavailable
    # (tests/test_labels_m31_pipeline.py); structural errors still exit 2
    assert "relative" in _err(tmp_path, [{"asin": "B0AAAAAAA1", "images": [str(tmp_path / "a.png")]}])
    assert "inside" in _err(tmp_path, [{"asin": "B0AAAAAAA1", "images": ["../a.png"]}])
    assert "twice" in _err(tmp_path, [{"asin": "B0AAAAAAA1", "images": ["a.png", "./a.png"]}])
    assert "1..12" in _err(tmp_path, [{"asin": "B0AAAAAAA1", "images": []}])
    assert "1..12" in _err(tmp_path, [{"asin": "B0AAAAAAA1", "images": ["a.png"] * 13}])


def test_manifest_is_strict_about_shape(tmp_path):
    Image.new("RGB", (8, 8)).save(tmp_path / "a.png")
    ok = {"asin": "B0AAAAAAA1", "images": ["a.png"]}
    assert "only" in _err(tmp_path, [dict(ok, price=10)])
    assert "variant" in _err(tmp_path, [dict(ok, variant={"color": "red"})])
    assert "title" in _err(tmp_path, [dict(ok, title="")])
    assert "1..200" in _err(tmp_path, [])
    for doc in ({"schema": "x", "marketplace": "US", "products": [ok]}, {"schema": L.MANIFEST_SCHEMA, "marketplace": "DE", "products": [ok]},
                {"schema": L.MANIFEST_SCHEMA, "marketplace": "US", "products": [ok], "extra": 1}):
        (tmp_path / "m.json").write_text(json.dumps(doc))
        with pytest.raises(L.PipelineError):
            L.validate_manifest(tmp_path / "m.json")


# ---------------------------------------------------------------- cache key

def test_cache_key_is_exact_on_every_component_and_independent_of_the_asin():
    base = dict(code="c", engine={"kind": "paddle", "model_files": [["d/x", 1, 2]]}, options={"timeout_s": 30}, variant={}, image_sha256=["a" * 64, "b" * 64])
    k = L.cache_key(**base)
    assert k == L.cache_key(**dict(base))
    for change in ({"code": "c2"}, {"engine": {"kind": "paddle", "model_files": [["d/x", 1, 3]]}}, {"options": {"timeout_s": 31}},
                   {"variant": {"flavor": "x"}}, {"image_sha256": ["b" * 64, "a" * 64]}, {"image_sha256": ["a" * 64]}):
        assert L.cache_key(**{**base, **change}) != k
    assert L.engine_fingerprint(True, "t")["kind"] == "test_stub_tesseract"
    assert len(L.code_fingerprint()) == 64


@needs_tess
def test_cache_reuses_exact_matches_only_and_stores_no_names_paths_or_ocr_text(tmp_path):
    fixtures(tmp_path)
    m = manifest(tmp_path, BASE)
    cache = tmp_path / "cache"
    w1, w2 = tmp_path / "w1", tmp_path / "w2"
    w1.mkdir(), w2.mkdir()
    s1 = L.run(m, w1, cache_dir=cache, stub=True)
    assert s1["cache"] == {"enabled": True, "hits": 0, "misses": 4, "stored": 4}
    s2 = L.run(m, w2, cache_dir=cache, stub=True)
    assert s2["cache"]["hits"] == 4 and [p["cache"] for p in s2["products"]] == ["hit"] * 4
    assert (w1 / "bundle.json").read_bytes() == (w2 / "bundle.json").read_bytes()
    for f in cache.glob("*.json"):
        t = f.read_text()
        assert str(tmp_path) not in t and "lab-a" not in t and "front.png" not in t and "Magnesium 100 mg" not in t
    # another ASIN with the same image list hits; a changed variant does not
    m2 = manifest(tmp_path, [{"asin": "B0M30TEST9", "images": ["lab-a.png"]}, {"asin": "B0M30TEST8", "variant": {"flavor": "Mint"}, "images": ["lab-a.png"]}], "m2.json")
    w3 = tmp_path / "w3"
    w3.mkdir()
    s3 = L.run(m2, w3, cache_dir=cache, stub=True)
    assert [p["cache"] for p in s3["products"]] == ["hit", "miss"]
    assert s3["products"][0]["product_id"] == "asin:US:B0M30TEST9"
    b3 = json.loads((w3 / "bundle.json").read_text())
    assert {p["product_id"] for p in b3["products"]} == {"asin:US:B0M30TEST9", "asin:US:B0M30TEST8"}


# ---------------------------------------------------------------- environment abort, timeout, leakage

def test_missing_paddle_aborts_before_anything_is_exported(tmp_path, monkeypatch):
    fixtures(tmp_path)
    monkeypatch.setenv(paddle_ocr.ENV_PYTHON, str(tmp_path / "missing" / "python"))
    w = tmp_path / "w"
    w.mkdir()
    with pytest.raises(L.PipelineError) as e:
        L.run(manifest(tmp_path, BASE), w, cache_dir=None, stub=False)
    assert e.value.code == L.EXIT_ENV and "environment unavailable" in str(e.value) and str(tmp_path) not in str(e.value)
    assert not (w / "bundle.json").exists() and not (w / "extract.json").exists()
    assert L.main(["--manifest", str(tmp_path / "manifest.json"), "--work-dir", str(w), "--no-cache"]) == L.EXIT_ENV


def test_missing_tesseract_aborts(tmp_path, monkeypatch):
    fixtures(tmp_path)
    monkeypatch.setattr(L, "tesseract_path", lambda: None)
    with pytest.raises(L.PipelineError) as e:
        L.run(manifest(tmp_path, BASE), tmp_path, cache_dir=None, stub=True)
    assert e.value.code == L.EXIT_ENV and "tesseract" in str(e.value)


@needs_tess
def test_paddle_worker_start_failure_mid_run_aborts_the_run(tmp_path):
    fixtures(tmp_path)

    def boom(im, t, s):
        raise OcrError("paddle_not_available", "worker could not start")
    with pytest.raises(L.PipelineError) as e:
        L.run(manifest(tmp_path, BASE), tmp_path, cache_dir=None, reader=boom)
    assert e.value.code == L.EXIT_ENV and not (tmp_path / "bundle.json").exists()


@needs_tess
def test_per_product_wall_clock_budget_is_incomplete_and_aborts(tmp_path):
    fixtures(tmp_path)
    cache = tmp_path / "cache"
    with pytest.raises(L.PipelineError) as e:
        L.run(manifest(tmp_path, BASE[:2]), tmp_path, cache_dir=cache, stub=True, options={"max_paddle_s": 0.0})
    assert e.value.code == L.EXIT_ENV and "B0M30TEST1" in str(e.value) and "paddle_time_cap" in str(e.value)
    assert str(tmp_path) not in str(e.value) and ".png" not in str(e.value)
    assert not (tmp_path / "bundle.json").exists() and not list(cache.glob("*.json"))


def _assert_incomplete_abort(tmp_path, monkeypatch, patch, needle: str) -> None:
    from value_scope.labels import pipeline as P
    fixtures(tmp_path)
    panel(tmp_path)
    m = manifest(tmp_path, [{"asin": "B0M30TEST2", "images": ["panel.png"]}])
    w0 = tmp_path / "w0"
    w0.mkdir()
    s0 = L.run(m, w0, cache_dir=None, stub=True)  # control: the same image completes without injected failures
    assert s0["products"][0]["outcome"] in ("label_usable", "label_unusable")
    patch(P)
    cache = tmp_path / "cache"
    with pytest.raises(L.PipelineError) as e:
        L.run(m, tmp_path, cache_dir=cache, stub=True)
    msg = str(e.value)
    assert e.value.code == L.EXIT_ENV and "B0M30TEST2" in msg and needle in msg, msg
    assert str(tmp_path) not in msg and ".png" not in msg and "Magnesium" not in msg
    assert not (tmp_path / "bundle.json").exists() and not (tmp_path / "extract.json").exists() and not list(cache.glob("*.json"))


@needs_tess
def test_crop_read_timeout_aborts(tmp_path, monkeypatch):
    def patch(P):
        def boom(*a, **k):
            raise OcrError("ocr_timeout", "tesseract exceeded 30s")
        monkeypatch.setattr(P, "_crop_variant", boom)
    _assert_incomplete_abort(tmp_path, monkeypatch, patch, "crop_read_failed:ocr_timeout")


@needs_tess
def test_crop_variant_read_exception_aborts(tmp_path, monkeypatch):
    def patch(P):
        orig = P._crop_variant
        n = {"calls": 0}

        def second_fails(*a, **k):  # the base crop read works, a later variant read fails in the engine
            n["calls"] += 1
            if n["calls"] >= 2:
                raise OcrError("ocr_failed", "tesseract could not run: OSError")
            return orig(*a, **k)
        monkeypatch.setattr(P, "_crop_variant", second_fails)
    _assert_incomplete_abort(tmp_path, monkeypatch, patch, "crop_read_failed:ocr_failed")


@needs_tess
def test_per_image_crop_time_cap_aborts(tmp_path, monkeypatch):
    def patch(P):
        orig = P._analyse
        monkeypatch.setattr(P, "_analyse", lambda *a, **k: orig(*a, **{**k, "max_image_s": -1.0}))
    _assert_incomplete_abort(tmp_path, monkeypatch, patch, "crop_time_cap")


@needs_tess
def test_no_failure_path_outputs_are_unchanged_by_the_counters(tmp_path):
    """The counters live only in the M27 capture dict / product read_health; the Tesseract default and hybrid results are the
    same objects whether or not a capture is requested, and the product output only gains read_health / reads_stopped."""
    from value_scope.labels import pipeline as P
    from value_scope.labels.inputs import Entry, load_entry
    fixtures(tmp_path)
    panel(tmp_path)
    e = Entry(path="panel.png", abs_path=tmp_path / "panel.png", product_id="x")
    load_entry(e, max_pixels=L.M.DEFAULT_MAX_PIXELS, max_bytes=L.DEFAULT_MAX_BYTES)
    kw = dict(engine="tesseract", fixture_dir=None, timeout_s=30.0, psm=P.DEFAULT_PSM, localizer_name="opencv")
    cap: dict = {}
    a, b = P._analyse(e, **kw), P._analyse(e, **kw, capture=cap)
    assert repr(a) == repr(b) and "health" not in a and "read_health" not in repr(a)
    assert cap["health"] == {"crop_read_failures": 0, "crop_read_failure_codes": [], "crop_time_cap": False}
    (tmp_path / "p.json").write_text(json.dumps({"products": [{"product_id": "x", "variant": {}, "images": ["panel.png"]}]}))
    res = L.M.run_product(L.M.load_manifest(tmp_path / "p.json")[0], reader=L.tesseract_stub_reader())
    assert res["images"][0]["chosen_region"] == "crop" and res["images"][0]["tesseract_calls"] > 1 and L.infra_failure(res) is None
    assert res["images"][0]["read_health"] == cap["health"]
    assert all(att["reads_stopped"] is None and att["reads_completed"] == 2 for att in res["attempts"])
    stripped = json.loads(json.dumps(res))
    for im in stripped["images"]:
        im.pop("read_health")
    for att in stripped["attempts"]:
        att.pop("reads_stopped"), att.pop("reads_completed")
    assert set(stripped["images"][0]) == {"index", "name", "status", "error", "classification", "score", "rejected", "evidence",
                                          "chosen_region", "tesseract_calls"}
    assert "read_health" not in json.dumps(stripped) and "reads_stopped" not in json.dumps(stripped)


@needs_tess
def test_outcomes_provenance_and_no_path_leakage(tmp_path):
    fixtures(tmp_path)
    w = tmp_path / "w"
    w.mkdir()
    s = L.run(manifest(tmp_path, BASE), w, cache_dir=None, stub=True)
    out = {p["asin"]: p for p in s["products"]}
    assert [out[a]["outcome"] for a in ("B0M30TEST1", "B0M30TEST2", "B0M30TEST3", "B0M30TEST4")] == ["label_usable"] * 3 + ["no_label"]
    assert "variant_discrepancy:flavor" in out["B0M30TEST3"]["warnings"]  # a warning, never a blocker
    # the stub never claims PaddleOCR models
    assert out["B0M30TEST1"]["ocr"] == {"engine": "paddle", "models": "test_stub+tesseract_reader", "reads": 2}
    assert s["ocr_mode"] == "test_stub_tesseract" and s["pipeline_version"].endswith(":stub")
    b = json.loads((w / "bundle.json").read_text())
    shas = {p["product_id"]: p["image"]["image_sha256"] for p in b["products"] if p["image"]}
    assert shas["asin:US:B0M30TEST1"] == shas["asin:US:B0M30TEST2"]  # shared image, both usable
    for f in ("bundle.json", "extract.json"):
        t = (w / f).read_text()
        assert str(tmp_path) not in t and ".png" not in t and "Glorbium Extract 50 mg" not in t
    assert "source_text" not in (w / "bundle.json").read_text()


# ---------------------------------------------------------------- M30 correction: infrastructure failures never revoke eligibility

FAKE_WORKER = {  # stand-ins for the PaddleOCR worker process (invoked as <python> -I paddle_worker.py; args ignored)
    "crash_start": "import sys; sys.exit(1)",
    "not_ready": "import json; print(json.dumps({'ready': False}), flush=True)",
    "hang": "import time; time.sleep(60)",
    "crash_mid": "import json, sys; print(json.dumps({'ready': True, 'versions': {'fake': '1'}}), flush=True); sys.stdin.readline(); sys.exit(1)",
    "healthy": ("import json, sys\nprint(json.dumps({'ready': True, 'versions': {'fake': '1'}}), flush=True)\n"
                "for line in sys.stdin:\n    print(json.dumps({'id': json.loads(line)['id'], 'lines': []}), flush=True)\n"),
}


def fake_paddle(tmp_path: Path, mode: str, *, models: bool = True) -> dict:
    """Env pointing the adapter at a fake worker 'python' and a fake models dir (no real models, no venv)."""
    d = tmp_path / f"fake-{mode}"
    (d / "models" / "official_models").mkdir(parents=True, exist_ok=True)
    if models:
        for m in (paddle_ocr.DET_MODEL, paddle_ocr.REC_MODEL):
            (d / "models" / "official_models" / m).mkdir(exist_ok=True)
    py = d / "python"
    py.write_text(f"#!{sys.executable}\n{FAKE_WORKER[mode]}\n")
    py.chmod(0o755)
    return {paddle_ocr.ENV_PYTHON: str(py), paddle_ocr.ENV_MODELS: str(d / "models")}


def _set(monkeypatch, env: dict) -> None:
    for k, v in env.items():
        monkeypatch.setenv(k, v)


@pytest.mark.parametrize("mode", ["crash_start", "not_ready", "hang"])
def test_warm_start_failure_aborts_before_extraction(tmp_path, monkeypatch, mode):
    fixtures(tmp_path)
    _set(monkeypatch, fake_paddle(tmp_path, mode))
    calls: list = []
    monkeypatch.setattr(L.M, "run_product", lambda *a, **k: calls.append(1))
    t = time.monotonic()
    with pytest.raises(L.PipelineError) as e:
        L.run(manifest(tmp_path, BASE), tmp_path, cache_dir=tmp_path / "cache", startup_timeout_s=1.0)
    assert e.value.code == L.EXIT_ENV and "worker start failed" in str(e.value) and str(tmp_path) not in str(e.value)
    assert not calls and not (tmp_path / "bundle.json").exists() and not (tmp_path / "cache").exists()
    assert time.monotonic() - t < 30


@needs_tess
def test_worker_crash_mid_run_aborts_the_whole_run_and_caches_nothing(tmp_path, monkeypatch):
    fixtures(tmp_path)
    _set(monkeypatch, fake_paddle(tmp_path, "crash_mid"))
    with pytest.raises(L.PipelineError) as e:
        L.run(manifest(tmp_path, BASE), tmp_path, cache_dir=tmp_path / "cache")
    assert e.value.code == L.EXIT_ENV and "paddle_ocr_failed" in str(e.value)
    assert not (tmp_path / "bundle.json").exists() and not list((tmp_path / "cache").glob("*.json"))


@needs_tess
def test_genuine_no_label_with_a_healthy_worker_is_exported(tmp_path, monkeypatch):
    fixtures(tmp_path)
    _set(monkeypatch, fake_paddle(tmp_path, "healthy"))
    s = L.run(manifest(tmp_path, [BASE[3]]), tmp_path, cache_dir=None)
    assert [p["outcome"] for p in s["products"]] == ["no_label"] and s["ocr_mode"] == "paddle"
    assert json.loads((tmp_path / "bundle.json").read_text())["products"][0]["state"] == "no_label"


@pytest.mark.parametrize("res,infra", [
    ({"attempts": [{"reasons": ["paddle_ocr_timeout"]}]}, "paddle_ocr_timeout"),
    ({"attempts": [{"reasons": ["paddle_ocr_failed"]}, {"reasons": []}]}, "paddle_ocr_failed"),
    ({"attempts": [], "images": [{"status": "error", "error": {"code": "ocr_timeout"}}]}, "image_ocr_timeout"),
    ({"attempts": [{"reasons": ["paddle_time_cap"]}]}, "paddle_time_cap"),
    ({"attempts": [{"reasons": [], "reads_stopped": "time_cap"}]}, "paddle_reads_cut_by_time_cap"),
    ({"attempts": [{"reasons": [], "reads_stopped": "pixel_cap"}]}, None),
    ({"attempts": [], "images": [{"status": "ok", "read_health": {"crop_read_failures": 1, "crop_read_failure_codes": ["ocr_timeout"]}}]},
     "crop_read_failed:ocr_timeout"),
    ({"attempts": [], "images": [{"status": "ok", "read_health": {"crop_read_failures": 0, "crop_time_cap": True}}]}, "crop_time_cap"),
    ({"attempts": [], "images": [{"status": "ok", "read_health": {"crop_read_failures": 0, "crop_time_cap": False}}]}, None),
    ({"attempts": [], "images": [{"status": "error", "error": {"code": "corrupt_image"}}]}, None),
    ({"attempts": [{"reasons": ["no_supported_quantity"]}]}, None),
])
def test_infra_vs_genuine_classification(res, infra):
    assert L.infra_failure(res) == infra


@needs_tess
def test_timeout_then_successful_retry_caches_only_the_complete_run(tmp_path):
    fixtures(tmp_path)
    cache = tmp_path / "cache"
    good = L.tesseract_stub_reader()

    def timeout_once(im, t, s):
        raise OcrError("ocr_timeout", "read exceeded")
    with pytest.raises(L.PipelineError):
        L.run(manifest(tmp_path, BASE[1:2]), tmp_path, cache_dir=cache, stub=True, reader=timeout_once)
    assert not list(cache.glob("*.json")) if cache.exists() else True
    s = L.run(manifest(tmp_path, BASE[1:2]), tmp_path, cache_dir=cache, stub=True, reader=good)
    assert s["cache"] == {"enabled": True, "hits": 0, "misses": 1, "stored": 1}
    s2 = L.run(manifest(tmp_path, BASE[1:2]), tmp_path, cache_dir=cache, stub=True, reader=good)
    assert s2["cache"]["hits"] == 1


@needs_tess
def test_budget_truncated_two_read_extraction_aborts_and_is_not_cached(tmp_path):
    fixtures(tmp_path)
    cache = tmp_path / "cache"
    inner = L.tesseract_stub_reader()

    def slow(im, t, s):
        out = inner(im, t, s)
        time.sleep(1.2)
        return out
    with pytest.raises(L.PipelineError) as e:  # the second planned read was cut by the per-product wall-clock budget
        L.run(manifest(tmp_path, BASE[1:2]), tmp_path, cache_dir=cache, stub=True, reader=slow, options={"max_paddle_s": 1.0})
    assert e.value.code == L.EXIT_ENV and "B0M30TEST2" in str(e.value) and "time_cap" in str(e.value)
    assert not (tmp_path / "bundle.json").exists() and not list(cache.glob("*.json"))
    res = {"state": "label_usable", "images": [{"status": "ok"}], "attempts": [{"state": "label_usable", "reads_completed": 2}],
           "ocr": {"reads": ["base", "otsu"]}}
    assert L._cacheable(res, 2) and not L._cacheable({**res, "attempts": [{"state": "label_usable", "reads_completed": 1}]}, 2)
    assert not L._cacheable({**res, "ocr": {"reads": ["base"]}}, 2)
    assert not L._cacheable({**res, "attempts": [{"state": "extraction_unavailable", "reads_completed": 0}, res["attempts"][0]]}, 2)


# ---------------------------------------------------------------- the one command, end to end (real importer + real local D1 + HTTP)

def _have_node_stack() -> bool:
    return shutil.which("node") is not None and shutil.which("uv") is not None and (REPO / "node_modules" / ".bin" / "wrangler").exists()


needs_stack = pytest.mark.skipif(not (_have_node_stack() and tesseract_path() is not None), reason="node / uv / wrangler / tesseract missing")


def _run(m: Path, persist: Path, out: Path, *extra: str, env: dict | None = None) -> tuple[int, dict]:
    r = subprocess.run(["node", str(SCRIPT), "--manifest", str(m), "--persist-to", str(persist), "--summary", str(out), *extra],  # noqa: S603
                       cwd=REPO, capture_output=True, text=True, timeout=600, env=env)
    return r.returncode, json.loads(out.read_text())


def _check(s: dict, kind: str) -> list[dict]:
    return [c for c in s["api"]["checks"] if c["kind"] == kind]


@needs_stack
def test_one_command_end_to_end_with_replacement_idempotence_and_aborts(tmp_path):
    import tempfile
    fixtures(tmp_path)
    draw(tmp_path / "two.png", HEAD + ["Zinc 11 mg 100%", "Copper 2 mg 222%", "Iron 8 mg 44%", "", "Supplement Facts", "Serving Size 2 Scoops (60g)",
                                       "Amount Per Serving    % Daily Value", "Zinc 40 mg 364%", "Calcium 200 mg 15%"], size=(1000, 1100))
    persist = Path(tempfile.mkdtemp(prefix="vs-m30-test-"))
    try:
        cache = str(tmp_path / "cache")
        m = manifest(tmp_path, BASE)
        code, s = _run(m, persist, tmp_path / "s1.json", "--test-ocr-stub", "--demo-controls", "--cache-dir", cache)
        assert code == 0 and s["ok"] is True and s["aborted"] is None, s["api"]
        out = {p["asin"]: p for p in s["products"]}
        assert out["B0M30TEST1"]["outcome"] == out["B0M30TEST2"]["outcome"] == out["B0M30TEST3"]["outcome"] == "label_usable"
        assert out["B0M30TEST4"]["outcome"] == "no_label"
        assert out["B0M30TEST1"]["stored_nutrients"] == {"present": 4, "zero": 0, "unavailable": 0, "unmapped": 1}
        ratios = _check(s, "nutrient_ratio")
        assert len(ratios) >= 2 and all(c["ok"] and c["ranked"] >= 1 and not c["bad_operands"] and not c["leaked_asins"] for c in ratios)
        assert all(set(c["ranked_asins"]) == {"B0M30TEST1", "B0M30TEST2", "B0M30TEST3"} for c in ratios)  # shared image + flavor warning rank
        assert _check(s, "price_blocked")[0]["ok"] and _check(s, "net_mass_blocked")[0]["ok"]
        inel = _check(s, "ineligible_excluded")[0]
        assert inel["ok"] and inel["checked"] == 2  # the no-label product and the USDA-only control
        assert _check(s, "search")[0]["ok"] and s["ingest"]["written"] == 4 and s["d1"]["changed"] is True
        text = (tmp_path / "s1.json").read_text()
        assert str(tmp_path) not in text and str(persist) not in text and ".png" not in text and "Glorbium" not in text

        # repeat: no D1 change at all
        code, s2 = _run(m, persist, tmp_path / "s2.json", "--test-ocr-stub", "--demo-controls", "--cache-dir", cache)
        # (M31: an unchanged product is reused from D1 by its source_key: not extracted, not exported, not imported)
        assert code == 0 and s2["ingest"] == {"products": 0, "written": 0, "unchanged": 0} and s2["d1"]["changed"] is False
        assert [p["outcome"] for p in s2["products"]] == ["reused_stored"] * 4 and s2["ocr"]["products_extracted"] == 0

        # infrastructure failures on the real (non-stub) path with eligible products already in D1: exit 3, D1 byte-unchanged
        fp = s2["d1"]["fingerprint_after"]
        for i, (mode, extra) in enumerate([("missing_models", ()), ("crash_start", ()), ("hang", ("--paddle-startup-timeout-s", "1")),
                                           ("crash_mid", ())]):
            env = dict(os.environ, **fake_paddle(tmp_path, "healthy" if mode == "missing_models" else mode, models=mode != "missing_models"))
            code, si = _run(m, persist, tmp_path / f"si{i}.json", "--no-cache", "--demo-controls", *extra, env=env)
            assert code == 3 and si["aborted"]["stage"] == "environment" and si["ingest"] is None and si["d1"]["changed"] is None, (mode, si["aborted"])
        code, s2b = _run(m, persist, tmp_path / "s2b.json", "--test-ocr-stub", "--demo-controls", "--cache-dir", cache)
        assert code == 0 and s2b["d1"]["fingerprint_before"] == fp and s2b["d1"]["changed"] is False and s2b["ingest"]["written"] == 0
        assert all(set(c["ranked_asins"]) == {"B0M30TEST1", "B0M30TEST2", "B0M30TEST3"} for c in _check(s2b, "nutrient_ratio"))

        # one explicit --ratio is accepted; every requested ratio must rank
        code, sr = _run(m, persist, tmp_path / "sr.json", "--test-ocr-stub", "--demo-controls", "--cache-dir", cache, "--ratio", "zinc/sodium")
        acc = _check(sr, "acceptance")[0]
        assert code == 0 and acc["mode"] == "explicit" and acc["ratios_tried"] == acc["ratios_ranked"] == 1 and sr["d1"]["changed"] is False

        # a genuine completed no_label extraction (healthy worker) does update that product's eligibility
        env = dict(os.environ, **fake_paddle(tmp_path, "healthy"))
        code, sg = _run(manifest(tmp_path, [dict(BASE[0], images=["front.png"])], "mg.json"), persist, tmp_path / "sg.json", "--no-cache", env=env)
        assert sg["aborted"] is None and sg["ingest"]["written"] == 1 and sg["products"][0]["stored_state"] == "no_label"
        assert sg["products"][0]["stored_nutrients"]["present"] == 0 and sg["d1"]["changed"] is True

        # replacement: A loses its label (no_label), C's new label is unusable (two panels in one image); B, D unchanged -> A and C stop ranking
        rep = [dict(BASE[0], images=["front.png"]), BASE[1], dict(BASE[2], images=["two.png"]), BASE[3]]
        code, s3 = _run(manifest(tmp_path, rep, "m3.json"), persist, tmp_path / "s3.json", "--test-ocr-stub", "--demo-controls", "--cache-dir", cache)
        o3 = {p["asin"]: p for p in s3["products"]}
        assert o3["B0M30TEST1"]["outcome"] == "no_label" and o3["B0M30TEST1"]["stored_nutrients"]["present"] == 0
        assert o3["B0M30TEST3"]["outcome"] == "label_unusable" and "multiple_panels_unsupported" in o3["B0M30TEST3"]["reasons"]
        assert o3["B0M30TEST3"]["stored_nutrients"]["present"] == 0 and s3["ingest"]["written"] == 2  # M31: only the changed products are exported
        for c in _check(s3, "nutrient_ratio"):
            assert c["ranked_asins"] == ["B0M30TEST2"]
        assert code == 0 and _check(s3, "ineligible_excluded")[0]["checked"] == 4

        # per-product wall-clock budget exhausted = incomplete extraction: exit 3, the eligible product B keeps its nutrition
        code, s4 = _run(m, persist, tmp_path / "s4.json", "--test-ocr-stub", "--demo-controls", "--cache-dir", cache, "--max-product-paddle-s", "0")
        assert code == 3 and s4["aborted"]["stage"] == "environment" and "B0M30TEST1" in s4["aborted"]["reason"] and s4["ingest"] is None
        code, s4b = _run(manifest(tmp_path, rep, "m3.json"), persist, tmp_path / "s4b.json", "--test-ocr-stub", "--demo-controls", "--cache-dir", cache)
        assert code == 0 and s4b["d1"]["fingerprint_before"] == s3["d1"]["fingerprint_after"] and s4b["ingest"]["written"] == 0
        assert all(c["ranked_asins"] == ["B0M30TEST2"] for c in _check(s4b, "nutrient_ratio"))

        # environment failure (no PaddleOCR) on the real path: aborts before any D1 work, persisted state untouched
        fresh = persist / "fresh"
        env = dict(os.environ, **{paddle_ocr.ENV_PYTHON: str(tmp_path / "missing" / "python")})
        code, s5 = _run(m, fresh, tmp_path / "s5.json", "--no-cache", env=env)
        assert code == 3 and s5["aborted"]["stage"] == "environment" and s5["ingest"] is None and not fresh.exists()
        assert str(tmp_path) not in (tmp_path / "s5.json").read_text()

        # a bad manifest aborts as input error; --remote is refused outright
        code, s6 = _run(manifest(tmp_path, [{"asin": "bad", "images": ["front.png"]}], "m6.json"), fresh, tmp_path / "s6.json", "--test-ocr-stub")
        assert code == 2 and s6["aborted"]["stage"] == "manifest" and not fresh.exists()
        r = subprocess.run(["node", str(SCRIPT), "--manifest", str(m), "--remote"], cwd=REPO, capture_output=True, text=True, timeout=60)  # noqa: S603
        assert r.returncode == 2 and "refusing" in r.stderr

        # dry-run: extraction + real TS validation, no D1, no server
        code, s7 = _run(m, fresh, tmp_path / "s7.json", "--test-ocr-stub", "--cache-dir", cache, "--dry-run")
        assert code == 0 and s7["mode"] == "dry_run" and s7["ingest"] is None and not s7["api"]["checks"] and not fresh.exists()
        assert {p["asin"]: p["outcome"] for p in s7["products"]}["B0M30TEST1"] == "label_usable"
    finally:
        shutil.rmtree(persist, ignore_errors=True)
