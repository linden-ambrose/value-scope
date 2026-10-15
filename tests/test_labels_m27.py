"""M27 label-first product pipeline. SYNTHETIC data only: label images are drawn at test time (invented text), PaddleOCR is replaced
by injected readers (a Tesseract-backed stand-in for end-to-end flows; grid-placed line boxes for combination checks)."""
from __future__ import annotations

import json

import pytest
from PIL import Image, ImageDraw, ImageFont

from labels_support import words_from_text
from value_scope.labels import paddle_ocr
from value_scope.labels import pipeline as P
from value_scope.labels import product as M
from value_scope.labels.hybrid import _paddle_read
from value_scope.labels.ocr import OcrError, run_tesseract
from value_scope.labels.parse import cluster_lines, parse_panel

TRUSTED = ("present", "zero", "less_than")
needs_tess = pytest.mark.skipif(P.tesseract_path() is None, reason="tesseract not installed")
HEAD = "Supplement Facts\nServing Size 1 Capsule\nServings Per Container 30\nAmount Per Serving   % Daily Value\n"


# ---------------------------------------------------------------- helpers

def _font(size: int = 30):
    try:
        return ImageFont.truetype("DejaVuSans.ttf", size)
    except OSError:
        pytest.skip("DejaVuSans.ttf not available to draw synthetic images")


def draw(path, lines: list[str], *, size=(1000, 900), columns: list[list[str]] | None = None) -> None:
    im = Image.new("RGB", size, "white")
    d = ImageDraw.Draw(im)
    f = _font()
    y = 30
    for t in lines:
        d.text((40, y), t, fill="black", font=f)
        y += 52
    if columns:
        y0 = y
        for ci, col in enumerate(columns):
            yy = y0
            for t in col:
                d.text((40 + ci * 480, yy), t, fill="black", font=f)
                yy += 52
    im.save(path)


def label_lines(rows: list[str], head: list[str] | None = None) -> list[str]:
    return (head or ["Supplement Facts", "Serving Size 1 Capsule", "Servings Per Container 30", "Amount Per Serving    % Daily Value"]) + rows


def tess_reader(calls: list | None = None):
    """Stand-in for PaddleOCR: Tesseract line boxes in the reader's image pixels (same contract as the M25 adapter)."""
    def read(im, timeout_s, startup_s):
        if calls is not None:
            calls.append(im.size)
        words = run_tesseract(im, psm=6, timeout_s=30, scale=1.0)
        out = []
        for ln in cluster_lines(words):
            ws = sorted((words[i] for i in ln.word_indices), key=lambda w: w.left)
            groups = [[ws[0]]] if ws else []
            for w in ws[1:]:  # like a text detector: a wide horizontal gap starts a separate box (second column)
                prev = groups[-1][-1]
                if w.left - (prev.left + prev.width) > 3 * max(prev.height, w.height):
                    groups.append([w])
                else:
                    groups[-1].append(w)
            for g in groups:
                x0, y0 = min(w.left for w in g), min(w.top for w in g)
                x1, y1 = max(w.left + w.width for w in g), max(w.top + w.height for w in g)
                out.append({"text": " ".join(w.text for w in g), "score": max(0.0, min(1.0, sum(w.conf for w in g) / len(g) / 100)), "box": [x0, y0, x1, y1]})
        return out
    return read


def manifest(tmp_path, products: list[dict]) -> object:
    m = tmp_path / "products.json"
    m.write_text(json.dumps({"products": products}), encoding="utf-8")
    return m


def run(tmp_path, products, reader=None, **kw):
    return M.run(manifest(tmp_path, products), reader=reader if reader is not None else tess_reader(), **kw)


def by_id(doc, pid):
    return next(p for p in doc["products"] if p["product_id"] == pid)


# ---------------------------------------------------------------- end-to-end states (real Tesseract scan, stand-in reader)

@needs_tess
def test_product_without_images_is_no_label(tmp_path):
    doc = run(tmp_path, [{"product_id": "a", "variant": {}, "images": []}])
    p = by_id(doc, "a")
    assert p["state"] == "no_label" and p["reasons"] == ["no_images"] and p["rows"] == []


