"""M31 pipeline (T-B): ephemeral staging + D1 as the nutrient cache, driven through the M30 command. SYNTHETIC data only: label
images are drawn at test time; PaddleOCR is replaced by the Tesseract stand-in (``--test-ocr-stub``) or fake worker processes."""
from __future__ import annotations

import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest
from PIL import Image, ImageDraw

from test_labels_m30 import HEAD, REPO, SCRIPT, _font, draw, fake_paddle, fixtures, manifest, needs_stack, needs_tess
from value_scope.labels import label_pipeline as L

CAPS_HEAD = ["Supplement Facts", "Serving Size 2 Capsules", "Servings Per Container 30", "Amount Per Serving    % Daily Value"]
OCR_LINES = ("Magnesium 100 mg 24%", "Glorbium Extract 50 mg", "Serving Size 2 Capsules")


def caps(d: Path, mg: int = 120) -> None:
    draw(d / "caps.png", CAPS_HEAD + ["Vitamin C 80 mg 89%", f"Magnesium {mg} mg 29%", "Zinc 8 mg 73%", "Sodium 40 mg 2%"])


def snapshot(d: Path) -> dict:
    return {p.name: (p.stat().st_mtime_ns, p.read_bytes()) for p in sorted(d.iterdir()) if p.is_file()}


def stage_root(tmp_path: Path) -> Path:
    r = tmp_path / "stage-root"
    r.mkdir(exist_ok=True)
    return r


def leftovers(root: Path) -> list[str]:
    return sorted(p.name for p in root.iterdir() if p.name.startswith(("vs-label-stage-", "vs-paddle-", "vs-m30-")))


def _run_l(tmp_path, products, **kw):
    w = tmp_path / f"w{time.monotonic_ns()}"
    w.mkdir()
    kw.setdefault("stage_root", stage_root(tmp_path))
    kw.setdefault("cache_dir", None)
    return L.run(manifest(tmp_path, products, "m.json"), w, **kw), w


P1 = {"asin": "B0M31AAAA1", "title": "Gram A", "images": ["lab-a.png"]}
P2 = {"asin": "B0M31AAAA2", "title": "Gram A, other ASIN (same image)", "images": ["lab-a.png"]}
P3 = {"asin": "B0M31CAPS1", "title": "Capsules", "images": ["caps.png"]}
P4 = {"asin": "B0M31NOLB1", "title": "No label", "images": ["front.png"]}


# ---------------------------------------------------------------- lifecycle, cleanup, sources

@needs_tess
def test_staging_is_per_product_and_removed_on_success_and_genuine_failure(tmp_path):
    fixtures(tmp_path)
    caps(tmp_path)
    before = snapshot(tmp_path)
    root = stage_root(tmp_path)
    seen: list[list[str]] = []
    inner = L.tesseract_stub_reader()

    def spy(im, t, s):  # while OCR runs, only the current product's staged copies exist
        d = next(root.glob("vs-label-stage-*"))
        seen.append(sorted(p.name for p in d.iterdir() if p.is_dir()))
        return inner(im, t, s)
    s, w = _run_l(tmp_path, [P1, P3, P4], stub=True, reader=spy)
    assert [p["outcome"] for p in s["products"]] == ["label_usable", "label_usable", "no_label"]
    assert all(p["cleanup"] == "removed" and p["ocr_ran"] for p in s["products"])
    assert seen and all(len(x) == 1 for x in seen) and {x[0] for x in seen} == {"p0", "p1"}
    assert leftovers(root) == [] and s["cleanup"] == {"errors": [], "staging_dir_removed": True}
    assert 0 < s["staging"]["peak_bytes"] <= max(p["staging_bytes"] for p in s["products"])
    assert snapshot(tmp_path) == {**before, "m.json": snapshot(tmp_path)["m.json"]}  # sources untouched, nothing new beside them
    b = json.loads((w / "bundle.json").read_text())
    assert b["schema"] == "valuescope.label_ingest.v2" and all(re.fullmatch(r"[0-9a-f]{64}", p["source_key"]) for p in b["products"])
    keys = {p["product_id"]: p["source_key"] for p in s["products"]}
    assert {p["product_id"]: p["source_key"] for p in b["products"]} == keys


