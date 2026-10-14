"""M22: crop-level recognition of sparse panels, bounded crop OCR variants, fail-closed variant gates, OCR-call caps.

All images are synthetic composites drawn at runtime with Pillow (no practice-image data). End-to-end tests run the real
localize -> OCR (Tesseract) -> classify -> parse pipeline and skip without the binary."""
from __future__ import annotations

import io
import json
import math
from pathlib import Path

import numpy as np
import pytest
from PIL import Image, ImageDraw, ImageFont

from labels_support import words_from_text
from value_scope.labels import pipeline as P
from value_scope.labels.classify import classify, classify_crop, tolerant_heading, variant_quality
from value_scope.labels.localize import Candidate
from value_scope.labels.models import Column
from value_scope.labels.ocr import tesseract_path, variant_plan
from value_scope.labels.parse import cluster_lines, parse_panel
from value_scope.labels.pipeline import run, to_json

needs_tess = pytest.mark.skipif(tesseract_path() is None, reason="tesseract binary not installed")

SPARSE_ROWS = (("Organic Reishi Extract", "500 mg", "†"),)  # a non-registry ingredient


def font(size: int):
    return ImageFont.load_default(size=size)


def facts_panel(heading: str | None = "Supplement Facts", header: tuple[str, ...] = ("Serving Size: 2 Capsules", "Servings Per Container: 60"),
                amount_header: bool = True, rows=SPARSE_ROWS, footer: str | None = "† Daily Value not established.", w: int = 560,
                ruled: bool = True, heading_px: int = 46, bold: bool = False) -> Image.Image:
    h = heading_px + 24 + 34 * len(header) + 50 + 40 * len(rows) + 70
    im = Image.new("RGB", (w, h), "white")
    d = ImageDraw.Draw(im)
    d.rectangle([0, 0, w - 1, h - 1], outline="black", width=3)
    y = 8
    if heading:
        d.text((12, y), heading, fill="black", font=font(heading_px), stroke_width=2 if bold else 0, stroke_fill="black")
    y += heading_px + 16
    for line in header:
        d.text((16, y), line, fill="black", font=font(24))
        y += 34
    if ruled:
        d.rectangle([8, y, w - 8, y + 8], fill="black")
    y += 14
    if amount_header:
        d.text((w - 260, y), "Amount Per Serving", fill="black", font=font(20))
        d.text((w - 64, y), "%DV", fill="black", font=font(20))
    y += 30
    for name, amt, dv in rows:
        if ruled:
            d.line([8, y, w - 8, y], fill="black", width=2)
        d.text((16, y + 6), name, fill="black", font=font(24))
        d.text((w - 190, y + 6), amt, fill="black", font=font(24))
        d.text((w - 50, y + 6), dv, fill="black", font=font(24))
        y += 40
    if ruled:
        d.rectangle([8, y, w - 8, y + 8], fill="black")
    if footer:
        d.text((16, y + 18), footer, fill="black", font=font(22))
    return im


def text_box(lines: list[str], w: int = 620, size: int = 26, ruled: bool = False) -> Image.Image:
    h = 30 + 44 * len(lines)
    im = Image.new("RGB", (w, h), "white")
    d = ImageDraw.Draw(im)
    d.rectangle([0, 0, w - 1, h - 1], outline="black", width=3)
    for i, line in enumerate(lines):
        if ruled:
            d.line([8, 12 + 44 * i, w - 8, 12 + 44 * i], fill="black", width=2)
        d.text((16, 18 + 44 * i), line, fill="black", font=font(size))
    return im


def canvas(size=(1200, 900), seed: int = 1) -> Image.Image:
    rng = np.random.default_rng(seed)
    base = rng.integers(60, 180, size=3)
    arr = np.clip(base + rng.normal(0, 12, size=(size[1], size[0], 3)), 0, 255).astype(np.uint8)
    return Image.fromarray(arr)


def place(bg: Image.Image, panel: Image.Image, pos: tuple[int, int], angle: float = 0.0) -> Image.Image:
    if angle:
        mask = Image.new("L", panel.size, 255).rotate(angle, expand=True)
        panel = panel.rotate(angle, expand=True, resample=Image.Resampling.BICUBIC)
        bg.paste(panel, pos, mask)
    else:
        bg.paste(panel, pos)
    return bg