@needs_tess
def test_only_non_label_images_is_no_label(tmp_path):
    draw(tmp_path / "front.png", ["MEGA PROTEIN", "Delicious and nutritious", "Great taste every day"])
    draw(tmp_path / "ingr.png", ["Ingredients: whey, cocoa, salt, lecithin", "Directions: mix one scoop with water", "Warning: keep out of reach"])
    calls: list = []
    doc = run(tmp_path, [{"product_id": "a", "variant": {}, "images": ["front.png", "ingr.png"]}], reader=tess_reader(calls))
    p = by_id(doc, "a")
    assert p["state"] == "no_label" and "no_label_evidence" in p["reasons"] and not calls  # PaddleOCR never invoked
    assert all(im["rejected"] for im in p["images"])


@needs_tess
def test_usable_sparse_supplement_panel(tmp_path):
    draw(tmp_path / "lab.png", label_lines(["Vitamin C 90 mg 100%", "Zinc 11 mg 100%", "Copper 2 mg 222%", "Glorbium Extract 50 mg"]))
    calls: list = []
    doc = run(tmp_path, [{"product_id": "a", "variant": {"count": "60 capsules"}, "images": ["lab.png"]}], reader=tess_reader(calls))
    p = by_id(doc, "a")
    assert p["state"] == "label_usable" and p["reasons"] == [] and len(calls) == M.DEFAULT_PADDLE_READS == 2
    trusted = {r["name"]: r for r in p["rows"] if r["trusted"]}
    assert trusted["Zinc"]["amount"] == 11 and trusted["Zinc"]["unit"] == "mg" and trusted["Zinc"]["mapped"]
    assert all(r["verified"] is False and r["source"] == "label_extraction" and r["provenance"]["engine"] == "paddle" for r in p["rows"])
    assert p["verification"] == {"source": "label_extraction", "verified": False, "offer_link": "not_linked"}
    assert p["per_container"] == "blocked" and p["nutrient_per_price"] == "blocked_no_offer_linkage"
    assert p["chosen"]["image_index"] == 0 and p["chosen"]["image_name"] == "lab.png" and p["chosen"]["association"] == "manifest_only"
    unknown = [r for r in p["rows"] if r["name"].startswith("Glorbium")]
    assert unknown and not unknown[0]["mapped"]  # unknown nutrients retained, unmapped
    assert p["resources"]["paddle_calls"] == 2 and p["resources"]["tesseract_calls"] >= 1


@needs_tess
def test_dense_two_column_panel_is_usable_and_not_ambiguous(tmp_path):
    left = ["Vitamin C 90 mg 100%", "Zinc 11 mg 100%", "Iron 8 mg 44%", "Calcium 200 mg 15%", "Sodium 10 mg 1%"]
    right = ["Copper 2 mg 222%", "Magnesium 100 mg 24%", "Potassium 99 mg 2%", "Selenium 55 mcg 100%", "Biotin 30 mcg 100%"]
    draw(tmp_path / "dense.png", label_lines([]), size=(1000, 600), columns=[left, right])
    doc = run(tmp_path, [{"product_id": "a", "variant": {}, "images": ["dense.png"]}])
    p = by_id(doc, "a")
    assert p["state"] == "label_usable" and "panel_ambiguity" not in p["reasons"]
    assert sum(r["trusted"] for r in p["rows"]) >= 3


@needs_tess
def test_unreadable_panel_is_label_unusable(tmp_path):
    draw(tmp_path / "lab.png", label_lines(["Vitamin C 90 mg 100%", "Zinc 11 mg 100%", "Copper 2 mg 222%", "Iron 8 mg 44%"]))
    garbage = lambda im, t, s: [{"text": "~~ ## ..", "score": 0.3, "box": [0, 0, 50, 10]}]  # noqa: E731
    p = by_id(run(tmp_path, [{"product_id": "a", "variant": {}, "images": ["lab.png"]}], reader=garbage), "a")
    assert p["state"] == "label_unusable" and "unreadable" in p["reasons"] and not [r for r in p["rows"] if r["trusted"]]


