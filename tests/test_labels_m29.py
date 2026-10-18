"""M29: name hints for the new registry ids and the label-ingest bundle exporter (synthetic fixtures only)."""
from __future__ import annotations

import copy
import hashlib
import json
from pathlib import Path

import pytest

from value_scope.labels import ingest_export as X
from value_scope.labels.names import lookup, squash

NEW = {
    "vitamin_e": ["Vitamin E"], "vitamin_k": ["Vitamin K"], "thiamin": ["Thiamin", "Thiamine", "Vitamin B1"],
    "riboflavin": ["Riboflavin", "Vitamin B2"], "niacin": ["Niacin", "Vitamin B3"], "vitamin_b6": ["Vitamin B6", "Vitamin B-6"],
    "biotin": ["Biotin"], "pantothenic_acid": ["Pantothenic Acid"], "iodine": ["Iodine"], "selenium": ["Selenium"],
    "copper": ["Copper"], "manganese": ["Manganese"], "chromium": ["Chromium"], "molybdenum": ["Molybdenum"],
    "choline": ["Choline"], "chloride": ["Chloride"], "polyunsaturated_fat": ["Polyunsaturated Fat"],
    "monounsaturated_fat": ["Monounsaturated Fat"], "soluble_fiber": ["Soluble Fiber"], "insoluble_fiber": ["Insoluble Fiber"],
    "sugar_alcohol": ["Sugar Alcohol", "Sugar Alcohols"], "epa": ["EPA", "Eicosapentaenoic Acid"], "dha": ["DHA", "Docosahexaenoic Acid"],
}


@pytest.mark.parametrize("nid,name", [(n, a) for n, al in NEW.items() for a in al])
def test_new_aliases_map(nid, name):
    assert lookup(name) == (nid, True)
    assert lookup(name.upper()) == (nid, True)


@pytest.mark.parametrize("name", ["Vitamin A", "Folate", "Calories from Fat", "Fluoride", "Boron"])
def test_still_unmapped_but_recognised(name):
    assert lookup(name) == (None, True)


@pytest.mark.parametrize("name,nid", [
    ("Dietary Fiber", "fiber"), ("Total Sugars", "sugar"), ("Added Sugars", "added_sugar"), ("Vitamin B12", "vitamin_b12"),
    ("Soluble Fiber", "soluble_fiber"), ("Vitamin B6", "vitamin_b6"),
])
def test_distinct_identities(name, nid):
    assert lookup(name)[0] == nid
    assert lookup("Vitamin B1")[0] != lookup("Vitamin B12")[0]
    assert lookup("EPA")[0] != lookup("DHA")[0]


@pytest.mark.parametrize("name", ["Omega-3", "Total Omega-3", "Omega 3 Fatty Acids", "Vitamin K2", "Vitamin B", "Fiber Blend"])
def test_not_mapped_across_identities(name):
    assert lookup(name)[0] is None


def test_squash_no_new_collisions():
    from value_scope.labels.names import _ALIASES
    seen: dict[str, str] = {}
    for nid, names in _ALIASES.items():
        for n in names:
            assert seen.setdefault(squash(n), nid) == nid


# ------------------------------------------------------------------ exporter
SECRET_PATH = "secret_dir/private-photo-name.png"


def row(name="Protein", nid="protein", status="present", trusted=True, amount=20.0, unit="g", basis="per_serving", cmp=None, dv=None, flags=None):
    return {"name": name, "suggested_nutrient_id": nid, "mapped": nid is not None, "status": status, "trusted": trusted, "amount": amount,
            "amount_text": "20 g", "comparator": cmp, "unit": unit, "dv_percent": dv, "basis": basis, "segment_index": 0, "flags": flags or [],
            "source": "label_extraction", "verified": False,
            "provenance": {"engine": "paddle", "image_index": 1, "crop_box": [1, 2, 3, 4], "source_text": "SECRET OCR LINE 20g"}}