def perspective(panel: Image.Image) -> tuple[Image.Image, Image.Image]:
    w, h = panel.size
    dst = [(26, 12), (w - 10, 0), (w - 30, h - 8), (4, h)]
    a, b = [], []
    for (x, y), (u, v) in zip(dst, [(0, 0), (w, 0), (w, h), (0, h)]):
        a += [[x, y, 1, 0, 0, 0, -u * x, -u * y], [0, 0, 0, x, y, 1, -v * x, -v * y]]
        b += [u, v]
    coeffs = np.linalg.solve(np.array(a, float), np.array(b, float)).tolist()
    warped = panel.transform((w, h), Image.Transform.PERSPECTIVE, coeffs, Image.Resampling.BICUBIC, fillcolor=(255, 255, 255))
    mask = Image.new("L", (w, h), 0)
    ImageDraw.Draw(mask).polygon(dst, fill=255)
    return warped, mask


def write_manifest(tmp_path: Path, images: dict[str, Image.Image]) -> Path:
    items = []
    for name, im in images.items():
        b = io.BytesIO()
        im.save(b, format="PNG")
        (tmp_path / name).write_bytes(b.getvalue())
        items.append({"path": name, "product_id": "p1"})
    m = tmp_path / "m.json"
    m.write_text(json.dumps(items))
    return m


def run_one(tmp_path: Path, im: Image.Image, **kw):
    return run(write_manifest(tmp_path, {"a.png": im}), engine="tesseract", localize="opencv", **kw).images[0]


def trusted(panel) -> dict[str, float | None]:
    return {r.name: r.amount for r in panel.rows if r.status in ("present", "zero", "less_than")}


def assert_untrusted_provenance(img) -> None:
    assert img.verification is not None and img.verification.verified is False and img.verification.offer_link == "not_linked"
    assert all(r.source == "label_extraction" and r.verified is False for r in img.panel.rows)


# ---------------------------------------------------------------- unit level (no Tesseract)

def _parts(block: str):
    words = words_from_text(block)
    lines = cluster_lines(words)
    panel, sig = parse_panel(words, lines)
    return words, lines, panel, sig


@pytest.mark.parametrize("text,kind", [
    ("Supplement Facts", "supplement_facts"), ("Supp1ement Facls", "supplement_facts"), ("SupplementFacts", "supplement_facts"),
    ("Nutritoin Fact", "nutrition_facts"), ("Dietary Supplement", None), ("Supplement Facts are printed on the side of every bottle", None),
    ("Nutrition", None),
])
def test_tolerant_heading(text, kind):
    assert tolerant_heading([text]) == kind


def test_sparse_supplement_panel_is_likely_on_a_crop_but_not_by_the_whole_image_rule():
    block = "Supplement Facts\nServing Size: 2 Capsules\nAmount Per Serving %DV\nOrganic Reishi Extract 500 mg †\n† Daily Value not established."
    words, lines, panel, sig = _parts(block)
    assert classify(sig, len(words), 95.0).label == "uncertain"  # M20 whole-image thresholds unchanged
    cls, ev = classify_crop(sig, panel, [ln.text for ln in lines], words, 95.0, 0.0)
    assert cls.label == "likely_label" and cls.reasons == ["crop_heading_header_amount_row"]
    assert ev["amount_rows"] == 1 and ev["heading"] == "supplement_facts"