@needs_tess
def test_infra_abort_and_timeout_remove_staging_and_the_paddle_session_dir(tmp_path, monkeypatch):
    import tempfile
    fixtures(tmp_path)
    t = tmp_path / "ostmp"
    t.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(t))
    root = stage_root(tmp_path)
    for k, v in fake_paddle(tmp_path, "crash_mid").items():
        monkeypatch.setenv(k, v)
    with pytest.raises(L.PipelineError) as e:
        _run_l(tmp_path, [P1], cache_dir=tmp_path / "cache")
    assert e.value.code == L.EXIT_ENV and "B0M31AAAA1" in str(e.value)
    assert leftovers(root) == [] and leftovers(t) == [] and not list((tmp_path / "cache").glob("*.json"))
    with pytest.raises(L.PipelineError) as e2:  # per-product wall-clock budget: incomplete -> abort, cleaned
        _run_l(tmp_path, [P1], stub=True, options={"max_paddle_s": 0.0})
    assert e2.value.code == L.EXIT_ENV and leftovers(root) == []


@needs_tess
def test_sigterm_mid_extraction_removes_staging(tmp_path):
    fixtures(tmp_path)
    root = stage_root(tmp_path)
    m = manifest(tmp_path, [P1], "m.json")
    w = tmp_path / "w"
    w.mkdir()
    code = ("import sys, time\nfrom value_scope.labels import label_pipeline as L\n"
            "L.M.run_product = lambda *a, **k: time.sleep(60)\n"
            f"sys.exit(L.main(['--manifest', {str(m)!r}, '--work-dir', {str(w)!r}, '--stage-root', {str(root)!r}, '--run-id', 'sig1',"
            " '--no-cache', '--test-ocr-stub']))\n")
    p = subprocess.Popen([sys.executable, "-c", code], cwd=REPO, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)  # noqa: S603
    staged = root / "vs-label-stage-sig1" / "p0"
    deadline = time.monotonic() + 60
    while not staged.is_dir() and time.monotonic() < deadline and p.poll() is None:
        time.sleep(0.1)
    assert staged.is_dir() and any(staged.iterdir())
    p.send_signal(signal.SIGTERM)
    _, err = p.communicate(timeout=60)
    assert p.returncode == 128 + signal.SIGTERM and "staging removed" in err
    assert leftovers(root) == [] and not (w / "bundle.json").exists()


def test_stale_sweep_touches_only_marked_dirs_of_dead_runs(tmp_path):
    root = stage_root(tmp_path)
    dead = subprocess.run([sys.executable, "-c", "import os; print(os.getpid())"], capture_output=True, text=True, check=True)  # noqa: S603
    dead_pid = int(dead.stdout)

    def mk(name, marker):
        d = root / name
        d.mkdir()
        (d / "x.png").write_bytes(b"x")
        if marker is not None:
            (d / L.STAGE_MARKER).write_text(json.dumps(marker))
        return d
    own = {"owner": "value-scope-label-pipeline"}
    gone = mk("vs-label-stage-dead", {**own, "pid": dead_pid, "python_pid": dead_pid})
    alive = mk("vs-label-stage-alive", {**own, "pid": os.getpid(), "python_pid": dead_pid})
    unmarked = mk("vs-label-stage-unmarked", None)
    foreign = mk("vs-label-stage-foreign", {"owner": "someone-else", "pid": dead_pid})
    other = mk("not-ours-dead", {**own, "pid": dead_pid})
    r = L.sweep_stale(root)
    assert r == {"removed": 1, "errors": []}
    assert not gone.exists() and alive.exists() and unmarked.exists() and foreign.exists() and other.exists()