@needs_tess
@pytest.mark.parametrize("variant,printed,flag", [
    ({"flavor": "Rich Chocolate"}, "Vanilla Creme", "variant_discrepancy:flavor"),
    ({"flavor": "Vanilla"}, "Chocolate Flavored", None),  # diagnostic may or may not fire; eligibility never depends on it
    ({"flavor": "Grape"}, "Natural Orange Flavor", None),
    ({"flavor": "Chocolate"}, "Vanilla", "variant_discrepancy:flavor"),
    ({"flavor": "Orange"}, "Grape", "variant_discrepancy:flavor"),
    ({"flavor": "Mystery Swirl"}, "Unknown Fizz", None),  # unrecognized flavor
    ({}, "Vanilla", None),  # no declared flavor
    ({"net_weight": "5 lb"}, "NET WT 2 LB (907 g)", "variant_discrepancy:net_weight"),
])
def test_flavor_or_net_weight_difference_never_blocks_eligibility(tmp_path, variant, printed, flag):
    """User policy (2026-10-15): flavor / net-weight differences are non-blocking diagnostics for nutrient-only rankings."""
    draw(tmp_path / "lab.png", [printed] + label_lines(["Protein 25 g 50%", "Sodium 10 mg 1%", "Calcium 200 mg 15%"]))
    p = by_id(run(tmp_path, [{"product_id": "a", "variant": variant, "images": ["lab.png"]}]), "a")
    assert p["state"] == "label_usable" and not any(r.startswith("variant") for r in p["reasons"])
    assert [r for r in p["rows"] if r["trusted"]]
    if flag:
        assert flag in p["flags"]
    assert p["per_container"] == "blocked" and p["nutrient_per_price"] == "blocked_no_offer_linkage"  # package/price stay blocked


@needs_tess
def test_declared_flavor_word_present_and_servings_difference_only_flags_conflict(tmp_path):
    draw(tmp_path / "lab.png", ["Chocolate Vanilla Swirl"] + label_lines(["Protein 25 g 50%", "Sodium 10 mg 1%", "Calcium 200 mg 15%"]))
    p = by_id(run(tmp_path, [{"product_id": "a", "variant": {"flavor": "Chocolate", "servings_per_container": 60}, "images": ["lab.png"]}]), "a")
    assert p["state"] == "label_usable" and "servings_conflict" in p["flags"] and p["chosen"]["association"] == "declared_attributes_checked"
    assert {"field": "servings_per_container", "kind": "declared_vs_printed"} in p["conflicts"]


@needs_tess
def test_two_products_stay_separate_and_shared_images_are_ambiguous_for_all(tmp_path):
    draw(tmp_path / "a.png", label_lines(["Zinc 11 mg 100%", "Copper 2 mg 222%", "Iron 8 mg 44%"]))
    draw(tmp_path / "b.png", label_lines(["Zinc 40 mg 364%", "Calcium 200 mg 15%", "Sodium 10 mg 1%"]))
    draw(tmp_path / "c.png", label_lines(["Biotin 30 mcg 100%", "Calcium 200 mg 15%", "Sodium 10 mg 1%"]))
    doc = run(tmp_path, [{"product_id": "A", "variant": {}, "images": ["a.png"]}, {"product_id": "B", "variant": {}, "images": ["b.png"]},
                         {"product_id": "C", "variant": {}, "images": ["c.png", "a.png"]}])
    a, b, c = by_id(doc, "A"), by_id(doc, "B"), by_id(doc, "C")
    zb = {r["amount"] for r in b["rows"] if r["name"] == "Zinc" and r["trusted"]}
    assert zb == {40} and b["state"] == "label_usable" and "image_ownership_ambiguous" not in b["flags"]
    # a.png is listed under A and C: it can make neither usable, both are flagged
    assert a["state"] == "label_unusable" and a["reasons"] == ["image_ownership_ambiguous"] and "image_ownership_ambiguous" in a["flags"]
    assert a["images"][0]["ownership"] == {"shared_with": ["C"]} and a["rows"] == []
    assert c["state"] == "label_usable" and c["chosen"]["image_index"] == 0 and "image_ownership_ambiguous" in c["flags"]
    assert not [r for r in c["rows"] if r["name"] == "Zinc"]  # never mixed in from the shared image


@needs_tess
def test_stacked_two_panel_image_is_unsupported_and_never_merged(tmp_path):
    draw(tmp_path / "two.png", label_lines(["Zinc 11 mg 100%", "Copper 2 mg 222%", "Iron 8 mg 44%"])
         + ["", "Supplement Facts", "Serving Size 2 Scoops (60g)", "Amount Per Serving    % Daily Value", "Zinc 40 mg 364%", "Calcium 200 mg 15%"],
         size=(1000, 1100))
    calls: list = []
    p = by_id(run(tmp_path, [{"product_id": "a", "variant": {}, "images": ["two.png"]}], reader=tess_reader(calls)), "a")
    assert p["state"] == "label_unusable" and "multiple_panels_unsupported" in p["reasons"] and p["rows"] == [] and not calls
    assert p["images"][0]["excluded"] == "multiple_panels_unsupported"


