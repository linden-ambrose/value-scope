"""Output contract (pydantic). Every extracted value is raw label data from source ``label_extraction`` and never verified."""
from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


class _M(BaseModel):
    model_config = ConfigDict(extra="forbid")


Basis = Literal["per_serving", "per_container", "per_100g", "per_100ml", "unknown"]
RowStatus = Literal["present", "zero", "less_than", "dv_only", "unparsed"]


class Word(_M):
    text: str
    left: int
    top: int
    width: int
    height: int
    conf: float = Field(description="OCR confidence 0-100 (engine-reported; not calibrated).")


class BBox(_M):
    left: int
    top: int
    width: int
    height: int


class Line(_M):
    index: int
    text: str
    bbox: BBox
    word_indices: list[int]
    mean_conf: float


class ImageInfo(_M):
    width: int
    height: int
    format: str


class Preprocessing(_M):
    steps: list[str]
    exif_transpose_applied: bool
    original_size: tuple[int, int]
    processed_size: tuple[int, int]
    scale: float


class OcrResult(_M):
    engine: Literal["tesseract", "fixture", "paddle"]
    psm: int | None
    word_count: int
    truncated: bool
    mean_conf: float | None
    source: str | None = Field(default=None, description="Fixture engine: which fixture file key matched (sha256 or filename).")
    words: list[Word]
    lines: list[Line]
    provenance: dict[str, str] | None = Field(default=None, description="M25 (paddle only): engine/model/version and word-box geometry (split_from_line = approximate).")


class Features(_M):
    has_heading: bool
    heading: Literal["nutrition_facts", "supplement_facts"] | None = Field(description="Which panel heading was recognised.")
    has_serving_size: bool
    has_servings_per_container: bool
    has_calories: bool
    has_daily_value_header: bool
    nutrient_row_matches: int
    word_count: int
    mean_conf: float | None


class Classification(_M):
    label: Literal["likely_label", "uncertain", "other"]
    score: int
    features: Features
    thresholds: dict[str, int]
    thresholds_calibrated: Literal[False] = False
    reasons: list[str]


class ServingsPerContainer(_M):
    raw_text: str
    value: float | None
    approximate: bool
    flags: list[str]


class ServingSize(_M):
    raw_text: str
    household_text: str | None
    grams: float | None
    ml: float | None
    approximate: bool
    flags: list[str]


class Column(_M):
    basis: Basis
    header_text: str
    x_center: int


class Row(_M):
    index: int
    line_index: int
    segment_index: int = Field(description="Horizontal segment (side-by-side panel/column) of the line, 0 = leftmost.")
    original_text: str
    name: str
    suggested_nutrient_id: str | None = Field(description="Hint only; canonical mapping happens in TypeScript normalizeDatum.")
    status: RowStatus
    amount: float | None
    amount_text: str | None
    comparator: Literal["<"] | None
    unit: str | None
    dv_percent: float | None = Field(description="Percent Daily Value as printed. Never a mass.")
    basis: Basis
    bbox: BBox
    flags: list[str]
    source: Literal["label_extraction"] = "label_extraction"
    verified: Literal[False] = False


class DerivedFrom(_M):
    servings_per_container: float
    per_serving_amount: float
    per_serving_row_index: int


class SegmentHeader(_M):
    segment_index: int
    servings_per_container: ServingsPerContainer | None
    serving_size: ServingSize | None
    flags: list[str] = Field(description="`no_own_header`: nothing printed in this segment; its rows are never derived per container.")


class IgnoredText(_M):
    line_index: int
    segment_index: int
    text: str
    reason: Literal["dv_footnote", "dv_reference_row"] = Field(
        description="Daily Value reference footnote (e.g. 'Calories: 2,000 2,500', 'Less than 65g 80g'): not a nutrient row.")


class ContainerAmount(_M):
    segment_index: int = 0
    name: str
    suggested_nutrient_id: str | None
    amount: float
    unit: str
    basis: Literal["per_container"] = "per_container"
    derived: bool
    approximate: bool
    derived_from: DerivedFrom | None
    source_row_index: int | None
    flags: list[str]
    source: Literal["label_extraction"] = "label_extraction"
    verified: Literal[False] = False