@needs_tess
def test_disk_cap_and_unreadable_sources_are_source_unavailable_without_a_hash(tmp_path):
    fixtures(tmp_path)
    caps(tmp_path)
    (tmp_path / "empty.png").write_bytes(b"")
    cap = (tmp_path / "caps.png").stat().st_size + 10  # P3 fits, P1 (lab-a) does not
    assert (tmp_path / "lab-a.png").stat().st_size > cap
    s, w = _run_l(tmp_path, [P1, P3, {"asin": "B0M31MISS1", "images": ["missing.png"]}, {"asin": "B0M31EMPT1", "images": ["empty.png"]}],
                  stub=True, staging_cap_bytes=cap)
    out = {p["asin"]: p for p in s["products"]}
    assert out["B0M31AAAA1"]["outcome"] == "source_unavailable" and out["B0M31AAAA1"]["reasons"] == ["staging_cap"]
    assert out["B0M31MISS1"]["reasons"] == ["source_missing:image_0"] and out["B0M31EMPT1"]["outcome"] == "source_unavailable"
    for a in ("B0M31AAAA1", "B0M31MISS1", "B0M31EMPT1"):
        assert out[a]["source_key"] is None and out[a]["ocr_ran"] is False
    assert out["B0M31CAPS1"]["outcome"] == "label_usable" and s["staging"]["peak_bytes"] <= cap
    b = json.loads((w / "bundle.json").read_text())
    assert [p["product_id"] for p in b["products"]] == ["asin:US:B0M31CAPS1"]
    assert leftovers(stage_root(tmp_path)) == []


@needs_tess
def test_structural_manifest_error_still_exits_2(tmp_path):
    Image.new("RGB", (8, 8)).save(tmp_path / "a.png")
    m = manifest(tmp_path, [{"asin": "bad", "images": ["a.png"]}], "m.json")
    assert L.main(["--manifest", str(m), "--work-dir", str(tmp_path), "--validate-only"]) == L.EXIT_MANIFEST
    assert L.main(["--manifest", str(manifest(tmp_path, [P1], "ok.json")), "--work-dir", str(tmp_path), "--validate-only", "--test-ocr-stub"]) == 0
    assert json.loads((tmp_path / "validated.json").read_text()) == {"asins": ["B0M31AAAA1"]}


@needs_tess
def test_cleanup_failure_is_listed_and_exits_5(tmp_path, monkeypatch):
    fixtures(tmp_path)
    root = stage_root(tmp_path)
    real = shutil.rmtree

    def flaky(path, *a, **k):
        if Path(path).name.startswith("vs-label-stage-"):
            raise PermissionError("denied")
        return real(path, *a, **k)
    monkeypatch.setattr(L.shutil, "rmtree", flaky)
    m = manifest(tmp_path, [P4], "m.json")
    w = tmp_path / "w"
    w.mkdir()
    rc = L.main(["--manifest", str(m), "--work-dir", str(w), "--stage-root", str(root), "--run-id", "cf1", "--no-cache", "--test-ocr-stub"])
    s = json.loads((w / "extract.json").read_text())
    assert rc == L.EXIT_CLEANUP and s["cleanup"]["errors"] == ["staging_dir_not_removed:PermissionError"]
    real(root / "vs-label-stage-cf1")


# ---------------------------------------------------------------- reuse / invalidation (in process)

@needs_tess
def test_same_key_is_reused_without_ocr_and_changes_reprocess(tmp_path, monkeypatch):
    fixtures(tmp_path)
    caps(tmp_path)
    cache = tmp_path / "cache"
    s1, _ = _run_l(tmp_path, [P1, P2, P3], stub=True, cache_dir=cache)
    assert [p["cache"] for p in s1["products"]] == ["miss", "hit", "miss"]  # same image + variant under two ASINs: local cache hit
    assert s1["products"][0]["source_key"] == s1["products"][1]["source_key"]
    stored = {p["product_id"]: p["source_key"] for p in s1["products"]}
    n_cache = len(list(cache.glob("*.json")))
    s2, w2 = _run_l(tmp_path, [P1, P2, P3], stub=True, cache_dir=cache, stored_keys=stored)
    assert [p["outcome"] for p in s2["products"]] == ["reused_stored"] * 3
    assert s2["ocr"] == {"products_extracted": 0, "engine_started": False, "reader_calls": 0, "paddle_reads": 0}
    assert s2["exported"] == 0 and json.loads((w2 / "bundle.json").read_text())["products"] == []
    assert len(list(cache.glob("*.json"))) == n_cache and [p["source_key"] for p in s2["products"]] == list(stored.values())
    caps(tmp_path, mg=150)  # changed image bytes: only that product is reprocessed
    s3, _ = _run_l(tmp_path, [P1, P2, P3], stub=True, cache_dir=cache, stored_keys=stored)
    assert [p["outcome"] for p in s3["products"]][:2] == ["reused_stored"] * 2 and s3["products"][2]["ocr_ran"] is True
    assert s3["products"][2]["source_key"] != stored["asin:US:B0M31CAPS1"]
    monkeypatch.setattr(L, "code_fingerprint", lambda: "f" * 64)  # a new extractor version invalidates every stored key
    s4, _ = _run_l(tmp_path, [P1], stub=True, cache_dir=None, stored_keys=stored)
    assert s4["products"][0]["outcome"] == "label_usable" and s4["products"][0]["ocr_ran"] is True