@needs_tess
def test_paddle_unavailable_is_extraction_unavailable(tmp_path, monkeypatch):
    monkeypatch.setenv(paddle_ocr.ENV_PYTHON, str(tmp_path / "missing" / "python"))
    draw(tmp_path / "lab.png", label_lines(["Zinc 11 mg 100%", "Copper 2 mg 222%", "Iron 8 mg 44%"]))
    doc = M.run(manifest(tmp_path, [{"product_id": "a", "variant": {}, "images": ["lab.png"]}]))
    p = by_id(doc, "a")
    assert p["state"] == "extraction_unavailable" and p["reasons"] == ["paddle_unavailable"] and p["rows"] == []
    assert doc["paddle"]["available"] is False and str(tmp_path) not in doc["paddle"]["reason"] and "<path>" in doc["paddle"]["reason"]


@needs_tess
def test_paddle_failure_is_extraction_unavailable(tmp_path):
    draw(tmp_path / "lab.png", label_lines(["Zinc 11 mg 100%", "Copper 2 mg 222%", "Iron 8 mg 44%"]))
    def boom(im, t, s):
        raise OcrError("ocr_timeout", "x")
    p = by_id(run(tmp_path, [{"product_id": "a", "variant": {}, "images": ["lab.png"]}], reader=boom), "a")
    assert p["state"] == "extraction_unavailable" and p["reasons"] == ["paddle_ocr_timeout"] and p["rows"] == []


@needs_tess
def test_malformed_image_is_a_per_image_error(tmp_path):
    (tmp_path / "bad.jpg").write_bytes(b"\xff\xd8\xff not really a jpeg")
    draw(tmp_path / "lab.png", label_lines(["Zinc 11 mg 100%", "Copper 2 mg 222%", "Iron 8 mg 44%"]))
    p = by_id(run(tmp_path, [{"product_id": "a", "variant": {}, "images": ["bad.jpg", "missing.png", "lab.png"]}]), "a")
    assert [im["status"] for im in p["images"]] == ["error", "error", "ok"]
    assert p["images"][0]["error"]["code"] == "corrupt_image" and p["images"][1]["error"]["code"] == "file_not_found"
    assert p["state"] == "label_usable" and all("/" not in im["name"] for im in p["images"])


def test_manifest_validation(tmp_path):
    bad = [
        {"products": [{"product_id": "", "variant": {}, "images": []}]},
        {"products": [{"product_id": "a", "variant": {"colour": "red"}, "images": []}]},
        {"products": [{"product_id": "a", "variant": {}, "images": [3]}]},
        {"products": [{"product_id": "a", "variant": {}, "images": []}, {"product_id": "a", "variant": {}, "images": []}]},
        {"products": [{"product_id": "a", "variant": {"flavor": True}, "images": []}]},
        [{"product_id": "a"}],
    ]
    for doc in bad:
        m = tmp_path / "m.json"
        m.write_text(json.dumps(doc))
        with pytest.raises(M.ManifestError):
            M.load_manifest(m)
    m = tmp_path / "m.json"
    m.write_text(json.dumps({"products": [{"product_id": "a", "variant": {}, "images": [f"{i}.png" for i in range(20)]}]}))
    (p,) = M.load_manifest(m)
    assert len(p["paths"]) == M.MAX_IMAGES_PER_PRODUCT and p["truncated"] == 20 - M.MAX_IMAGES_PER_PRODUCT


# ---------------------------------------------------------------- PaddleOCR-primary combination (grid-placed synthetic reads)

def p_lines(block: str, score: float = 0.95) -> list[dict]:
    out = []
    for i, line in enumerate(block.strip("\n").splitlines()):
        if line.strip():
            start = len(line) - len(line.lstrip())
            out.append({"text": line.strip(), "score": score, "box": [40 + start * 12, 20 + i * 40, 40 + (start + len(line.strip())) * 12, 44 + i * 40]})
    return out


def t_panel(block: str, conf: float = 95.0):
    w = words_from_text(block, conf=conf)
    return parse_panel(w, cluster_lines(w))[0]


def primary(p_blocks: list[str], t_blocks: list[str] = (), other: list[str] = (), t_conf: float = 95.0):
    reads = [_paddle_read(p_lines(b), 1.0, v, i, 0.0, {}) for i, (b, v) in enumerate(zip(p_blocks, ("base", "otsu")))]
    t = [t_panel(b, t_conf) for b in t_blocks]
    return M.primary_combine(reads, t, t, {}, [t_panel(b) for b in other])