def usable(pid="p1"):
    return {"product_id": pid, "state": "label_usable", "reasons": [], "flags": ["variant_discrepancy:flavor", "net_weight_unchecked", "other_noise"],
            "images": [{"index": 0, "name": SECRET_PATH}], "chosen": {"image_index": 1, "image_name": SECRET_PATH, "crop_kind": "panel", "crop_box": [5, 6, 700.0, 800]},
            "ocr": {"engine": "paddle", "provenance": {"det_model": "det-x", "rec_model": "rec-y"}, "reads": ["a", "b"], "chosen_read": "a"},
            "rows": [row(), row("Mystery", None, status="present", trusted=False, amount=3.0), row("Fat", "fat", "less_than", True, 1.0, cmp="<", basis="per_container"),
                     row("Iron", "iron", "ambiguous", False, None, None, "unknown")],
            "servings": {"raw_text": "about 5", "value": 5.0, "approximate": True, "flags": []},
            "serving_size": {"raw_text": "1 scoop (30 g)", "household_text": "1 scoop", "grams": 30.0, "ml": None, "approximate": False, "flags": []}}


def nolabel(pid="p0"):
    return {"product_id": pid, "state": "no_label", "reasons": ["no_label_evidence"], "flags": [], "images": [], "chosen": None, "ocr": None,
            "rows": [], "servings": None, "serving_size": None}


@pytest.fixture
def env(tmp_path):
    d = tmp_path / "imgs"
    d.mkdir()
    (d / "a.png").write_bytes(b"first-bytes")
    (d / "b.png").write_bytes(b"second-bytes")
    mp = tmp_path / "products.json"
    mp.write_text(json.dumps({"products": [{"product_id": "p0", "variant": {}, "images": []},
                                           {"product_id": "p1", "variant": {}, "images": ["imgs/a.png", "imgs/b.png"]}]}))
    return tmp_path, mp


def run(env, products, out="out.json", ver="v1"):
    tmp, mp = env
    inp = tmp / "in.json"
    inp.write_text(json.dumps({"products": products}))
    outp = tmp / out
    rc = X.main(["--manifest", str(mp), "--input", str(inp), "--output", str(outp), "--pipeline-version", ver])
    return rc, outp


def test_bundle_shape(env):
    rc, outp = run(env, [usable("p1"), nolabel("p0")])
    assert rc == 0
    b = json.loads(outp.read_text(encoding="utf-8"))
    assert set(b) == {"schema", "pipeline_version", "products"} and b["schema"] == "valuescope.label_ingest.v1"
    assert [p["product_id"] for p in b["products"]] == ["p0", "p1"]
    p = b["products"][1]
    assert set(p) == {"product_id", "state", "reasons", "warnings", "image", "ocr", "serving", "rows", "verified", "offer_link"}
    assert p["verified"] is False and p["offer_link"] == "not_linked" and p["state"] == "label_usable"
    assert p["warnings"] == ["net_weight_unchecked", "variant_discrepancy:flavor"]
    assert p["image"] == {"image_index": 1, "image_sha256": hashlib.sha256(b"second-bytes").hexdigest(), "crop_kind": "panel", "crop_box": [5, 6, 700, 800]}
    assert p["ocr"] == {"engine": "paddle", "models": "det-x+rec-y", "reads": 2}
    assert p["serving"] == {"amount": 30.0, "unit": "g", "household_text": "1 scoop", "servings_per_container": 5.0}
    assert all(set(r) == {"name", "nutrient_id", "trusted", "status", "amount", "comparator", "unit", "basis", "dv_percent", "flags"} for r in p["rows"])


def test_rows_retained_and_mapped(env):
    _, outp = run(env, [usable()])
    rows = json.loads(outp.read_text(encoding="utf-8"))["products"][0]["rows"]
    assert [r["name"] for r in rows] == ["Protein", "Mystery", "Fat", "Iron"]
    assert [r["trusted"] for r in rows] == [True, False, True, False]
    assert rows[1]["nutrient_id"] is None and rows[1]["trusted"] is False
    assert rows[2]["comparator"] == "less_than" and rows[2]["basis"] is None  # per_container is not exportable
    assert rows[3]["basis"] is None and rows[3]["amount"] is None and rows[0]["basis"] == "per_serving"


def test_usable_without_trusted_mapped_row_still_exported(env):
    p = usable()
    p["rows"] = [row("Mystery", None, trusted=False)]
    _, outp = run(env, [p])
    assert json.loads(outp.read_text(encoding="utf-8"))["products"][0]["state"] == "label_usable"