@needs_tess
def test_cache_entries_hold_no_image_bytes_paths_or_ocr_text(tmp_path):
    fixtures(tmp_path)
    caps(tmp_path)
    cache = tmp_path / "cache"
    _run_l(tmp_path, [P1, P3], stub=True, cache_dir=cache)
    for f in cache.glob("*.json"):
        t = f.read_text()
        assert str(tmp_path) not in t and ".png" not in t and "iVBORw0KGgo" not in t and "vs-label-stage" not in t
        assert not any(x in t for x in OCR_LINES) and not re.search(r"[A-Za-z0-9+/=]{200,}", t)


# ---------------------------------------------------------------- one command end to end (real local D1 + HTTP), cases A-H

DUMP = """import { createRequire } from "node:module";
process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = "false"; process.env.WRANGLER_SEND_METRICS = "false";
const require = createRequire(process.argv[2] + "/package.json");
const { getPlatformProxy } = require("wrangler");
const p = await getPlatformProxy({ configPath: process.argv[2] + "/worker/wrangler.jsonc", persist: { path: process.argv[3] + "/v3" }, remoteBindings: false, envFiles: [] });
const out = {};
const tables = (await p.env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\\\_%' ESCAPE '\\\\' AND name NOT LIKE 'sqlite%'").all()).results;
for (const t of tables) out[t.name] = (await p.env.DB.prepare(`SELECT * FROM "${t.name}"`).all()).results;
await p.dispose();
console.log(JSON.stringify(out));
"""


def _node(m: Path, persist: Path, out: Path, env: dict, *extra: str) -> tuple[int, dict]:
    r = subprocess.run(["node", str(SCRIPT), "--manifest", str(m), "--persist-to", str(persist), "--summary", str(out), *extra],  # noqa: S603
                       cwd=REPO, capture_output=True, text=True, timeout=900, env=env)
    return r.returncode, json.loads(out.read_text())


def _checks(s: dict, kind: str) -> list[dict]:
    return [c for c in s["api"]["checks"] if c["kind"] == kind]


def _no_leaks(text: str, *roots: Path) -> None:
    for r in roots:
        assert str(r) not in text
    assert ".png" not in text and "iVBORw0KGgo" not in text and "vs-label-stage" not in text
    assert not any(x in text for x in OCR_LINES) and not re.search(r"[A-Za-z0-9+/=]{200,}", text)