@pytest.mark.parametrize("block,label", [
    ("Organic Reishi Extract 500 mg\nBuy two get one free", "other"),  # no heading, no structure
    ("Supplement Facts\nOrganic Reishi Extract 500 mg", "uncertain"),  # heading + row but no serving/amount header
    ("Supplement Facts\nServing Size 2 Capsules\nOther ingredients: rice flour 200 mg", "uncertain"),  # ingredient line is no amount row
    ("Supplement Facts\nServing Size 2 Capsules\nFree from gluten 0 g", "uncertain"),  # allergen claim is no amount row
    ("Suggested use: take 2 capsules daily\n30 servings per container", "other"),
    ("600mg Organic Reishi\nFree from gluten 0g sugar\nNon-GMO", "other"),
    ("Item A 50 mg\nItem B 20 mg\nItem C 10 mg\nItem D 5 mg\nItem E 7 mg\nItem F 9 mg", "other"),  # abundant numbers, no heading
])
def test_crop_classifier_weak_and_negative_evidence(block, label):
    words, lines, panel, sig = _parts(block)
    cls, _ = classify_crop(sig, panel, [ln.text for ln in lines], words, 95.0, 0.0)
    assert cls.label == label


def test_abundant_recognised_rows_without_heading_or_header_are_not_likely_on_a_crop():
    block = "Calories 100\nTotal Fat 5 g 6%\nSodium 120 mg 5%\nTotal Carbohydrate 20 g 7%\nProtein 25 g 50%\nIron 3 mg 20%\n% Daily Value"
    words, lines, panel, sig = _parts(block)
    assert classify(sig, len(words), 95.0).label == "likely_label"  # the M20 rule alone would accept it
    cls, _ = classify_crop(sig, panel, [ln.text for ln in lines], words, 95.0, 0.0)
    assert cls.label != "likely_label"


def test_variant_quality_is_bounded_and_ignores_row_count():
    a = _parts("Supplement Facts\nServing Size 2 Capsules\nAmount Per Serving\nReishi Extract 500 mg")
    b = _parts("Supplement Facts\nServing Size 2 Capsules\nAmount Per Serving\n" + "\n".join(f"Extract {c} {i * 10} mg" for i, c in enumerate("ABCDEFGHIJK", 1)))
    qa = variant_quality(classify_crop(a[3], a[2], [ln.text for ln in a[1]], a[0], 95.0, 0)[1])
    qb = variant_quality(classify_crop(b[3], b[2], [ln.text for ln in b[1]], b[0], 95.0, 0)[1])
    assert qa == qb and 0.0 <= qa <= 10.0


def _run(block: str, index: int, quality: float | None = None, rules: float = 0.0) -> dict:
    words, lines, panel, sig = _parts(block)
    cls, ev = classify_crop(sig, panel, [ln.text for ln in lines], words, 95.0, rules)
    ocr = P.OcrResult(engine="tesseract", psm=6, word_count=len(words), truncated=False, mean_conf=95.0, source=None, words=words, lines=lines)
    return dict(index=index, transform="base", psm=6, extra=1.0, ocr=ocr, panel=panel, sig=sig, cls=cls, ev=ev, texts=[ln.text for ln in lines],
                quality=variant_quality(ev) if quality is None else quality, rules=rules)


def _ent(runs: list[dict]) -> dict:
    from value_scope.labels.models import Preprocessing
    pre = Preprocessing(steps=["grayscale"], exif_transpose_applied=False, original_size=(100, 100), processed_size=(100, 100), scale=1.0)
    return dict(runs=runs, cand=Candidate(0, 0, 100, 100, 0.5, "ruled"), cpre=pre, prov={"rotation_deg": 0.0, "warp": "none"})


HEAD = "Supplement Facts\nServing Size 2 Capsules\nServings Per Container 60\nAmount Per Serving\n"


def test_variant_disagreement_and_uncorroborated_rows_fail_closed():
    chosen = _run(HEAD + "Reishi Extract 500 mg\nCopper 18 mg\nZinc 10 mg", 0, quality=9.0)
    other = _run(HEAD + "Reishi Extract 500 mg\nCopper 0.18 mg", 1, quality=5.0)
    ent = _ent([chosen, other])
    P._finish_crop(ent)
    rows = {r.name: r for r in ent["panel"].rows}
    assert rows["Reishi Extract"].status == "present" and rows["Reishi Extract"].amount == 500
    assert rows["Copper"].status == "unparsed" and "ocr_variant_disagreement" in rows["Copper"].flags
    assert rows["Zinc"].status == "unparsed" and "ocr_variant_uncorroborated" in rows["Zinc"].flags
    assert ent["crop"].variants_tried == 2 and ent["crop"].psm == 6