def prow(panel, name):
    return next(r for r in panel.rows if r.name == name)


@pytest.mark.parametrize("pv,tv,name,unit", [("0.9", "9", "Copper", "mg"), ("0.5", "5", "Fiber", "g"), ("11", "17", "Zinc", "mg"),
                                             ("400", "400", "Folate", "mcg|mg")])
def test_no_trusted_wrong_values_when_engines_disagree(pv, tv, name, unit):
    pu, tu = (unit.split("|") * 2)[:2]
    panel, cls, summ = primary([HEAD + f"{name} {pv} {pu}\nVitamin C 90 mg 100%\n"], [HEAD + f"{name} {tv} {tu}\nVitamin C 90 mg 100%\n"])
    assert prow(panel, name).status == "unparsed" and {"hybrid_engine_disagreement", "ocr_variant_disagreement"} & set(prow(panel, name).flags)
    assert prow(panel, "Vitamin C").status == "present"


def test_low_confidence_tesseract_disagreement_still_disputes():
    panel, _, _ = primary([HEAD + "Zinc 11 mg 100%\nVitamin C 90 mg 100%\n"], [HEAD + "Zinc 17 mg 100%\nVitamin C 90 mg 100%\n"], t_conf=20.0)
    assert prow(panel, "Zinc").status == "unparsed"


def test_b1_vs_b12_identity_disagreement():
    panel, _, summ = primary([HEAD + "Vitamin B12 2.4 mcg 100%\nVitamin C 90 mg 100%\n"], [HEAD + "Vitamin B1 2.4 mcg 100%\nVitamin C 90 mg 100%\n"])
    assert prow(panel, "Vitamin B12").status == "unparsed"  # gated (uncorroborated / identity), never a trusted B12 or B1 value
    assert not [r for r in panel.rows if r.status in TRUSTED and r.name.startswith("Vitamin B")]


def test_conflicting_reading_from_another_label_image_untrusts_the_row():
    blk = HEAD + "Zinc 11 mg 100%\nVitamin C 90 mg 100%\n"
    panel, _, summ = primary([blk], [blk], other=[HEAD + "Zinc 15 mg 136%\nVitamin C 90 mg 100%\n"])
    assert prow(panel, "Zinc").status == "unparsed" and "cross_image_conflict" in prow(panel, "Zinc").flags
    assert prow(panel, "Vitamin C").status == "present"


def test_ambiguous_servings_between_engines_is_null():
    panel, _, _ = primary([HEAD + "Zinc 11 mg 100%\n"], [HEAD.replace("30", "60") + "Zinc 11 mg 100%\n"])
    spc = panel.servings_per_container
    assert spc.value is None and {"hybrid_servings_disagreement", "servings_variant_disagreement"} & set(spc.flags) and panel.container_amounts == []


def test_agreeing_reads_never_verify_and_uncorroborated_rows_stay_untrusted():
    blk = HEAD + "Zinc 11 mg 100%\nVitamin C 90 mg 100%\n"
    panel, _, _ = primary([blk], [blk])
    assert all(r.verified is False for r in panel.rows) and prow(panel, "Zinc").status == "present"
    # a row no other read of the crop corroborates (M22 variant gate) is not trusted
    panel, _, _ = primary([blk + "Copper 2 mg 222%\n"], [blk])
    assert prow(panel, "Copper").status == "unparsed" and "ocr_variant_uncorroborated" in prow(panel, "Copper").flags


def test_paddle_reads_that_disagree_with_each_other_are_untrusted():
    panel, _, summ = primary([HEAD + "Zinc 11 mg 100%\nVitamin C 90 mg 100%\n", HEAD + "Zinc 17 mg 100%\nVitamin C 90 mg 100%\n"])
    assert prow(panel, "Zinc").status == "unparsed"


# ---------------------------------------------------------------- variant check (closed list, declared words, net weight)

def vlines(block: str):
    w = words_from_text(block)
    return cluster_lines(w)


def vc(variant, block, panel=""):
    return M.variant_check(variant, vlines(block), vlines(panel) if panel else [])


