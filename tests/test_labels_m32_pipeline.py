"""M32 pipeline integration: manifest v2 URL images -> acquisition (fake transport / replay; NO real network) -> M31 staging ->
real extraction (Tesseract stand-in for PaddleOCR) -> exporter -> importer -> local D1 -> HTTP. SYNTHETIC images only."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

from test_labels_m30 import HEAD, REPO, SCRIPT, draw, fixtures, manifest, needs_stack, needs_tess
from test_labels_m31_pipeline import DUMP, _checks, _node, _no_leaks, _sql, caps, leftovers, snapshot, stage_root
from test_labels_m32_acquire import HOST, PUBLIC, Net, _record, no_network, resp  # noqa: F401 - autouse network guard
from value_scope.labels import acquire as A
from value_scope.labels import label_pipeline as L

U_GRAM = "https://img.example.com/images/I/gram-a.png?sig=QSECRET1"
U_CAPS = "https://img.example.com/images/I/caps-r.jpg?sig=QSECRET2"
U_CAPS_FINAL = "https://img.example.com/images/I/caps.png?sig=QSECRET3"
U_FRONT = "https://img.example.com/images/I/front.png?sig=QSECRET4"
SECRETS = ("QSECRET", "/images/I", "gram-a", "caps-r", "sig=")


def v2(d: Path, products: list[dict], name: str = "m2.json") -> Path:
    p = d / name
    p.write_text(json.dumps({"schema": L.MANIFEST_SCHEMA_V2, "marketplace": "US", "products": products}), encoding="utf-8")
    return p


def net_for(src: Path) -> Net:
    n = Net()
    n.dns[HOST] = [[PUBLIC]]
    for url, f in ((U_GRAM, "lab-a.png"), (U_CAPS_FINAL, "caps.png"), (U_FRONT, "front.png")):
        n.routes[(HOST, A.parse_url(url)[1])] = resp(200, (src / f).read_bytes(), {"Content-Type": "image/png"})
    n.routes[(HOST, A.parse_url(U_CAPS)[1])] = resp(302, headers={"Location": A.parse_url(U_CAPS_FINAL)[1]})
    return n


def fetcher(n: Net) -> A.Fetcher:
    return A.Fetcher([HOST], resolver=n.resolver, connector=n.connector)


G1 = {"asin": "B0M32GRAM1", "title": "Gram (URL)", "source": {"provider": "amazon_api", "acquired_at": "2026-10-01T12:00:00Z"},
      "images": [{"url": U_GRAM}]}
G2 = {"asin": "B0M32GRAM2", "title": "Gram, other ASIN (same URL)", "images": [{"url": U_GRAM}]}
C1 = {"asin": "B0M32CAPS1", "title": "Capsules (URL, redirected)", "marketplace": "US", "images": [{"url": U_CAPS}]}
N1 = {"asin": "B0M32NOLB1", "title": "No label (URL)", "images": [{"url": U_FRONT}]}
P1 = {"asin": "B0M32PATH1", "title": "Gram (local path)", "images": [{"path": "lab-a.png"}]}


def _run(tmp_path, man: Path, **kw):
    w = tmp_path / f"w{len(list(tmp_path.glob('w*')))}"
    w.mkdir()
    kw.setdefault("stage_root", stage_root(tmp_path))
    kw.setdefault("cache_dir", None)
    return L.run(man, w, **kw), w


def _out(s: dict) -> dict:
    return {p["asin"]: p for p in s["products"]}


# ---------------------------------------------------------------- manifest v2

def _bad(tmp_path, products) -> str:
    with pytest.raises(L.PipelineError) as e:
        L.validate_manifest(v2(tmp_path, products))
    assert e.value.code == L.EXIT_MANIFEST and str(tmp_path) not in str(e.value)
    for s in SECRETS + ("example", "169.254"):
        assert s not in str(e.value)  # never echoes the URL
    return str(e.value)


def test_v2_manifest_accepts_url_and_path_refs_and_shared_urls(tmp_path):
    fixtures(tmp_path)
    items = L.validate_manifest(v2(tmp_path, [G1, G2, C1, P1, {"asin": "B0M32MIXD1", "images": [{"path": "front.png"}, {"url": U_FRONT}]}]))
    assert [i["urls"] for i in items[:3]] == [[U_GRAM], [U_GRAM], [U_CAPS]] and items[3]["paths"] == [(tmp_path / "lab-a.png").resolve()]
    assert items[4]["sources"] == [("path", (tmp_path / "front.png").resolve()), ("url", U_FRONT)]
    # v1 still accepted and unchanged
    assert L.validate_manifest(manifest(tmp_path, [{"asin": "B0M32V1AAA", "images": ["lab-a.png"]}]))[0]["urls"] == []


@pytest.mark.parametrize("img,needle", [
    ({"url": "http://img.example.com/a.png"}, "https"), ({"url": "https://u:p@img.example.com/a"}, "userinfo"),
    ({"url": "https://127.0.0.1/a"}, "IP literal"), ({"url": "https://[::1]/a"}, "IP literal"), ({"url": "https://2130706433/a"}, "host"),
    ({"url": "https://0x7f.0.0.1/a"}, "host"), ({"url": "https://img.example.com:8443/a"}, "port"),
    ({"url": "https://img.example.com/a#x"}, "fragment"), ({"url": "https://img.example.com./a"}, "trailing dot"),
    ({"url": "https://exämple.com/a"}, "ASCII"), ({"url": "https://169.254.169.254/latest/meta-data"}, "IP literal"),
    ({"url": "https://img.example.com/" + "a" * 2100}, "characters"), ({"url": 5}, "string"),
    ({"url": U_GRAM, "path": "a.png"}, "exactly one"), ({"href": U_GRAM}, "exactly one"), ("lab-a.png", "exactly one"),
    ({"path": "/etc/passwd"}, "relative"), ({"path": "../x.png"}, "inside"),
])
def test_v2_manifest_rejects_unsafe_or_malformed_refs(tmp_path, img, needle):
    assert needle in _bad(tmp_path, [{"asin": "B0M32BADD1", "images": [img]}])


def test_v2_manifest_rejects_bad_shape(tmp_path):
    assert "twice" in _bad(tmp_path, [{"asin": "B0M32BADD1", "images": [{"url": U_GRAM}, {"url": U_GRAM}]}])
    assert "marketplace" in _bad(tmp_path, [{"asin": "B0M32BADD1", "marketplace": "DE", "images": [{"url": U_GRAM}]}])
    assert "source" in _bad(tmp_path, [{"asin": "B0M32BADD1", "source": {"provider": "x" * 41}, "images": [{"url": U_GRAM}]}])
    assert "source" in _bad(tmp_path, [{"asin": "B0M32BADD1", "source": {"provider": "a", "token": "t"}, "images": [{"url": U_GRAM}]}])
    assert "acquired_at" in _bad(tmp_path, [{"asin": "B0M32BADD1", "source": {"provider": "a", "acquired_at": "yesterday"}, "images": [{"url": U_GRAM}]}])
    assert "1..12" in _bad(tmp_path, [{"asin": "B0M32BADD1", "images": [{"url": f"{U_GRAM}&n={k}"} for k in range(13)]}])
    assert "only" in _bad(tmp_path, [{"asin": "B0M32BADD1", "images": [{"url": U_GRAM}], "image_urls": []}])
    # v1 does not accept v2 refs or fields
    with pytest.raises(L.PipelineError):
        L.validate_manifest(manifest(tmp_path, [{"asin": "B0M32BADD1", "images": [{"url": U_GRAM}]}]))
    with pytest.raises(L.PipelineError):
        L.validate_manifest(manifest(tmp_path, [{"asin": "B0M32BADD1", "source": {"provider": "a"}, "images": ["a.png"]}]))


# ---------------------------------------------------------------- CLI flags (exit 2 before anything runs)

@pytest.mark.parametrize("extra", [["--allow-host", HOST], ["--fetch"], ["--fetch", "--allow-host", "IMG.example.com"],
                                   ["--fetch", "--allow-host", "https://img.example.com"], ["--fetch", "--allow-host", "10.0.0.1"],
                                   ["--fetch-replay", "x"], ["--fetch", "--allow-host", HOST, "--fetch-replay", str(REPO / "docs")],
                                   ["--fetch", "--allow-host", HOST, "--fetch-replay", "/nonexistent-dir-m32"]])
def test_fetch_flags_are_validated(tmp_path, extra, capsys):
    fixtures(tmp_path)
    m = v2(tmp_path, [G1])
    assert L.main(["--manifest", str(m), "--work-dir", str(tmp_path), "--no-cache", *extra]) == L.EXIT_MANIFEST
    assert "QSECRET" not in capsys.readouterr().err


def test_fetch_config(tmp_path):
    assert L.fetch_config(False, [], None) is None
    f = L.fetch_config(True, [HOST, HOST], None)
    assert f.allow == {HOST} and f.replay is False and f.resolver is A.system_resolver
    d = tmp_path / "replay"
    d.mkdir()
    import tempfile
    if Path(tempfile.gettempdir()).resolve() in d.resolve().parents:
        assert L.fetch_config(True, [HOST], str(d)).replay is True


# ---------------------------------------------------------------- in-process runs (fake transport)

@needs_tess
def test_fetch_is_off_by_default(tmp_path):
    fixtures(tmp_path)
    s, w = _run(tmp_path, v2(tmp_path, [G1, P1]), stub=True)
    o = _out(s)
    assert o["B0M32GRAM1"]["outcome"] == "fetch_disabled" and o["B0M32GRAM1"]["ocr_ran"] is False and o["B0M32GRAM1"]["source_key"] is None
    assert o["B0M32PATH1"]["outcome"] == "label_usable"
    assert s["acquisition"]["enabled"] is False and s["acquisition"]["requests"] == 0 and s["acquisition"]["fetch_disabled"] == 1
    assert [p["product_id"] for p in json.loads((w / "bundle.json").read_text())["products"]] == ["asin:US:B0M32PATH1"]


@needs_tess
def test_url_images_flow_through_staging_with_reuse_and_invalidation(tmp_path):
    src = tmp_path / "src"
    src.mkdir()
    fixtures(src)
    caps(src)
    before = snapshot(src)
    n = net_for(src)
    m = v2(src, [G1, G2, C1, N1, P1])
    s1, w1 = _run(tmp_path, m, stub=True, fetcher=fetcher(n), cache_dir=tmp_path / "cache", importer_fingerprint="1" * 64)
    o = _out(s1)
    assert [o[a]["outcome"] for a in ("B0M32GRAM1", "B0M32GRAM2", "B0M32CAPS1", "B0M32NOLB1", "B0M32PATH1")] == \
        ["label_usable"] * 3 + ["no_label", "label_usable"]
    assert o["B0M32GRAM2"]["cache"] == "hit" and o["B0M32PATH1"]["cache"] == "hit"  # same bytes: shared across ASINs and ref kinds
    assert o["B0M32GRAM1"]["acquisition"]["images"] == 1 and o["B0M32GRAM1"]["acquisition"]["bytes_downloaded"] == (src / "lab-a.png").stat().st_size
    assert o["B0M32PATH1"]["acquisition"]["images"] == 0
    assert s1["acquisition"] | {"fetch_ms": 0} == {"enabled": True, "replay": False, "allow_hosts": [HOST], "products_with_urls": 4,
                                                   "requests": 5, "images": 4, "bytes_downloaded": s1["acquisition"]["bytes_downloaded"],
                                                   "fetch_ms": 0, "failures": 0, "fetch_failed": 0, "fetch_disabled": 0}
    assert leftovers(stage_root(tmp_path)) == [] and s1["cleanup"] == {"errors": [], "staging_dir_removed": True}
    assert snapshot(src) == {**before, "m2.json": snapshot(src)["m2.json"]}
    for f in ("bundle.json", "extract.json"):
        text = (w1 / f).read_text()
        assert not any(x in text for x in SECRETS) and "https://" not in text
    stored = {p["product_id"]: p["source_key"] for p in s1["products"]}

    # repeat: bytes fetched + hashed again, OCR skipped on the key match
    s2, _ = _run(tmp_path, m, stub=True, fetcher=fetcher(n), cache_dir=tmp_path / "cache", importer_fingerprint="1" * 64, stored_keys=stored)
    assert [p["outcome"] for p in s2["products"]] == ["reused_stored"] * 5 and s2["ocr"]["reader_calls"] == 0
    assert s2["acquisition"]["images"] == 4 and s2["acquisition"]["requests"] == 5 and len(n.requests) == 10

    # changed bytes behind the SAME URL -> that product (and only it) is reprocessed
    caps(src, mg=150)
    n.routes[(HOST, A.parse_url(U_CAPS_FINAL)[1])] = resp(200, (src / "caps.png").read_bytes())
    s3, _ = _run(tmp_path, m, stub=True, fetcher=fetcher(n), cache_dir=tmp_path / "cache", importer_fingerprint="1" * 64, stored_keys=stored)
    o3 = _out(s3)
    assert o3["B0M32CAPS1"]["outcome"] == "label_usable" and o3["B0M32CAPS1"]["ocr_ran"] and o3["B0M32CAPS1"]["source_key"] != stored["asin:US:B0M32CAPS1"]
    assert [o3[a]["outcome"] for a in ("B0M32GRAM1", "B0M32GRAM2", "B0M32NOLB1", "B0M32PATH1")] == ["reused_stored"] * 4

    # importer change -> re-exported from the local result cache (no OCR) although the bytes are unchanged
    s4, _ = _run(tmp_path, m, stub=True, fetcher=fetcher(n), cache_dir=tmp_path / "cache", importer_fingerprint="2" * 64, stored_keys=stored)
    assert all(p["outcome"] not in ("reused_stored",) and p["cache"] == "hit" for p in s4["products"]) and s4["ocr"]["reader_calls"] == 0
    assert s4["exported"] == 5


@needs_tess
def test_fetch_failure_is_a_per_product_outcome(tmp_path):
    src = tmp_path / "src"
    src.mkdir()
    fixtures(src)
    caps(src)
    n = net_for(src)
    n.routes[(HOST, A.parse_url(U_FRONT)[1])] = resp(404)
    bad2 = {"asin": "B0M32TWOI1", "images": [{"url": U_GRAM}, {"url": "https://img.example.com/x.png?sig=QSECRET9"}]}  # 2nd unroutable
    n.routes[(HOST, "/x.png?sig=QSECRET9")] = resp(200, b"<html>login</html>")
    s, w = _run(tmp_path, v2(src, [G1, N1, bad2]), stub=True, fetcher=fetcher(n))
    o = _out(s)
    assert o["B0M32GRAM1"]["outcome"] == "label_usable"
    assert o["B0M32NOLB1"]["outcome"] == "fetch_failed" and o["B0M32NOLB1"]["reasons"] == ["http_status"] and not o["B0M32NOLB1"]["ocr_ran"]
    assert o["B0M32NOLB1"]["acquisition"]["failures"] == [{"ref": A.url_ref(U_FRONT), "reason": "http_status"}]
    assert o["B0M32TWOI1"]["outcome"] == "fetch_failed" and o["B0M32TWOI1"]["reasons"] == ["bad_content"]
    assert o["B0M32TWOI1"]["acquisition"]["images"] == 1 and o["B0M32TWOI1"]["source_key"] is None
    assert [p["product_id"] for p in json.loads((w / "bundle.json").read_text())["products"]] == ["asin:US:B0M32GRAM1"]
    assert s["acquisition"]["fetch_failed"] == 2 and s["acquisition"]["failures"] == 2
    assert leftovers(stage_root(tmp_path)) == [] and s["cleanup"]["errors"] == []
    text = (w / "extract.json").read_text()
    assert not any(x in text for x in SECRETS)
    # the staging disk cap applies to downloads as well
    s2, _ = _run(tmp_path, v2(src, [G1]), stub=True, fetcher=fetcher(n), staging_cap_bytes=1000)
    assert s2["products"][0]["outcome"] == "fetch_failed" and s2["products"][0]["reasons"] == ["staging_cap"]


@needs_tess
def test_limited_retry_is_bounded_then_suppressed_until_key_change_or_retry_flag(tmp_path):
    src = tmp_path / "src"
    src.mkdir()
    fixtures(src)
    caps(src)
    n = net_for(src)
    m = v2(src, [G1, N1])
    ledger = tmp_path / "ledger"
    kw = {"stub": True, "fetcher": None, "ledger_dir": ledger, "test_max_variant_pixels": 1}

    def go(**extra):
        return _run(tmp_path, m, **{**kw, "fetcher": fetcher(n), **extra})[0]
    for k in (1, 2, 3):
        o = _out(go())
        assert o["B0M32GRAM1"]["outcome"] == "extraction_limited" and o["B0M32GRAM1"]["limited_attempts"] == k and o["B0M32GRAM1"]["ocr_ran"]
        assert o["B0M32NOLB1"]["outcome"] == "no_label"  # genuine negative evidence: exported every time, never suppressed
    reqs = len(n.requests)
    s4 = go()
    o4 = _out(s4)
    assert o4["B0M32GRAM1"]["outcome"] == "limited_suppressed" and o4["B0M32GRAM1"]["ocr_ran"] is False and o4["B0M32GRAM1"]["source_key"] is None
    assert o4["B0M32GRAM1"]["reasons"][0].startswith("extraction_unavailable") and s4["limited_retry"]["suppressed"] == 1
    assert len(n.requests) == reqs + 2  # still fetched + hashed (a key change must be noticed)
    assert s4["exported"] == 1  # only the no-label product; never imported, never eligible
    doc = json.loads((ledger / L.LEDGER_FILE).read_text())
    assert set(doc["entries"]) == {"asin:US:B0M32GRAM1"} and doc["entries"]["asin:US:B0M32GRAM1"]["attempts"] == 3
    assert not any(x in json.dumps(doc) for x in SECRETS + (str(tmp_path),))
    # --retry-limited: one more real attempt
    o5 = _out(go(retry_limited=True))
    assert o5["B0M32GRAM1"]["outcome"] == "extraction_limited" and o5["B0M32GRAM1"]["limited_attempts"] == 4
    assert _out(go())["B0M32GRAM1"]["outcome"] == "limited_suppressed"
    # new bytes behind the URL -> new key -> attempted again from 1
    draw(src / "lab-a.png", HEAD + ["Vitamin C 95 mg 100%", "Magnesium 110 mg 26%", "Zinc 11 mg 100%", "Sodium 55 mg 2%"])
    n.routes[(HOST, A.parse_url(U_GRAM)[1])] = resp(200, (src / "lab-a.png").read_bytes())
    o6 = _out(go())
    assert o6["B0M32GRAM1"]["outcome"] == "extraction_limited" and o6["B0M32GRAM1"]["limited_attempts"] == 1
    # complete extraction -> exported, ledger entry dropped
    o7 = _out(go(test_max_variant_pixels=None))
    assert o7["B0M32GRAM1"]["outcome"] == "label_usable"
    assert json.loads((ledger / L.LEDGER_FILE).read_text())["entries"] == {}


# ---------------------------------------------------------------- one command end to end (replay transport, real local D1 + HTTP)

def _replay(d: Path, src: Path, *, gram_status: int = 200) -> None:
    d.mkdir(exist_ok=True)
    _record(d, U_GRAM, (src / "lab-a.png").read_bytes(), status=gram_status, headers={"Content-Type": "image/png"})
    _record(d, U_CAPS, None, status=302, redirect=A.parse_url(U_CAPS_FINAL)[1])
    _record(d, U_CAPS_FINAL, (src / "caps.png").read_bytes(), status=200)
    _record(d, U_FRONT, (src / "front.png").read_bytes(), status=200, headers={"Content-Type": "text/html"})


def _leak_free(text: str) -> None:
    assert not any(x in text for x in SECRETS) and "https://img" not in text


@needs_stack
def test_one_command_fetch_via_replay_end_to_end(tmp_path):
    src = tmp_path / "src"
    src.mkdir()
    fixtures(src)
    caps(src)
    ostmp = tmp_path / "ostmp"
    ostmp.mkdir()
    persist = ostmp / "d1"
    replay = ostmp / "replay"
    _replay(replay, src)
    env = dict(os.environ, TMPDIR=str(ostmp))
    cache = str(tmp_path / "cache")
    m = v2(src, [G1, G2, C1, N1, P1])
    src_before = snapshot(src)
    base = ("--test-ocr-stub", "--demo-controls", "--cache-dir", cache)
    fetch = ("--fetch", "--allow-host", HOST, "--fetch-replay", str(replay))
    allg = ("B0M32GRAM1", "B0M32GRAM2", "B0M32CAPS1", "B0M32NOLB1", "B0M32PATH1")

    # A: fetched (replay) -> real extraction -> exporter -> importer -> D1 -> HTTP; count-serving capsule ranks; exclusions; blocks
    code, a = _node(m, persist, tmp_path / "a.json", env, *base, *fetch)
    assert code == 0 and a["ok"] and a["aborted"] is None, (a["aborted"], a["api"])
    oa = {p["asin"]: p for p in a["products"]}
    assert [oa[x]["outcome"] for x in allg] == ["label_usable"] * 3 + ["no_label", "label_usable"]
    assert a["acquisition"]["enabled"] and a["acquisition"]["replay"] and a["acquisition"]["images"] == 4 and a["acquisition"]["requests"] == 5
    assert oa["B0M32CAPS1"]["acquisition"]["images"] == 1 and oa["B0M32CAPS1"]["acquisition"]["failures"] == []
    ratios = _checks(a, "nutrient_ratio")
    assert len(ratios) >= 2 and all(c["ok"] for c in ratios)
    for c in ratios:
        assert {"B0M32GRAM1", "B0M32GRAM2", "B0M32CAPS1", "B0M32PATH1"} <= set(c["ranked_asins"])
    assert _checks(a, "ineligible_excluded")[0]["ok"] and _checks(a, "ineligible_excluded")[0]["checked"] == 2  # no_label + USDA control
    assert _checks(a, "price_blocked")[0]["ok"] and _checks(a, "net_mass_blocked")[0]["ok"]
    assert leftovers(ostmp) == [] and a["cleanup"] == {"errors": [], "staging_dir_removed": True}
    assert snapshot(src) == {**src_before, "m2.json": snapshot(src)["m2.json"]}

    # B: repeat -> bytes fetched again, everything reused_stored, OCR never ran, D1 unchanged
    code, b = _node(m, persist, tmp_path / "b.json", env, *base, *fetch)
    assert code == 0 and [p["outcome"] for p in b["products"]] == ["reused_stored"] * 5
    assert b["acquisition"]["images"] == 4 and b["acquisition"]["bytes_downloaded"] == a["acquisition"]["bytes_downloaded"]
    assert b["ocr"]["reader_calls"] == 0 and not b["ocr"]["engine_started"] and b["d1"]["changed"] is False

    # C: changed bytes behind the same (redirected) URL -> only the capsule product is reprocessed + replaced
    caps(src, mg=150)
    _replay(replay, src)
    code, c = _node(m, persist, tmp_path / "c.json", env, *base, *fetch)
    oc = {p["asin"]: p for p in c["products"]}
    assert code == 0 and oc["B0M32CAPS1"]["ocr_ran"] and oc["B0M32CAPS1"]["source_key"] != oa["B0M32CAPS1"]["source_key"]
    assert [oc[x]["outcome"] for x in ("B0M32GRAM1", "B0M32GRAM2", "B0M32NOLB1", "B0M32PATH1")] == ["reused_stored"] * 4
    assert c["ingest"]["written"] == 1 and c["d1"]["changed"] is True

    # D: fetch failure for an eligible product (shared URL now 404): fetch_failed, D1 rows untouched, stored evidence still ranks
    ev = "SELECT * FROM label_evidence ORDER BY product_id"
    rows = "SELECT * FROM nutrition_nutrients ORDER BY nutrition_id, nutrient_key"
    before = _sql(tmp_path, persist, env, ev, rows)
    _replay(replay, src, gram_status=404)
    code, d = _node(m, persist, tmp_path / "d.json", env, *base, *fetch)
    od = {p["asin"]: p for p in d["products"]}
    assert code == 0 and d["d1"]["changed"] is False and _sql(tmp_path, persist, env, ev, rows) == before
    for x in ("B0M32GRAM1", "B0M32GRAM2"):
        assert od[x]["outcome"] == "fetch_failed" and od[x]["reasons"] == ["http_status"] and od[x]["source_key"] is None
        assert od[x]["stored_evidence"] == "retained_not_reconfirmed" and od[x]["stored_state"] == "label_usable"
        assert od[x]["acquisition"]["failures"][0]["ref"] == A.url_ref(U_GRAM)
    assert all({"B0M32GRAM1", "B0M32GRAM2"} <= set(c_["ranked_asins"]) for c_ in _checks(d, "nutrient_ratio"))
    _replay(replay, src)

    # E: without --fetch: URL products fetch_disabled (no network), path product reused, D1 unchanged
    code, e = _node(m, persist, tmp_path / "e.json", env, *base)
    oe = {p["asin"]: p for p in e["products"]}
    assert code == 0 and [oe[x]["outcome"] for x in allg[:4]] == ["fetch_disabled"] * 4 and oe["B0M32PATH1"]["outcome"] == "reused_stored"
    assert e["acquisition"]["enabled"] is False and e["acquisition"]["requests"] == 0 and e["d1"]["changed"] is False
    assert all(oe[x]["stored_evidence"] == "retained_not_reconfirmed" for x in allg[:4])

    # F: importer change -> every product re-imported from the local result cache (bytes fetched again, no OCR)
    copy = ostmp / "ingest-src"
    shutil.copytree(REPO / "worker" / "src", copy)
    meas = copy / "domain" / "measures.ts"
    t = meas.read_text()
    assert '["Choline", "Choline, total"]' in t
    meas.write_text(t.replace('["Choline", "Choline, total"]', '["Choline", "Choline, total", "Glorbium Extract"]'))
    code, f = _node(m, persist, tmp_path / "f.json", env, *base, *fetch, "--ingest-src", str(copy))
    assert code == 0 and f["ingest"]["written"] == 5 and f["ocr"]["reader_calls"] == 0 and f["acquisition"]["images"] == 4
    assert all(p["outcome"] != "reused_stored" for p in f["products"])

    # nothing image-like / URL-like in D1 or any summary
    dump = tmp_path / "dump.mjs"
    dump.write_text(DUMP)
    r = subprocess.run(["node", str(dump), str(REPO), str(persist)], capture_output=True, text=True, timeout=120, env=env, check=True)  # noqa: S603
    tables = r.stdout.strip().splitlines()[-1]
    _no_leaks(tables, tmp_path, src)
    _leak_free(tables)
    for x in "abcdef":
        text = (tmp_path / f"{x}.json").read_text()
        _no_leaks(text, tmp_path)
        _leak_free(text)
    assert leftovers(ostmp) == [] and snapshot(src)["lab-a.png"] == src_before["lab-a.png"]


@needs_stack
def test_one_command_limited_retry_flags_pass_through(tmp_path):
    src = tmp_path / "src"
    src.mkdir()
    fixtures(src)
    ostmp = tmp_path / "ostmp"
    ostmp.mkdir()
    env = dict(os.environ, TMPDIR=str(ostmp))
    ledger = ostmp / "ledger"
    m = v2(src, [P1])
    flags = ("--dry-run", "--test-ocr-stub", "--no-cache", "--test-max-variant-pixels", "1", "--limited-ledger-dir", str(ledger))
    outs = []
    for k, extra in enumerate([(), (), (), (), ("--retry-limited",)]):
        code, s = _node(m, ostmp / "d1", tmp_path / f"r{k}.json", env, *flags, *extra)
        assert code == 0, s["aborted"]
        p = s["products"][0]
        outs.append((p["outcome"], p.get("limited_attempts"), p["ocr_ran"]))
        assert p["source_key"] is None and s["limited_retry"]["enabled"] is True
    assert outs == [("extraction_limited", 1, True), ("extraction_limited", 2, True), ("extraction_limited", 3, True),
                    ("limited_suppressed", 3, False), ("extraction_limited", 4, True)]
    for bad in (["--fetch"], ["--allow-host", HOST], ["--limited-ledger-dir", str(REPO / "docs")]):  # usage errors: exit 2, nothing runs
        r = subprocess.run(["node", str(REPO / "worker" / "scripts" / "label-pipeline.mjs"), "--manifest", str(m), "--dry-run", *bad],  # noqa: S603
                           cwd=REPO, capture_output=True, text=True, timeout=120, env=env)
        assert r.returncode == 2 and json.loads(r.stdout)["aborted"]["stage"] == "args"


# ---------------------------------------------------------------- M32 QA corrections: a broken fetch is only that product's fetch_failed

def _tree(d: Path) -> dict:
    return {str(p.relative_to(d)): p.read_bytes() for p in sorted(d.rglob("*")) if p.is_file()} if d.exists() else {}


@needs_tess
def test_malformed_response_or_unexpected_error_is_fetch_failed_and_the_batch_goes_on(tmp_path):
    src = tmp_path / "src"
    src.mkdir()
    fixtures(src)
    caps(src)
    n = net_for(src)
    n.routes[(HOST, A.parse_url(U_GRAM)[1])] = resp(200, (src / "lab-a.png").read_bytes(), {"Content-Length": "\u00b2"})
    cache = tmp_path / "cache"
    s, w = _run(tmp_path, v2(src, [G1, C1]), stub=True, fetcher=fetcher(n), cache_dir=cache)
    o = _out(s)
    assert o["B0M32GRAM1"]["outcome"] == "fetch_failed" and o["B0M32GRAM1"]["reasons"] == ["bad_response"]
    assert o["B0M32GRAM1"]["source_key"] is None and not o["B0M32GRAM1"]["ocr_ran"]
    assert o["B0M32CAPS1"]["outcome"] == "label_usable"
    assert [p["product_id"] for p in json.loads((w / "bundle.json").read_text())["products"]] == ["asin:US:B0M32CAPS1"]
    assert len(_tree(cache)) == s["cache"]["stored"] == 1  # only B's result is cached; nothing (no no_label either) for A
    assert leftovers(stage_root(tmp_path)) == [] and s["cleanup"]["errors"] == []
    text = (w / "extract.json").read_text()
    assert not any(x in text for x in SECRETS) and "https://img" not in text


@needs_stack
def test_fetch_failure_leaves_stored_d1_rows_untouched_while_the_batch_continues(tmp_path):
    src = tmp_path / "src"
    src.mkdir()
    fixtures(src)
    caps(src)
    ostmp = tmp_path / "ostmp"
    ostmp.mkdir()
    persist = ostmp / "d1"
    replay = ostmp / "replay"
    _replay(replay, src)
    env = dict(os.environ, TMPDIR=str(ostmp))
    cache = tmp_path / "cache"
    base = ("--test-ocr-stub", "--demo-controls", "--cache-dir", str(cache), "--fetch", "--allow-host", HOST, "--fetch-replay", str(replay))

    def go(products: list[dict], tag: str) -> tuple[dict, str]:
        out = tmp_path / f"{tag}.json"
        r = subprocess.run(["node", str(SCRIPT), "--manifest", str(v2(src, products, f"{tag}.json")), "--persist-to", str(persist),  # noqa: S603
                            "--summary", str(out), *base], cwd=REPO, capture_output=True, text=True, timeout=900, env=env)
        s = json.loads(out.read_text())
        assert r.returncode == 0 and s["aborted"] is None, s["aborted"]
        return s, r.stdout + r.stderr

    pid = "'asin:US:B0M32GRAM1'"
    qs = (f"SELECT * FROM label_evidence WHERE product_id = {pid}",
          f"SELECT * FROM nutrition_matches WHERE product_id = {pid}",
          f"SELECT r.* FROM nutrition_records r JOIN label_evidence e ON e.nutrition_id = r.nutrition_id WHERE e.product_id = {pid}",
          f"SELECT n.* FROM nutrition_nutrients n JOIN label_evidence e ON e.nutrition_id = n.nutrition_id WHERE e.product_id = {pid} "
          "ORDER BY n.nutrient_key")
    a, _ = go([G1], "a")  # A stored
    assert a["products"][0]["outcome"] == "label_usable"
    before = _sql(tmp_path, persist, env, *qs)
    assert before[0] and before[3]  # evidence + nutrient rows exist for A
    texts = []
    for tag, meta in (("b", {"headers": {"content-type": "image/png", "content-length": "\u00b2"}}),  # malformed response
                      ("c", {"stall_after_bytes": 10})):  # stalled body -> timeout
        cache_before = _tree(cache)
        _record(replay, U_GRAM, (src / "lab-a.png").read_bytes(), status=200, **meta)
        s, out = go([G1, C1], tag)
        o = _out(s)
        g, c = o["B0M32GRAM1"], o["B0M32CAPS1"]
        assert g["outcome"] == "fetch_failed" and g["reasons"] == (["bad_response"] if tag == "b" else ["timeout"])
        assert g["source_key"] is None and not g["ocr_ran"] and g["stored_evidence"] == "retained_not_reconfirmed"
        assert g["stored_state"] == "label_usable"
        assert c["outcome"] == ("label_usable" if tag == "b" else "reused_stored")  # B processed (then reused) despite A
        assert _sql(tmp_path, persist, env, *qs) == before  # A's D1 rows byte-identical
        after = _tree(cache)
        assert {k: v for k, v in after.items() if k in cache_before} == cache_before  # nothing rewritten (no ledger / no_label)
        assert len(after) - len(cache_before) == s["cache"]["stored"] == (1 if tag == "b" else 0)  # only B's result is new
        assert leftovers(ostmp) == [] and s["cleanup"] == {"errors": [], "staging_dir_removed": True}
        texts += [out, (tmp_path / f"{tag}.json").read_text()]
    for t in texts:
        _leak_free(t)
        _no_leaks(t, tmp_path)
        assert "sig=" not in t and str(src) not in t and "lab-a" not in t