def test_single_read_keeps_m21_behaviour():
    ent = _ent([_run(HEAD + "Reishi Extract 500 mg\nZinc 10 mg", 0)])
    P._finish_crop(ent)
    assert trusted(ent["panel"]) == {"Reishi Extract": 500.0, "Zinc": 10.0}


def test_servings_disagreement_and_directions_servings_are_gated():
    a = _run("Supplement Facts\nServing Size 2 Capsules\nServings Per Container 60\nAmount Per Serving\nReishi Extract 500 mg", 0, quality=9.0)
    b = _run("Supplement Facts\nServing Size 2 Capsules\nServings Per Container 80\nAmount Per Serving\nReishi Extract 500 mg", 1, quality=5.0)
    ent = _ent([a, b])
    P._finish_crop(ent)
    spc = ent["panel"].servings_per_container
    assert spc.value is None and "servings_variant_disagreement" in spc.flags and ent["panel"].container_amounts == []
    d = _run("Supplement Facts\nServing Size 2 Capsules\nTake 2 servings per day with water\nAmount Per Serving\nReishi Extract 500 mg", 0)
    ent = _ent([d])
    P._finish_crop(ent)
    spc = ent["panel"].servings_per_container
    assert spc is not None and spc.value is None and "servings_line_gated" in spc.flags


def test_single_per_container_column_is_gated_on_crops():
    r = _run(HEAD + "Reishi Extract 500 mg", 0)
    r["panel"].columns = [Column(basis="per_container", header_text="Per Container", x_center=300)]
    for row in r["panel"].rows:
        row.basis = "per_container"
    ent = _ent([r])
    P._finish_crop(ent)
    assert all(x.status == "unparsed" and "per_container_column_gated" in x.flags for x in r["panel"].rows)


def test_tie_selection_prefers_the_earlier_variant():
    a = _run(HEAD + "Reishi Extract 500 mg", 0, quality=7.0)
    b = _run(HEAD + "Reishi Extract 500 mg", 1, quality=7.0)
    b["transform"], b["psm"] = "otsu", 4
    ent = _ent([b, a])  # order of the list must not matter, only the variant index
    P._finish_crop(ent)
    assert ent["variant"] == "base" and ent["crop"].psm == 6


def test_variant_plan_is_bounded_and_deterministic():
    assert variant_plan(6, False) == [("base", 6), ("base", 4), ("base", 11), ("otsu", 6)]
    assert variant_plan(6, True)[-1] == ("upscale_2x", 6)
    assert variant_plan(4, False) == [("base", 4), ("base", 11), ("otsu", 4)]


# ---------------------------------------------------------------- end to end (real localize -> OCR -> classify -> parse)

@needs_tess
def test_sparse_supplement_facts_with_non_registry_ingredient(tmp_path):
    bg = place(canvas(seed=3), facts_panel(), (420, 260))
    img = run_one(tmp_path, bg)
    assert img.classification.label == "likely_label" and img.crop is not None
    assert img.classification.reasons == ["crop_heading_header_amount_row"]
    assert trusted(img.panel) == {"Organic Reishi Extract": 500.0}
    assert img.panel.servings_per_container.value == 60
    assert_untrusted_provenance(img)
    assert img.crop.variant is not None and img.crop.psm is not None and img.crop.transforms[0] == "crop"
    assert 1 <= img.ocr_calls <= P.DEFAULT_MAX_OCR_CALLS
    chosen = [c for c in img.candidates if c.chosen][0]
    assert chosen.ocr_calls >= 1 and chosen.evidence["amount_rows"] >= 1 and chosen.variant == img.crop.variant
    # the same image without localisation keeps the M20 whole-image rule: never likely for a 1-row panel
    none = run(write_manifest(tmp_path, {"a.png": bg}), engine="tesseract", localize="none").images[0]
    assert none.classification.label != "likely_label" and none.ocr_calls is None and none.candidates is None