@pytest.mark.parametrize("variant,block", [
    ({"flavor": "Chocolate"}, "Ingredients: whey protein, cocoa, salt,\nnatural vanilla flavor, lecithin,\nstrawberry powder"),  # continuation lines
    ({"flavor": "Grape"}, "Natural Orange Flavor"),
    ({"flavor": "Chocolate"}, "Vanilla flavored"),
    ({"flavor": "Vanilla"}, "Also try our Chocolate flavor!"),
    ({"flavor": "Vanilla"}, "Available in Chocolate"),
    ({"flavor": "Vanilla"}, "Other flavors: Strawberry"),
    ({"flavor": "Chocolate"}, "Choc0late Vanilla Swirl"),  # OCR 0/o
    ({"flavor": "Chocolate"}, "Chocolat Vanilla Swirl"),  # 1 edit
    ({"flavor": "Chocolate"}, "Enjoy a creamy vanilla shake with friends every single morning"),  # marketing paragraph
    ({"flavor": "Chocolate"}, "Chocolate Peanut Butter"),  # accepted similar flavor (declared word present)
    ({"flavor": "Vanilla Bean"}, "French Vanilla"),
    ({"flavor": "Lemon, Orange & Grapefruit"}, "Orange flavor drops"),
    ({"flavor": "Chocolate"}, "Supplement Facts"),
])
def test_no_false_flavor_mismatch(variant, block):
    assert vc(variant, block)["mismatch"] == []


def test_clear_flavor_contradiction_is_a_mismatch():
    r = vc({"flavor": "Knockout Chocolate"}, "Vanilla Creme\nSupplement Facts")
    assert r["mismatch"] == ["flavor"] and r["evidence"]["flavor"]["other_terms"] == ["vanilla"] and r["association"] == "declared_attributes_checked"
    assert vc({"flavor": "Chocolate"}, "", panel="Strawberry Banana")["mismatch"] == ["flavor"]  # panel-region read counts


@pytest.mark.parametrize("declared,printed,mismatch", [
    ("2 lb (907 g)", "NET WT 32 OZ", False), ("2 lb", "NET WT 32 OZ (907 g)", False), ("1,000 g", "Net Wt 1 kg", False),
    ("3 lb", "NET WT. 3 LB (1,360 g)", False), ("5 lb", "NET WT. 3 LB (1,360 g)", True), ("907 g", "Net Wt 2 lb", False),
    ("5 lb", "NET WT 2 LB (907 g)", True),
])
def test_net_weight_forms(declared, printed, mismatch):
    r = vc({"net_weight": declared}, printed)
    assert (r["mismatch"] == ["net_weight"]) is mismatch and r["unchecked"] == [] and "net_weight" in r["checked"]


def test_unparseable_or_absent_net_weight_is_unchecked_not_checked():
    for declared, printed in (("two pounds", "NET WT 2 LB"), ("2 lb", "Supplement Facts"), (900, "NET WT 2 LB")):
        r = vc({"net_weight": declared}, printed)
        assert r["mismatch"] == [] and r["unchecked"] == ["net_weight_unchecked"] and r["association"] == "manifest_only"
    assert M.quantities_g("1,360 g") == [1360.0] and M.quantities_g("1,5 kg") == [1500.0]
    assert M.variant_check({}, [], [])["association"] == "manifest_only"


def test_panel_score_ignores_raw_row_count_beyond_the_cap():
    from value_scope.labels.models import Classification, Features
    feats = Features(has_heading=True, heading="supplement_facts", has_serving_size=True, has_servings_per_container=True, has_calories=False,
                     has_daily_value_header=True, nutrient_row_matches=3, word_count=30, mean_conf=90.0)
    cls = Classification(label="likely_label", score=10, features=feats, thresholds={}, reasons=[])
    ev = dict(heading="supplement_facts", serving_size=True, servings_per_container=True, serving_parsed=True, amount_header=True,
              daily_value=True, amount_rows=4, rules=5, numeric_conf=0.9)
    assert M.panel_score(cls, ev) == M.panel_score(cls, dict(ev, amount_rows=40))
    assert M.panel_score(cls, ev) > M.panel_score(cls, dict(ev, heading=None))


