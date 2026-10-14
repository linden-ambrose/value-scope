"""Deterministic HEURISTIC classifier: weighted features (heading "Nutrition Facts"/"Supplement Facts", serving size, servings per
container, Calories, "% Daily Value", distinct recognised nutrient names with a value token) -> score -> likely_label / uncertain /
other. THRESHOLDS ARE UNCALIBRATED: they were set on synthetic fixtures and tuned in-sample on the 7 user-provided practice images
(not an independent estimate); the Overseer's held-out check scored 0/3. Not an accuracy claim
(see docs/m20-image-extraction.md)."""
from __future__ import annotations

from .models import Classification, Features
from .parse import Signals

THRESHOLDS = {"likely_label_min_score": 9, "likely_label_min_rows": 3, "uncertain_min_score": 4, "max_row_points": 6}
W = {"heading": 3, "serving_size": 2, "servings_per_container": 1, "calories": 2, "dv_header": 1}


def classify(sig: Signals, word_count: int, mean_conf: float | None) -> Classification:
    rows = sig.nutrient_row_matches
    score = (
        W["heading"] * sig.has_heading + W["serving_size"] * sig.has_serving_size
        + W["servings_per_container"] * sig.has_servings_per_container + W["calories"] * sig.has_calories
        + W["dv_header"] * sig.has_dv_header + min(rows, THRESHOLDS["max_row_points"])
    )
    reasons: list[str] = []
    if word_count == 0:
        label = "other"
        reasons.append("no_text")
    elif score >= THRESHOLDS["likely_label_min_score"] and rows >= THRESHOLDS["likely_label_min_rows"]:
        label = "likely_label"
        reasons.append("score_and_rows_above_threshold")
    elif score >= THRESHOLDS["uncertain_min_score"] or sig.has_heading:
        label = "uncertain"
        reasons.append("heading_without_enough_rows" if sig.has_heading and rows < THRESHOLDS["likely_label_min_rows"] else "score_below_likely_threshold")
    else:
        label = "other"
        reasons.append("too_few_label_features")
    return Classification(
        label=label, score=score, thresholds=dict(THRESHOLDS), reasons=reasons,
        features=Features(
            has_heading=sig.has_heading, heading=sig.heading, has_serving_size=sig.has_serving_size, has_servings_per_container=sig.has_servings_per_container,
            has_calories=sig.has_calories, has_daily_value_header=sig.has_dv_header, nutrient_row_matches=rows, word_count=word_count,
            mean_conf=mean_conf,
        ),
    )