@needs_stack
def test_one_command_ephemeral_staging_and_d1_reuse_end_to_end(tmp_path):
    src = tmp_path / "src"
    src.mkdir()
    fixtures(src)
    caps(src)
    ostmp = tmp_path / "ostmp"  # the run's OS temp dir: staging, paddle session and work dirs must all be gone afterwards
    ostmp.mkdir()
    persist = ostmp / "d1"
    env = dict(os.environ, TMPDIR=str(ostmp))
    cache = str(tmp_path / "cache")
    m = manifest(src, [P1, P2, P3, P4])
    src_before = snapshot(src)
    stub = ("--test-ocr-stub", "--demo-controls", "--cache-dir", cache)

    # A: process + import + cleanup; E shared image under two ASINs; F capsule label ranks; G exclusions; H price / net mass blocked
    code, a = _node(m, persist, tmp_path / "a.json", env, *stub)
    assert code == 0 and a["ok"] and a["aborted"] is None, (a["aborted"], a["api"])
    out = {p["asin"]: p for p in a["products"]}
    assert [out[x]["outcome"] for x in ("B0M31AAAA1", "B0M31AAAA2", "B0M31CAPS1", "B0M31NOLB1")] == ["label_usable"] * 3 + ["no_label"]
    assert all(p["cleanup"] == "removed" and p["source_key"] for p in a["products"]) and a["cleanup"] == {"errors": [], "staging_dir_removed": True}
    assert out["B0M31AAAA2"]["cache"] == "hit" and a["ingest"]["written"] == 4 and a["d1"]["changed"] is True
    ratios = _checks(a, "nutrient_ratio")
    assert len(ratios) >= 2 and all(c["ok"] for c in ratios)
    for c in ratios:
        assert {"B0M31AAAA1", "B0M31AAAA2", "B0M31CAPS1"} <= set(c["ranked_asins"])  # E + F (capsule, count serving)
    assert _checks(a, "ineligible_excluded")[0]["ok"] and _checks(a, "ineligible_excluded")[0]["checked"] == 2  # G
    assert _checks(a, "price_blocked")[0]["ok"] and _checks(a, "net_mass_blocked")[0]["ok"]  # H
    assert leftovers(ostmp) == [] and snapshot(src) == {**src_before, "manifest.json": snapshot(src)["manifest.json"]}
    _no_leaks((tmp_path / "a.json").read_text(), tmp_path)

    # B: repeat -> reused_stored, OCR never ran, D1 byte-unchanged
    code, b = _node(m, persist, tmp_path / "b.json", env, *stub)
    assert code == 0 and [p["outcome"] for p in b["products"]] == ["reused_stored"] * 4
    assert b["ocr"]["products_extracted"] == 0 and b["ocr"]["reader_calls"] == 0 and not b["ocr"]["engine_started"]
    assert b["d1"]["changed"] is False and b["d1"]["fingerprint_before"] == a["d1"]["fingerprint_after"] and b["ingest"]["written"] == 0
    assert all(c["ok"] for c in b["api"]["checks"])

    # C: changed image bytes -> only that product is reprocessed and replaced
    caps(src, mg=150)
    code, c = _node(m, persist, tmp_path / "c.json", env, *stub)
    oc = {p["asin"]: p for p in c["products"]}
    assert code == 0 and oc["B0M31CAPS1"]["ocr_ran"] and oc["B0M31CAPS1"]["source_key"] != out["B0M31CAPS1"]["source_key"]
    assert [oc[x]["outcome"] for x in ("B0M31AAAA1", "B0M31AAAA2", "B0M31NOLB1")] == ["reused_stored"] * 3
    assert c["ingest"]["written"] == 1 and c["d1"]["changed"] is True

    # D: infra failure (real mode, PaddleOCR worker crashes on the first read): exit 3, D1 unchanged, nothing cached, temp cleaned
    n_cache = len(list(Path(cache).glob("*.json")))
    code, d = _node(m, persist, tmp_path / "d.json", {**env, **fake_paddle(tmp_path, "crash_mid")}, "--demo-controls", "--cache-dir", cache)
    assert code == 3 and d["aborted"]["stage"] == "environment" and d["ingest"] is None and d["d1"]["changed"] is None
    assert len(list(Path(cache).glob("*.json"))) == n_cache and leftovers(ostmp) == [] and d["cleanup"]["staging_dir_removed"] is True
    code, d2 = _node(m, persist, tmp_path / "d2.json", env, *stub)
    assert code == 0 and d2["d1"]["fingerprint_before"] == c["d1"]["fingerprint_after"] and d2["d1"]["changed"] is False
    assert [p["outcome"] for p in d2["products"]] == ["reused_stored"] * 4 and all(x["ok"] for x in d2["api"]["checks"])

    # source unavailable: stored evidence retained (still ranks), never a hash
    mu = manifest(src, [dict(P1, images=["gone.png"]), P2, P3, P4], "mu.json")
    code, u = _node(mu, persist, tmp_path / "u.json", env, *stub)
    ou = {p["asin"]: p for p in u["products"]}
    assert ou["B0M31AAAA1"]["outcome"] == "source_unavailable" and ou["B0M31AAAA1"]["source_key"] is None
    assert ou["B0M31AAAA1"]["stored_evidence"] == "retained_not_reconfirmed" and ou["B0M31AAAA1"]["stored_state"] == "label_usable"
    assert u["d1"]["changed"] is False and code == 0
    assert all("B0M31AAAA1" in c_["ranked_asins"] for c_ in _checks(u, "nutrient_ratio"))

    # D1 holds no image bytes / base64 / OCR line text / paths
    dump = tmp_path / "dump.mjs"
    dump.write_text(DUMP)
    r = subprocess.run(["node", str(dump), str(REPO), str(persist)], capture_output=True, text=True, timeout=120, env=env, check=True)  # noqa: S603
    tables = json.loads(r.stdout.strip().splitlines()[-1])
    assert tables["label_evidence"] and all(re.fullmatch(r"[0-9a-f]{64}", x["source_key"]) for x in tables["label_evidence"])
    _no_leaks(json.dumps(tables), tmp_path, src)
    for f in ("b.json", "c.json", "d.json", "u.json"):
        _no_leaks((tmp_path / f).read_text(), tmp_path)
    assert leftovers(ostmp) == [] and snapshot(src)["lab-a.png"] == src_before["lab-a.png"]