class Panel(_M):
    servings_per_container: ServingsPerContainer | None
    serving_size: ServingSize | None
    columns: list[Column]
    segment_boundaries: list[int] = Field(description="x positions where side-by-side panels/columns were split (empty: single panel).")
    segment_headers: list[SegmentHeader] = Field(
        description="Side-by-side only (else empty): the serving header printed in each segment. Top-level servings/serving_size are segment 0's.")
    rows: list[Row]
    ignored_text: list[IgnoredText]
    container_amounts: list[ContainerAmount]
    flags: list[str]


class Verification(_M):
    source: Literal["label_extraction"] = "label_extraction"
    verified: Literal[False] = False
    offer_link: Literal["not_linked"] = "not_linked"
    reason: str


class ErrorEntry(_M):
    code: str
    message: str


class CandidateInfo(_M):
    """M21: one localisation candidate (box in ORIGINAL pixel coordinates)."""
    box: BBox
    score: float
    method: str
    chosen: bool
    reason: str
    classification: Literal["likely_label", "uncertain", "other"] | None = None
    # M22: chosen OCR variant of this crop, the number of OCR calls spent on it, its bounded variant quality and crop evidence
    variant: str | None = None
    psm: int | None = None
    ocr_calls: int = 0
    quality: float | None = None
    evidence: dict[str, int | float | bool | str | None] | None = None


class CropInfo(_M):
    """M21: provenance of a crop. `box` is in original pixel coordinates; OCR/row boxes of a cropped panel are relative to the
    (warped/deskewed) crop, before the `scale` upscale is undone (i.e. in crop pixels)."""
    box: BBox
    method: str
    score: float
    rotation_deg: float
    warp: Literal["none", "perspective"]
    scale: float
    # M22: OCR variant provenance (transform of the preprocessed crop, Tesseract psm, ordered transforms applied, variants tried)
    variant: str | None = None
    psm: int | None = None
    transforms: list[str] | None = None
    variants_tried: int | None = None


class ExtraPanel(_M):
    """M21: an additional, non-overlapping likely label panel found in the same image (never merged with the main one)."""
    crop: CropInfo
    ocr: OcrResult
    classification: Classification
    panel: Panel
    verification: Verification


class ImageResult(_M):
    path: str
    sha256: str | None
    size_bytes: int | None
    product_id: str | None
    offer_id: str | None
    status: Literal["ok", "error", "duplicate"]
    duplicate_of: str | None
    error: ErrorEntry | None
    image: ImageInfo | None
    preprocessing: Preprocessing | None
    ocr: OcrResult | None
    classification: Classification | None
    panel: Panel | None
    verification: Verification | None
    candidates: list[CandidateInfo] | None = None  # M21: only present when a localizer ran
    crop: CropInfo | None = None  # M21: set when the chosen panel is a crop (not the whole image)
    extra_panels: list[ExtraPanel] | None = None  # M21
    ocr_calls: int | None = None  # M22: Tesseract/fixture OCR calls spent on this image (whole image + crop variants)
    hybrid: dict[str, Any] | None = None  # M26 (experimental): Tesseract-first hybrid trigger, Paddle reads, fallback and row provenance


class ConflictValue(_M):
    sha256: str
    path: str
    value: str


class Conflict(_M):
    field: str
    values: list[ConflictValue]


class ProductGroup(_M):
    product_id: str
    offer_ids: list[str]
    panel_sha256s: list[str]
    conflict: bool
    conflicts: list[Conflict]


class GlobalError(_M):
    path: str | None
    code: str
    message: str


class Report(_M):
    schema_version: str
    engine: Literal["tesseract", "fixture", "paddle"]
    parameters: dict[str, int | float | str | None]
    images: list[ImageResult]
    products: list[ProductGroup]
    errors: list[GlobalError]
    summary: dict[str, int]
    generated_at: str | None = None