@needs_tess
def test_large_bold_heading_is_recovered_by_a_crop_variant(tmp_path):
    # Tesseract psm 6 tends to drop a very large bold heading; psm 4/11 read it. Without variants the panel is not recognised.
    bg = place(canvas(seed=12), facts_panel(heading_px=60, bold=True), (380, 240))
    img = run_one(tmp_path, bg)
    assert img.classification.label == "likely_label" and img.crop is not None
    assert img.crop.psm != 6 and img.crop.variants_tried >= 2
    assert trusted(img.panel) == {"Organic Reishi Extract": 500.0}  # corroborated by another variant
    one = run_one(tmp_path, bg, max_variants=1)
    assert one.classification.label != "likely_label"


@needs_tess
def test_short_nutrition_facts_panel(tmp_path):
    p = facts_panel(heading="Nutrition Facts", header=("Serving size 1 bar (40g)",), rows=(("Calories", "190", ""), ("Protein", "20g", "40%")),
                    footer=None)
    img = run_one(tmp_path, place(canvas(seed=4), p, (300, 200)))
    assert img.classification.label == "likely_label"
    assert trusted(img.panel).get("Protein") == 20.0
    assert_untrusted_provenance(img)


@needs_tess
@pytest.mark.parametrize("variant", ["rotated", "perspective", "downscaled"])
def test_transformed_sparse_panels(tmp_path, variant):
    bg = canvas(seed=6)
    p = facts_panel(rows=(("Organic Reishi Extract", "500 mg", "†"), ("Vitamin C", "60 mg", "67%")))
    if variant == "rotated":
        place(bg, p, (360, 220), angle=4.0)
    elif variant == "perspective":
        warped, mask = perspective(p)
        bg.paste(warped, (360, 220), mask)
    else:
        p = p.resize((round(p.width * 0.7), round(p.height * 0.7)), Image.Resampling.LANCZOS)
        place(bg, p, (380, 260))
    img = run_one(tmp_path, bg)
    assert img.classification.label == "likely_label" and img.crop is not None
    got = trusted(img.panel)
    assert set(got.values()) <= {500.0, 60.0} and got  # nothing but the printed values, at least one row
    assert_untrusted_provenance(img)


@needs_tess
@pytest.mark.parametrize("lines,ruled", [
    (["600mg Organic Reishi Mushroom", "Free from gluten, soy and dairy", "Non-GMO  Vegan  2000 mg per day"], False),  # marketing
    (["Other ingredients: rice flour 200 mg,", "gelatin (capsule), magnesium stearate 5 mg."], False),  # ingredients only
    (["Suggested use: take 2 capsules daily with water.", "30 servings per container when used as directed.", "Keep out of reach of children."], True),
    (["Lot 120 mg", "Batch 60 mg", "Item 30 mg", "Code 15 mg", "Mix 10 g", "Part 5 g"], True),  # abundant numbers, no heading
])
def test_negative_regions_are_never_likely(tmp_path, lines, ruled):
    bg = place(canvas(seed=7), text_box(lines, ruled=ruled), (250, 300))
    img = run_one(tmp_path, bg)
    assert img.classification.label != "likely_label" and img.panel is None and not img.extra_panels
    assert all(c.classification != "likely_label" for c in img.candidates)


@needs_tess
def test_bottle_front_is_not_a_label(tmp_path):
    bg = canvas(seed=8)
    d = ImageDraw.Draw(bg)
    d.rounded_rectangle([380, 120, 820, 860], radius=40, fill=(250, 250, 245), outline="black", width=4)
    for i, (t, s) in enumerate([("REISHI", 64), ("Dietary Supplement", 34), ("500 mg per capsule", 30), ("60 Vegetable Capsules", 30)]):
        d.text((410, 220 + 110 * i), t, fill="black", font=font(s))
    img = run_one(tmp_path, bg)
    assert img.classification.label != "likely_label" and img.panel is None


@needs_tess
def test_truncated_serving_header_stays_uncertain(tmp_path):
    p = facts_panel(header=(), amount_header=False, footer=None)
    img = run_one(tmp_path, place(canvas(seed=9), p, (400, 300)))
    assert img.classification.label != "likely_label" and img.panel is None