# ---------------------------------------------------------------- M31 correction cycle: importer fingerprint + limited extractions

@pytest.mark.parametrize("res,why", [
    ({"state": "extraction_unavailable", "reasons": ["paddle_pixel_cap"], "attempts": []}, "extraction_unavailable:paddle_pixel_cap"),
    ({"state": "label_unusable", "attempts": [{"state": "label_unusable", "reads_completed": 1, "reads_stopped": "pixel_cap"}]},
     "attempt_incomplete:pixel_cap"),
    ({"state": "label_unusable", "attempts": [{"state": "label_unusable", "reads_completed": 2, "reads_stopped": None}]}, None),
    ({"state": "no_label", "attempts": [], "images": [{"status": "error", "error": {"code": "corrupt_image"}}]}, "image_error:corrupt_image"),
    ({"state": "no_label", "attempts": [], "images": [{"status": "ok"}]}, None),
    ({"state": "label_usable", "images": [{"status": "error", "error": {"code": "corrupt_image"}}, {"status": "ok"}],
      "attempts": [{"state": "extraction_unavailable", "reads_completed": 0, "reads_stopped": "pixel_cap"},
                   {"state": "label_usable", "reads_completed": 2, "reads_stopped": None}]}, None),  # chosen attempt complete
    ({"state": "label_usable", "attempts": [{"state": "label_usable", "reads_completed": 1, "reads_stopped": "time_cap"}]},
     "chosen_attempt_incomplete"),
])
def test_limited_rule(res, why):
    assert L.limited(res, 2) == why


def test_source_key_folds_in_the_importer_but_the_local_cache_key_does_not():
    k = L.cache_key(code="c", engine={}, options={}, variant={}, image_sha256=["a" * 64])
    assert L.source_key_of(k, "1" * 64) == L.source_key_of(k, "1" * 64) != L.source_key_of(k, "2" * 64) != k
    assert re.fullmatch(r"[0-9a-f]{64}", L.source_key_of(k, None))


@needs_tess
def test_pixel_capped_extraction_is_limited_not_exported_not_cached(tmp_path):
    fixtures(tmp_path)
    cache = tmp_path / "cache"
    before = L.M.MAX_VARIANT_PIXELS
    s, w = _run_l(tmp_path, [P1, P4], stub=True, cache_dir=cache, test_max_variant_pixels=1)
    out = {p["asin"]: p for p in s["products"]}
    assert out["B0M31AAAA1"]["outcome"] == "extraction_limited" and out["B0M31AAAA1"]["source_key"] is None
    assert out["B0M31AAAA1"]["reasons"][0].startswith("extraction_unavailable:paddle_pixel_cap")
    assert out["B0M31NOLB1"]["outcome"] == "no_label"  # genuine: still exported
    assert [p["product_id"] for p in json.loads((w / "bundle.json").read_text())["products"]] == ["asin:US:B0M31NOLB1"]
    assert not list(cache.glob("*.json")) or all("B0M31AAAA1" not in f.read_text() for f in cache.glob("*.json"))
    assert L.M.MAX_VARIANT_PIXELS == before and leftovers(stage_root(tmp_path)) == []