def test_crop_is_extended_to_a_heading_just_above_it():
    from value_scope.labels.localize import Candidate
    from value_scope.labels.models import BBox, CropInfo, OcrResult, Preprocessing

    def ocr_of(block, x_off=0, y_off=0):
        w = [x.model_copy(update={"left": x.left + x_off, "top": x.top + y_off}) for x in words_from_text(block)]
        return OcrResult(engine="tesseract", psm=6, word_count=len(w), truncated=False, mean_conf=95.0, source=None, words=w, lines=cluster_lines(w))

    original = Image.new("RGB", (800, 800), "white")
    whole_ocr = ocr_of("Supplement Facts\nServing Size 1 Capsule\nZinc 11 mg 100%\nCopper 2 mg 222%")  # heading at y=20, rows at y>=100
    pre = Preprocessing(steps=[], exif_transpose_applied=False, original_size=(800, 800), processed_size=(800, 800), scale=1.0)
    c = Candidate(30, 95, 500, 200, 0.9, "ruled")  # the table only: heading/serving lines lie just above
    best = dict(box=c.box, cand=c, prov={"rotation_deg": 0.0, "warp": "none"}, ocr=ocr_of("Zinc 11 mg 100%\nCopper 2 mg 222%"), cim=original.crop((30, 95, 530, 295)),
                cpre=pre, crop=CropInfo(box=BBox(left=30, top=95, width=500, height=200), method="ruled", score=0.9, rotation_deg=0.0, warp="none", scale=1.0))
    whole = dict(box=(0, 0, 800, 800), ocr=whole_ocr)
    crop = M.choose_crop({"cap": {"entries": [whole, best], "pre": pre, "im": original, "original": original}, "best": best})
    x, y, w, h = crop["box"]
    assert crop["extended"] == {"lines_added": 2} and y < 20 and y + h == 295 and "extend_up_to_header" in crop["transforms"]
    assert crop["shift"] == (30 - x, 95 - y)
    # a warped/deskewed crop is never extended
    best["prov"] = {"rotation_deg": 3.0, "warp": "none"}
    assert M.choose_crop({"cap": {"entries": [whole, best], "pre": pre, "im": original, "original": original}, "best": best})["extended"] is None


def _crop_case(whole_block: str, crop_block: str, crop_box, *, crop_y_off: int):
    from value_scope.labels.localize import Candidate
    from value_scope.labels.models import BBox, CropInfo, OcrResult, Preprocessing

    def ocr_of(block, y_off=0):
        w = [x.model_copy(update={"top": x.top + y_off}) for x in words_from_text(block)]
        return OcrResult(engine="tesseract", psm=6, word_count=len(w), truncated=False, mean_conf=95.0, source=None, words=w, lines=cluster_lines(w))

    original = Image.new("RGB", (800, 1000), "white")
    pre = Preprocessing(steps=[], exif_transpose_applied=False, original_size=(800, 1000), processed_size=(800, 1000), scale=1.0)
    x, y, w, h = crop_box
    c = Candidate(x, y, w, h, 0.9, "ruled")
    best = dict(box=c.box, cand=c, prov={"rotation_deg": 0.0, "warp": "none"}, ocr=ocr_of(crop_block, crop_y_off), cim=original.crop((x, y, x + w, y + h)),
                cpre=pre, crop=CropInfo(box=BBox(left=x, top=y, width=w, height=h), method="ruled", score=0.9, rotation_deg=0.0, warp="none", scale=1.0))
    whole = dict(box=(0, 0, 800, 1000), ocr=ocr_of(whole_block))
    return M.choose_crop({"cap": {"entries": [whole, best], "pre": pre, "im": original, "original": original, "extra": []}, "best": best})


def test_servings_line_just_above_extends_the_crop_upward():
    # heading inside the crop; the serving line sits just above it (OCR lines: y = 20 + 40 * line)
    # a second facts heading in the added strip (the crop already has its own) is refused
    crop = _crop_case("Serving Size 1 Capsule\nSupplement Facts\nSupplement Facts\nZinc 11 mg 100%", "Supplement Facts\nZinc 11 mg 100%",
                      (30, 95, 500, 200), crop_y_off=80)
    assert crop["refused"] in ("second_heading_in_strip", None) and crop["extended"] is None
    crop = _crop_case("Servings Per Container 30\nSupplement Facts\nZinc 11 mg 100%", "Supplement Facts\nZinc 11 mg 100%",
                      (30, 55, 500, 200), crop_y_off=40)
    assert crop["extended"] == {"lines_added": 1} and crop["box"][1] < 20


def test_lines_below_or_strips_with_rows_never_extend():
    # serving line BELOW the crop (another panel's header): never added
    crop = _crop_case("Supplement Facts\nZinc 11 mg 100%\nServing Size 2 Scoops (60g)", "Supplement Facts\nZinc 11 mg 100%", (30, 15, 500, 70),
                      crop_y_off=0)
    assert crop["extended"] is None and crop["box"] == (30, 15, 500, 70)
    # heading above, but a nutrient row between it and the crop: refused
    crop = _crop_case("Supplement Facts\nIron 8 mg 44%\nServing Size 1 Capsule\nZinc 11 mg 100%", "Serving Size 1 Capsule\nZinc 11 mg 100%",
                      (30, 95, 500, 200), crop_y_off=80)
    assert crop["extended"] is None and crop["refused"] == "nutrient_rows_in_strip"