@needs_tess
def test_competing_candidates_choose_the_facts_panel(tmp_path):
    bg = canvas(size=(1400, 900), seed=10)
    place(bg, text_box(["Compare 500 mg 300 mg", "Ours 500 mg 2x", "Theirs 250 mg 1x", "Price 20 g 30 g"], w=520, ruled=True), (40, 120))
    place(bg, facts_panel(), (700, 300))
    img = run_one(tmp_path, bg)
    assert img.classification.label == "likely_label" and img.crop is not None
    assert img.crop.box.left >= 600  # the facts panel, not the comparison table
    assert trusted(img.panel) == {"Organic Reishi Extract": 500.0}


@needs_tess
def test_multi_panel_image_keeps_panels_separate(tmp_path):
    bg = canvas(size=(1500, 800), seed=11)
    place(bg, facts_panel(), (40, 150))
    place(bg, facts_panel(rows=(("Organic Chaga Extract", "250 mg", "†"),)), (820, 150))
    img = run_one(tmp_path, bg, max_ocr_calls_per_image=20)
    assert img.classification.label == "likely_label"
    values = [trusted(img.panel)] + [trusted(e.panel) for e in img.extra_panels or []]
    assert {"Organic Reishi Extract": 500.0} in values or {"Organic Chaga Extract": 250.0} in values
    assert all(len(v) <= 1 for v in values)  # never merged
    assert all(e.verification.verified is False for e in img.extra_panels or [])


@needs_tess
def test_ocr_call_cap_is_enforced(tmp_path, monkeypatch):
    calls = []
    real = P.run_tesseract

    def counting(*a, **k):
        calls.append(k.get("psm"))
        return real(*a, **k)

    monkeypatch.setattr(P, "run_tesseract", counting)
    bg = place(canvas(seed=3), facts_panel(), (420, 260))
    img = run_one(tmp_path, bg, max_ocr_calls_per_image=3)
    assert len(calls) == img.ocr_calls <= 3
    assert sum(c.ocr_calls for c in img.candidates) == img.ocr_calls
    calls.clear()
    img1 = run_one(tmp_path, bg, max_ocr_calls_per_image=1)
    assert len(calls) == 1 and img1.ocr_calls == 1  # whole-image fallback only
    assert all(c.reason == "skipped_ocr_call_cap" for c in img1.candidates[1:] if c.reason.startswith("skipped_ocr"))
    calls.clear()
    run_one(tmp_path, bg, max_variants=1)
    assert set(calls) == {6}  # one variant per crop: the M21 pass only


@needs_tess
def test_end_to_end_is_deterministic(tmp_path):
    bg = place(canvas(seed=3), facts_panel(), (420, 260))
    m = write_manifest(tmp_path, {"a.png": bg})
    r1 = run(m, engine="tesseract", localize="opencv")
    r2 = run(m, engine="tesseract", localize="opencv")
    assert to_json(r1) == to_json(r2)
    doc = json.loads(to_json(r1))
    assert doc["parameters"]["max_ocr_calls_per_image"] == P.DEFAULT_MAX_OCR_CALLS and doc["images"][0]["ocr_calls"] >= 1


@needs_tess
def test_localize_none_output_has_no_m22_fields(tmp_path):
    bg = place(canvas(seed=3), facts_panel(), (420, 260))
    doc = json.loads(to_json(run(write_manifest(tmp_path, {"a.png": bg}), engine="tesseract", localize="none")))
    assert "max_ocr_calls_per_image" not in doc["parameters"] and "max_variants" not in doc["parameters"]
    assert not {"ocr_calls", "candidates", "crop", "extra_panels"} & set(doc["images"][0])


def test_cli_accepts_m22_flags():
    from value_scope.labels.__main__ import build_parser
    a = build_parser().parse_args(["--input", "x", "--output", "y", "--engine", "tesseract", "--max-ocr-calls-per-image", "5", "--max-variants", "2"])
    assert a.max_ocr_calls_per_image == 5 and a.max_variants == 2
    assert math.isfinite(P.DEFAULT_MAX_IMAGE_S)
