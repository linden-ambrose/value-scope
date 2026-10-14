"""M20 input stage, OCR adapters, multi-image, CLI and determinism tests. SYNTHETIC OCR fixtures; PNGs are generated tiny images."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from labels_support import FIXTURES, LABEL_DUAL, LABEL_SINGLE, make_png, write_fixture
from PIL import Image, ImageDraw, ImageFont

from value_scope.labels.__main__ import main
from value_scope.labels.inputs import InputError
from value_scope.labels.ocr import OcrError, load_fixture, parse_tsv, run_tesseract
from value_scope.labels.pipeline import run, to_json

REPO = Path(__file__).resolve().parents[1]
GOLDEN = FIXTURES / "golden"
GOLDEN_JSON = REPO / "worker" / "test" / "fixtures" / "m20-label-extraction.json"


def go(src: Path, fx: Path, **kw):
    return run(src, engine="fixture", fixture_dir=fx, **kw)


@pytest.fixture
def workdir(tmp_path):
    (tmp_path / "in").mkdir()
    (tmp_path / "fx").mkdir()
    return tmp_path


def add(workdir, name, block, seed, *, key=None):
    data = make_png(workdir / "in" / name, seed)
    write_fixture(workdir / "fx", key or name, block)
    return data


# ------------------------------------------------------------------ input stage
class TestInputStage:
    def test_corrupt_image_is_a_per_image_error(self, workdir):
        (workdir / "in" / "bad.png").write_bytes(b"not an image at all")
        add(workdir, "good.png", LABEL_SINGLE, 1)
        r = go(workdir / "in", workdir / "fx")
        by = {i.path: i for i in r.images}
        assert by["bad.png"].status == "error" and by["bad.png"].error.code == "corrupt_image"
        assert by["good.png"].classification.label == "likely_label"

    def test_truncated_png_is_corrupt(self, workdir):
        data = make_png(workdir / "in" / "t.png", 5)
        (workdir / "in" / "t.png").write_bytes(data[: len(data) // 2])
        assert go(workdir / "in", workdir / "fx").images[0].error.code == "corrupt_image"

    def test_unsupported_format(self, workdir):
        make_png(workdir / "in" / "anim.gif", 1, fmt="GIF")
        e = go(workdir / "in", workdir / "fx").images[0].error
        assert e.code == "unsupported_format"

    def test_oversized_pixels(self, workdir):
        make_png(workdir / "in" / "big.png", 1, size=(100, 100))
        r = go(workdir / "in", workdir / "fx", max_pixels=5000)
        assert r.images[0].error.code == "image_too_large" and r.summary["errors"] == 1

    def test_oversized_bytes(self, workdir):
        make_png(workdir / "in" / "big.png", 1, size=(64, 64))
        r = go(workdir / "in", workdir / "fx", max_bytes=10)
        assert r.images[0].error.code == "file_too_large"

    def test_missing_file_in_manifest(self, workdir):
        (workdir / "m.json").write_text(json.dumps([{"path": "nope.png", "product_id": "p"}]))
        assert go(workdir / "m.json", workdir / "fx").images[0].error.code == "file_not_found"

    def test_max_images_cap(self, workdir):
        for k in range(3):
            add(workdir, f"i{k}.png", LABEL_SINGLE, k + 1)
        r = go(workdir / "in", workdir / "fx", max_images=2)
        assert len(r.images) == 2 and r.errors[0].code == "max_images_exceeded"

    def test_identical_bytes_deduplicated_within_product(self, workdir):
        a = add(workdir, "a.png", LABEL_SINGLE, 1)
        (workdir / "in" / "b.png").write_bytes(a)
        r = go(workdir / "in", workdir / "fx")
        assert [i.status for i in r.images] == ["ok", "duplicate"]
        assert r.images[1].duplicate_of == "a.png" and r.images[1].sha256 == r.images[0].sha256
        assert r.images[1].panel is None

    def test_same_bytes_different_products_are_not_merged(self, workdir):
        a = add(workdir, "a.png", LABEL_SINGLE, 1)
        (workdir / "in" / "b.png").write_bytes(a)
        (workdir / "m.json").write_text(json.dumps([{"path": "in/a.png", "product_id": "p1"}, {"path": "in/b.png", "product_id": "p2"}]))
        r = go(workdir / "m.json", workdir / "fx", )
        assert [i.status for i in r.images] == ["ok", "ok"] and {g.product_id for g in r.products} == {"p1", "p2"}

    def test_bad_inputs_raise_input_error(self, workdir):
        (workdir / "m.json").write_text('{"images": 3}')
        with pytest.raises(InputError):
            go(workdir / "m.json", workdir / "fx")
        (workdir / "n.json").write_text("[{\"nopath\": 1}]")
        with pytest.raises(InputError):
            go(workdir / "n.json", workdir / "fx")

    def test_paths_are_relative_not_absolute(self, workdir):
        add(workdir, "a.png", LABEL_SINGLE, 1)
        txt = to_json(go(workdir / "in", workdir / "fx"))
        assert str(workdir) not in txt

    def test_exif_orientation_applied(self, workdir):
        im = Image.new("L", (40, 20), 255)
        exif = Image.Exif()
        exif[0x0112] = 6
        im.save(workdir / "in" / "r.jpg", format="JPEG", exif=exif)
        write_fixture(workdir / "fx", "r.jpg", LABEL_SINGLE)
        r = go(workdir / "in", workdir / "fx")
        assert r.images[0].preprocessing.exif_transpose_applied is True
        assert r.images[0].image.width == 40  # header size as stored; preprocessing reports the oriented size
        assert r.images[0].preprocessing.original_size == (20, 40)

    def test_upscale_is_bounded(self, workdir):
        add(workdir, "s.png", LABEL_SINGLE, 1)
        pre = go(workdir / "in", workdir / "fx").images[0].preprocessing
        assert pre.scale == 3.0 and pre.steps == ["exif_transpose", "grayscale", "autocontrast", "upscale"]


# ------------------------------------------------------------------ fixture engine
class TestFixtureEngine:
    def test_lookup_by_sha_then_filename(self, workdir):
        data = make_png(workdir / "in" / "x.png", 1)
        import hashlib
        write_fixture(workdir / "fx", hashlib.sha256(data).hexdigest(), LABEL_SINGLE)
        r = go(workdir / "in", workdir / "fx")
        assert r.images[0].ocr.source == hashlib.sha256(data).hexdigest() + ".json"

    def test_missing_fixture_is_an_error_entry(self, workdir):
        make_png(workdir / "in" / "x.png", 1)
        assert go(workdir / "in", workdir / "fx").images[0].error.code == "fixture_not_found"

    def test_invalid_fixture(self, workdir):
        make_png(workdir / "in" / "x.png", 1)
        (workdir / "fx" / "x.png.json").write_text('{"words": [{"text": 1}]}')
        assert go(workdir / "in", workdir / "fx").images[0].error.code == "fixture_invalid"

    def test_load_fixture_not_found_raises(self, tmp_path):
        with pytest.raises(OcrError):
            load_fixture(tmp_path, "0" * 64, "a.png")


def test_parse_tsv_maps_boxes_and_drops_noise():
    tsv = "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n" \
          "5\t1\t1\t1\t1\t1\t30\t60\t90\t30\t96.5\tCalories\n5\t1\t1\t1\t1\t2\t150\t60\t30\t30\t-1\tjunk\n4\t1\t1\t1\t1\t0\t0\t0\t1\t1\t-1\t\n"
    ws = parse_tsv(tsv, 3.0)
    assert len(ws) == 1 and (ws[0].text, ws[0].left, ws[0].top, ws[0].width, ws[0].conf) == ("Calories", 10, 20, 30, 96.5)


# ------------------------------------------------------------------ multi-image
class TestMultiImage:
    def test_conflicting_panels_stay_separate_and_are_flagged(self, workdir):
        add(workdir, "a.png", LABEL_SINGLE, 1)
        add(workdir, "b.png", LABEL_SINGLE.replace("Protein 6g", "Protein 9g"), 2)
        (workdir / "m.json").write_text(json.dumps([{"path": "in/a.png", "product_id": "p"}, {"path": "in/b.png", "product_id": "p"}]))
        r = go(workdir / "m.json", workdir / "fx")
        g = r.products[0]
        assert g.conflict and [c.field for c in g.conflicts] == ["nutrient:protein@per_serving"]
        assert len(g.panel_sha256s) == 2
        for im in r.images:  # panels are not merged: each keeps only its own value
            assert [x.amount for x in im.panel.rows if x.name == "Protein"] in ([6.0], [9.0])

    def test_agreeing_panels_have_no_conflict(self, workdir):
        add(workdir, "a.png", LABEL_SINGLE, 1)
        add(workdir, "b.png", LABEL_SINGLE, 2)
        (workdir / "m.json").write_text(json.dumps([{"path": "in/a.png", "product_id": "p"}, {"path": "in/b.png", "product_id": "p"}]))
        g = go(workdir / "m.json", workdir / "fx").products[0]
        assert g.conflict is False and len(g.panel_sha256s) == 2

    def test_rows_never_cross_products(self, workdir):
        add(workdir, "a.png", LABEL_SINGLE, 1)
        add(workdir, "b.png", LABEL_DUAL, 2)
        (workdir / "m.json").write_text(json.dumps([{"path": "in/a.png", "product_id": "p1"}, {"path": "in/b.png", "product_id": "p2"}]))
        r = go(workdir / "m.json", workdir / "fx")
        assert all(not g.conflict for g in r.products)
        assert {g.product_id: len(g.panel_sha256s) for g in r.products} == {"p1": 1, "p2": 1}

    def test_images_without_product_id_are_not_grouped(self, workdir):
        add(workdir, "a.png", LABEL_SINGLE, 1)
        assert go(workdir / "in", workdir / "fx").products == []


# ------------------------------------------------------------------ gate
def test_gate_every_panel_is_not_linked_and_unverified(workdir):
    add(workdir, "a.png", LABEL_SINGLE, 1)
    add(workdir, "b.png", LABEL_DUAL, 2)
    (workdir / "m.json").write_text(json.dumps([{"path": "in/a.png", "product_id": "p", "offer_id": "o1"}, {"path": "in/b.png", "product_id": "q"}]))
    r = go(workdir / "m.json", workdir / "fx")
    for im in r.images:
        v = im.verification
        assert (v.source, v.verified, v.offer_link) == ("label_extraction", False, "not_linked")
        assert all(x.verified is False for x in im.panel.rows) and all(c.verified is False for c in im.panel.container_amounts)
    assert "offer_id in the manifest is an assertion" in r.images[0].verification.reason
    assert "offer_id" not in r.images[1].verification.reason


def test_non_label_and_uncertain_images_carry_no_panel_and_no_verification(workdir):
    add(workdir, "front.png", "ORGANIC GRANOLA\nNet Wt 12 oz", 1)
    r = go(workdir / "in", workdir / "fx")
    im = r.images[0]
    assert im.classification.label == "other" and im.panel is None and im.verification is None


# ------------------------------------------------------------------ determinism, golden, CLI
def test_output_is_deterministic():
    a = to_json(go(GOLDEN / "manifest.json", GOLDEN / "ocr"))
    b = to_json(go(GOLDEN / "manifest.json", GOLDEN / "ocr"))
    assert a == b and "generated_at" not in a
    assert a == json.dumps(json.loads(a), sort_keys=True, indent=2, ensure_ascii=False) + "\n"


def test_generated_at_only_when_passed():
    r = go(GOLDEN / "manifest.json", GOLDEN / "ocr", generated_at="2026-10-13T00:00:00Z")
    assert json.loads(to_json(r))["generated_at"] == "2026-10-13T00:00:00Z"


def test_golden_matches_committed_typescript_fixture():
    produced = json.loads(to_json(go(GOLDEN / "manifest.json", GOLDEN / "ocr")))
    committed = json.loads(GOLDEN_JSON.read_text(encoding="utf-8"))
    assert "SYNTHETIC" in committed.pop("_synthetic")
    assert produced == committed


def test_cli_writes_output_and_exits_zero(tmp_path, capsys):
    out = tmp_path / "o.json"
    rc = main(["--input", str(GOLDEN / "manifest.json"), "--output", str(out), "--engine", "fixture", "--fixture-dir", str(GOLDEN / "ocr")])
    assert rc == 0 and out.read_text() == to_json(go(GOLDEN / "manifest.json", GOLDEN / "ocr"))
    assert "likely label" in capsys.readouterr().out


def _cli(*args):
    env = {**os.environ, "PYTHONPATH": str(REPO / "src")}
    return subprocess.run([sys.executable, "-m", "value_scope.labels", *args], capture_output=True, text=True, env=env, timeout=60)


def test_cli_help():
    p = _cli("--help")
    assert p.returncode == 0 and "--engine" in p.stdout and "--fixture-dir" in p.stdout and "--max-images" in p.stdout


@pytest.mark.parametrize("args", [
    [],
    ["--input", "x", "--output", "o", "--engine", "bogus"],
    ["--input", "x", "--output", "o", "--engine", "fixture"],
    ["--input", "/definitely/not/here", "--output", "o", "--engine", "fixture", "--fixture-dir", "."],
    ["--input", ".", "--output", "o", "--engine", "fixture", "--fixture-dir", ".", "--max-images", "0"],
])
def test_cli_bad_args_exit_nonzero_with_message(args):
    p = _cli(*args)
    assert p.returncode != 0 and p.stderr.strip() != ""


def test_cli_bad_manifest_exit_code(tmp_path):
    bad = tmp_path / "m.json"
    bad.write_text("{not json")
    p = _cli("--input", str(bad), "--output", str(tmp_path / "o.json"), "--engine", "fixture", "--fixture-dir", str(tmp_path))
    assert p.returncode == 2 and "error:" in p.stderr and not (tmp_path / "o.json").exists()


def test_tesseract_engine_without_binary_is_a_clear_error(workdir, monkeypatch):
    monkeypatch.setattr("value_scope.labels.pipeline.tesseract_path", lambda: None)
    with pytest.raises(InputError, match="tesseract"):
        run(workdir / "in", engine="tesseract")


def test_tesseract_timeout_is_an_error_entry(workdir, monkeypatch):
    add(workdir, "a.png", LABEL_SINGLE, 1)
    def boom(*a, **k):
        raise OcrError("ocr_timeout", "tesseract exceeded 1s")
    monkeypatch.setattr("value_scope.labels.pipeline.tesseract_path", lambda: "/usr/bin/tesseract")
    monkeypatch.setattr("value_scope.labels.pipeline.run_tesseract", boom)
    r = run(workdir / "in", engine="tesseract", timeout_s=1)
    assert r.images[0].error.code == "ocr_timeout"


def test_run_tesseract_mocked_subprocess(monkeypatch):
    import subprocess as sp
    from value_scope.labels import ocr
    monkeypatch.setattr(ocr, "tesseract_path", lambda: "/usr/bin/tesseract")
    seen = {}
    def fake(cmd, **kw):
        seen["cmd"], seen["timeout"] = cmd, kw["timeout"]
        return sp.CompletedProcess(cmd, 0, "level\n5\t1\t1\t1\t1\t1\t3\t6\t9\t3\t90\tHi\n", "")
    monkeypatch.setattr(ocr.subprocess, "run", fake)
    ws = run_tesseract(Image.new("L", (10, 10)), psm=6, timeout_s=7, scale=1.0)
    assert ws[0].text == "Hi" and seen["timeout"] == 7 and "--psm" in seen["cmd"] and seen["cmd"][seen["cmd"].index("--psm") + 1] == "6"


# ------------------------------------------------------------------ real Tesseract smoke (skipped when the binary is absent)
@pytest.mark.skipif(shutil.which("tesseract") is None, reason="tesseract binary not installed")
def test_tesseract_smoke_pipeline_runs(tmp_path):
    im = Image.new("L", (700, 420), 255)
    d = ImageDraw.Draw(im)
    font = ImageFont.load_default()
    for k, line in enumerate(["Nutrition Facts", "Serving size 1 cup (240mL)", "Calories 90", "Total Fat 3g", "Sodium 480mg", "Protein 6g"]):
        d.text((20, 20 + k * 50), line, fill=0, font=font)
    (tmp_path / "in").mkdir()
    im.save(tmp_path / "in" / "label.png")
    r = run(tmp_path / "in", engine="tesseract", timeout_s=60)
    img = r.images[0]
    # pipeline-only check: no accuracy is asserted
    assert img.status == "ok" and img.ocr.engine == "tesseract" and img.ocr.psm == 6
    assert img.classification.label in ("likely_label", "uncertain", "other")
    json.loads(to_json(r))