def test_no_label_product(env):
    _, outp = run(env, [nolabel()])
    p = json.loads(outp.read_text(encoding="utf-8"))["products"][0]
    assert p["image"] is None and p["ocr"] is None and p["serving"] is None and p["rows"] == [] and p["reasons"] == ["no_label_evidence"]


def test_deterministic_and_canonical(env):
    _, o1 = run(env, [usable("p1"), nolabel("p0")], "o1.json")
    _, o2 = run(env, [nolabel("p0"), usable("p1")], "o2.json")  # input order does not matter
    assert o1.read_bytes() == o2.read_bytes()
    text = o1.read_text(encoding="utf-8")
    assert text == json.dumps(json.loads(text), sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def test_no_leakage(env):
    _, outp = run(env, [usable()])
    t = outp.read_text(encoding="utf-8")
    for bad in ("secret_dir", "private-photo", "a.png", "b.png", "SECRET OCR", "source_text", "image_name", "imgs", str(env[0])):
        assert bad not in t


def _bad(env, mutate, products=None):
    ps = products or [usable()]
    mutate(ps)
    rc, outp = run(env, ps)
    assert rc != 0 and not outp.exists()


def test_fail_closed(env):
    _bad(env, lambda ps: ps[0].update(state="weird"))
    _bad(env, lambda ps: ps.append(copy.deepcopy(ps[0])))
    _bad(env, lambda ps: ps[0]["chosen"].update(image_index=2))
    _bad(env, lambda ps: ps[0]["chosen"].update(image_index=-1))
    _bad(env, lambda ps: ps[0].update(product_id="unknown"))
    _bad(env, lambda ps: ps[0].update(chosen=None))
    _bad(env, lambda ps: ps[0]["rows"][0].update(trusted="yes"))
    _bad(env, lambda ps: ps[0]["rows"][0].update(amount=-1))
    _bad(env, lambda ps: ps[0].update(rows=[row()] * 201))


def test_unreadable_image_and_bad_files(env):
    tmp, mp = env
    (tmp / "imgs" / "b.png").unlink()
    rc, outp = run(env, [usable()])
    assert rc != 0 and not outp.exists()
    (tmp / "in2.json").write_text("{not json")
    out2 = tmp / "o.json"
    assert X.main(["--manifest", str(mp), "--input", str(tmp / "in2.json"), "--output", str(out2), "--pipeline-version", "v"]) != 0 and not out2.exists()
    rc, outp = run(env, [nolabel()], ver="x" * 41)
    assert rc != 0 and not outp.exists()


def test_ocr_null_without_real_ocr_for_non_usable(env):
    p = usable()
    p["state"] = "label_unusable"
    p["reasons"] = ["x"]
    p["ocr"] = None
    rc, outp = run(env, [p])
    assert rc == 0
    o = json.loads(outp.read_text())["products"][0]
    assert o["ocr"] is None and o["image"] is not None


def test_ocr_null_when_model_names_missing_and_usable_fails_closed(env):
    p = usable()
    p["state"] = "label_unusable"
    p["ocr"]["provenance"] = {"det_model": "det-x"}
    rc, outp = run(env, [p])
    assert rc == 0 and json.loads(outp.read_text())["products"][0]["ocr"] is None
    outp.unlink()
    _bad(env, lambda ps: ps[0]["ocr"].update(provenance={"det_model": "det-x"}))
    _bad(env, lambda ps: ps[0]["ocr"].update(provenance={}))


def test_shared_image_exports_both_products(env):
    tmp, mp = env
    mp.write_text(json.dumps({"products": [{"product_id": "p1", "variant": {}, "images": ["imgs/a.png", "imgs/b.png"]},
                                           {"product_id": "p2", "variant": {}, "images": ["imgs/a.png", "imgs/b.png"]}]}))
    p2 = usable("p2")
    p2["state"] = "label_unusable"
    p2["reasons"] = ["x"]
    rc, outp = run(env, [usable("p1"), p2])
    assert rc == 0
    a, b = json.loads(outp.read_text())["products"]
    assert a["image"]["image_sha256"] == b["image"]["image_sha256"]
    assert a["state"] == "label_usable" and b["state"] == "label_unusable"
    assert not any("ownership" in w for w in a["warnings"] + b["warnings"])