def test_extended_crop_serving_header_needs_tesseract_corroboration():
    pa = t_panel("Supplement Facts\nServing Size 2 Scoops (60g)\nServings Per Container 30\nZinc 11 mg 100%\n")
    tb = t_panel("Supplement Facts\nServing Size 1 Scoop (30g)\nServings Per Container 30\nZinc 11 mg 100%\n")
    flags: list = []
    M._corroborate_extended(pa, [tb], flags)
    assert pa.serving_size is None and "serving_size_uncorroborated" in flags and pa.servings_per_container.value == 30
    pa = t_panel("Supplement Facts\nServing Size 1 Scoop (30g)\nServings Per Container 30\nZinc 11 mg 100%\n")
    flags = []
    M._corroborate_extended(pa, [tb], flags)
    assert pa.serving_size is not None and pa.serving_size.grams == 30 and flags == []


# ---------------------------------------------------------------- single-read trust experiment (opt-in; NOT accepted on dev)

def test_single_read_trust_never_overrides_conflicting_evidence():
    head = HEAD + "Vitamin C 90 mg 100%\n"
    for p_row, t_row in (("Copper 0.9 mg", "Copper 9 mg"), ("Fiber 0.5 g", "Fiber 5 g"), ("Zinc 11 mg 100%", "Zinc 17 mg 155%"),
                         ("Folate 400 mcg", "Folate 400 mg"), ("Vitamin B12 2.4 mcg 100%", "Vitamin B1 2.4 mcg 100%")):
        for t_conf in (95.0, 20.0):
            reads = [_paddle_read(p_lines(head + p_row + "\n"), 1.0, "base", 0, 0.0, {})]
            t = [t_panel(head + t_row + "\n", t_conf)]
            panel, _, _ = M.primary_combine(reads, t, t, {}, [], single_read_trust=True)
            name = p_row.rsplit(" ", 2 if p_row.endswith("%") else 1)[0].rsplit(" ", 1)[0] if p_row.endswith("%") else p_row.rsplit(" ", 2)[0]
            assert not [r for r in panel.rows if r.name == name and r.status in TRUSTED], (p_row, t_row, t_conf)
    # no corroboration available, but another LABEL IMAGE reads it differently -> stays untrusted
    reads = [_paddle_read(p_lines(head + "Zinc 11 mg 100%\n"), 1.0, "base", 0, 0.0, {})]
    t = [t_panel(head)]
    panel, _, _ = M.primary_combine(reads, t, t, {}, [t_panel(head + "Zinc 17 mg 155%\n", 20.0)], single_read_trust=True)
    assert prow(panel, "Zinc").status not in TRUSTED
    # low line score -> stays untrusted
    reads = [_paddle_read(p_lines(head + "Zinc 11 mg 100%\n", score=0.9), 1.0, "base", 0, 0.0, {})]
    panel, _, _ = M.primary_combine(reads, t, t, {}, [], single_read_trust=True)
    assert prow(panel, "Zinc").status not in TRUSTED


def test_single_read_trust_only_for_clean_uncontradicted_rows_and_off_by_default():
    head = HEAD + "Vitamin C 90 mg 100%\n"
    reads = [_paddle_read(p_lines(head + "Iron 8 mg 44%\nZinc 11 mg 100%\n", score=0.99), 1.0, "base", 0, 0.0, {})]
    t = [t_panel(head)]
    off, _, _ = M.primary_combine([dict(r, panel=r["panel"].model_copy(deep=True)) for r in reads], t, t, {}, [])
    assert prow(off, "Iron").status not in TRUSTED and "ocr_variant_uncorroborated" in prow(off, "Iron").flags
    on, _, _ = M.primary_combine(reads, t, t, {}, [], single_read_trust=True)
    fe = prow(on, "Iron")
    assert fe.status == "present" and fe.amount == 8 and "single_read_trusted" in fe.flags and fe.verified is False
    # zinc's DV differs between regimes: its %DV cannot corroborate a single read (regime unknown) -> stays untrusted
    assert prow(on, "Zinc").status not in TRUSTED