@needs_tess
def test_importer_change_reimports_from_the_local_cache_without_ocr(tmp_path):
    fixtures(tmp_path)
    cache = tmp_path / "cache"
    s1, _ = _run_l(tmp_path, [P1], stub=True, cache_dir=cache, importer_fingerprint="1" * 64)
    stored = {p["product_id"]: p["source_key"] for p in s1["products"]}
    s2, _ = _run_l(tmp_path, [P1], stub=True, cache_dir=cache, importer_fingerprint="1" * 64, stored_keys=stored)
    assert s2["products"][0]["outcome"] == "reused_stored"
    s3, w3 = _run_l(tmp_path, [P1], stub=True, cache_dir=cache, importer_fingerprint="2" * 64, stored_keys=stored)
    p = s3["products"][0]
    assert p["outcome"] == "label_usable" and p["cache"] == "hit" and p["ocr_ran"] is False and s3["ocr"]["reader_calls"] == 0
    assert p["source_key"] != stored["asin:US:B0M31AAAA1"] and s3["exported"] == 1


EXEC = """import { createRequire } from "node:module";
process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = "false"; process.env.WRANGLER_SEND_METRICS = "false";
const require = createRequire(process.argv[2] + "/package.json");
const { getPlatformProxy } = require("wrangler");
const p = await getPlatformProxy({ configPath: process.argv[2] + "/worker/wrangler.jsonc", persist: { path: process.argv[3] + "/v3" }, remoteBindings: false, envFiles: [] });
const out = [];
for (const q of process.argv.slice(4)) out.push((await p.env.DB.prepare(q).all()).results);
await p.dispose();
console.log(JSON.stringify(out));
"""


def _sql(tmp_path: Path, persist: Path, env: dict, *queries: str) -> list:
    f = tmp_path / "exec.mjs"
    f.write_text(EXEC)
    r = subprocess.run(["node", str(f), str(REPO), str(persist), *queries], capture_output=True, text=True, timeout=120, env=env, check=True)  # noqa: S603
    return json.loads(r.stdout.strip().splitlines()[-1])


@needs_stack
def test_importer_change_and_limited_extractions_end_to_end(tmp_path):
    src = tmp_path / "src"
    src.mkdir()
    fixtures(src)
    caps(src)
    ostmp = tmp_path / "ostmp"
    ostmp.mkdir()
    persist = ostmp / "d1"
    env = dict(os.environ, TMPDIR=str(ostmp))
    cache = str(tmp_path / "cache")
    m = manifest(src, [P1, P2, P3, P4])
    stub = ("--test-ocr-stub", "--demo-controls", "--cache-dir", cache)
    ev = "SELECT * FROM label_evidence WHERE product_id IN ('asin:US:B0M31AAAA1', 'asin:US:B0M31CAPS1') ORDER BY product_id"
    rows1 = "SELECT nutrient_key, state, amount FROM nutrition_nutrients WHERE nutrition_id = 'label_extraction:asin:US:B0M31AAAA1' ORDER BY nutrient_key"

    code, a = _node(m, persist, tmp_path / "a.json", env, *stub)
    assert code == 0 and a["importer"]["source"] == "worker/src", a["aborted"]
    fp = a["importer"]["fingerprint"]

    # unchanged importer (a byte-identical temp copy of worker/src): same fingerprint, everything reused, OCR never started
    copy = ostmp / "ingest-src"
    shutil.copytree(REPO / "worker" / "src", copy)
    code, b = _node(m, persist, tmp_path / "b.json", env, *stub, "--ingest-src", str(copy))
    assert code == 0 and b["importer"]["fingerprint"] == fp and b["importer"]["source"] == "test_copy"
    assert [p["outcome"] for p in b["products"]] == ["reused_stored"] * 4 and b["d1"]["changed"] is False
    assert b["ocr"] == {"products_extracted": 0, "engine_started": False, "reader_calls": 0, "paddle_reads": 0}

    # importer behaviour change (registry alias): every product is re-imported (from the local result cache, no OCR) and the
    # stored rows change: the formerly unmapped "Glorbium Extract" row is now a present choline row
    meas = copy / "domain" / "measures.ts"
    t = meas.read_text()
    assert 'choline: n("choline", "mg", ["Choline", "Choline, total"]),' in t
    meas.write_text(t.replace('["Choline", "Choline, total"]', '["Choline", "Choline, total", "Glorbium Extract"]'))
    code, c = _node(m, persist, tmp_path / "c.json", env, *stub, "--ingest-src", str(copy))
    oc = {p["asin"]: p for p in c["products"]}
    assert code == 0 and c["importer"]["fingerprint"] != fp and c["d1"]["changed"] is True and c["ingest"]["written"] == 4
    assert all(p["outcome"] != "reused_stored" and p["ocr_ran"] is False for p in c["products"]) and c["ocr"]["reader_calls"] == 0
    assert oc["B0M31AAAA1"]["stored_nutrients"]["unmapped"] == 0 and oc["B0M31AAAA1"]["stored_nutrients"]["present"] == 5
    assert {"nutrient_key": "choline", "state": "present", "amount": 50} in _sql(tmp_path, persist, env, rows1)[0]

    # back to the real importer: re-imported again, stored rows follow the real registry (choline row gone, unmapped again)
    code, d = _node(m, persist, tmp_path / "d.json", env, *stub)
    assert code == 0 and d["importer"]["fingerprint"] == fp and d["ingest"]["written"] == 4
    assert {p["asin"]: p for p in d["products"]}["B0M31AAAA1"]["stored_nutrients"]["unmapped"] == 1

    # limited: P1/P2 images change and every PaddleOCR read is pixel-capped -> extraction_limited: not imported, stored evidence
    # untouched (still ranks), nothing cached; the genuine no-label product is still exported
    before = _sql(tmp_path, persist, env, ev, rows1)
    n_cache = len(list(Path(cache).glob("*.json")))
    draw(src / "lab-a.png", HEAD + ["Vitamin C 95 mg 100%", "Magnesium 110 mg 26%", "Zinc 11 mg 100%", "Sodium 55 mg 2%", "Glorbium Extract 50 mg"])
    code, e = _node(m, persist, tmp_path / "e.json", env, *stub, "--test-max-variant-pixels", "1")
    oe = {p["asin"]: p for p in e["products"]}
    for x in ("B0M31AAAA1", "B0M31AAAA2", "B0M31CAPS1"):
        assert oe[x]["outcome"] == "extraction_limited" and oe[x]["source_key"] is None
        assert oe[x]["stored_evidence"] == "retained_not_reconfirmed" and oe[x]["stored_state"] == "label_usable"
    assert oe["B0M31NOLB1"]["outcome"] == "no_label" and e["ingest"]["products"] == 1
    # only the genuine no-label result (new engine identity) is cached; the three limited ones never are
    assert _sql(tmp_path, persist, env, ev, rows1) == before and len(list(Path(cache).glob("*.json"))) == n_cache + 1
    assert code == 0 and all({"B0M31AAAA1", "B0M31CAPS1"} <= set(c_["ranked_asins"]) for c_ in _checks(e, "nutrient_ratio"))

    # retry with processing succeeding: extracted, imported, eligible, ranks via HTTP
    code, f = _node(m, persist, tmp_path / "f.json", env, *stub)
    of = {p["asin"]: p for p in f["products"]}
    assert code == 0 and of["B0M31AAAA1"]["outcome"] == "label_usable" and of["B0M31AAAA1"]["ocr_ran"] is True
    assert of["B0M31CAPS1"]["outcome"] in ("label_usable", "reused_stored")
    assert all("B0M31AAAA1" in c_["ranked_asins"] for c_ in _checks(f, "nutrient_ratio"))
    assert {"nutrient_key": "magnesium", "state": "present", "amount": 110} in _sql(tmp_path, persist, env, rows1)[0]

    # a stored extraction_unavailable row (legacy) is never reused; the genuine no_label result is imported and then reused
    _sql(tmp_path, persist, env, "UPDATE label_evidence SET state = 'extraction_unavailable' WHERE product_id = 'asin:US:B0M31NOLB1'")
    code, g = _node(m, persist, tmp_path / "g.json", env, *stub)
    og = {p["asin"]: p for p in g["products"]}
    assert code == 0 and og["B0M31NOLB1"]["outcome"] == "no_label" and og["B0M31NOLB1"]["stored_state"] == "no_label" and g["ingest"]["products"] == 1
    code, h = _node(m, persist, tmp_path / "h.json", env, *stub)
    assert code == 0 and [p["outcome"] for p in h["products"]] == ["reused_stored"] * 4 and h["d1"]["changed"] is False
    assert leftovers(ostmp) == []
