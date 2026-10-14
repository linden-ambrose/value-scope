# M20: local Nutrition Facts image classification and extraction

Offline, deterministic, no network, no LLM or vision model. Python package `src/value_scope/labels/`. Plan and decisions:
`docs/m20-plan.md`. Every test and every sample below uses SYNTHETIC OCR word boxes (invented text on a grid). Real images are
never committed: a small real-image evaluation on user-provided photos (git-ignored) is summarised in "Real-image evaluation" below;
it is far too small to be an accuracy claim, and a held-out set is kept by the Overseer for independent checking.

## CLI

```
uv run python -m value_scope.labels --input <folder|manifest.json> --output out.json --engine {tesseract,fixture}
    [--fixture-dir DIR] [--max-images N] [--max-pixels N] [--max-bytes N] [--timeout-s S] [--max-total-s S]
    [--max-output-bytes N] [--psm N] [--generated-at STR]
```

- `--input`: a folder (searched recursively for png/jpg/jpeg/webp/bmp/tif/tiff/gif) or a manifest
  `[{"path": "a.png", "product_id": "p1", "offer_id": "o1"}, ...]` (or `{"images": [...]}`); manifest paths are relative to the manifest. Output `path` is the path as given relative to the input root; an absolute
  manifest path is made relative to the manifest folder when inside it, otherwise only its basename is emitted (the `sha256`
  identifies the image). An absolute path is never emitted.
- `--engine tesseract`: runs the `tesseract` CLI (TSV words with boxes and confidence, `--psm` explicit, default 6, per-image timeout).
  Detected with `shutil.which`; missing binary => exit 2 with a clear message. No Python OCR package is used.
- `--engine fixture`: reads recorded word boxes `{"words": [{"text","left","top","width","height","conf"}]}` from
  `--fixture-dir/<sha256>.json`, else `<relative path>.json` (only inside the fixture dir), else `<basename>.json`, else `<stem>.json`.
- Output is deterministic: sorted keys, sorted inputs, relative posix paths, no timestamp unless `--generated-at` is passed.
- Exit codes: 0 success (per-image problems are error entries inside the JSON), 2 bad arguments, unreadable manifest/folder or tesseract missing.
- Caps: `--max-images` (default 200; extra images are listed in `errors`), `--max-pixels` (25M), `--max-bytes` (20 MB per file),
  5000 words per image, `--timeout-s` (30, per image OCR), `--max-total-s` (600, wall clock for the whole run; later images become
  `total_time_exceeded` error entries and the per-image timeout never exceeds the time left), `--max-output-bytes` (100 MB; a larger
  output is not written and the CLI exits 2).

## Pipeline

1. Input: sha256 per image; identical bytes deduplicated within a product (`status: duplicate`, `duplicate_of`); corrupt, unsupported
   (non PNG/JPEG/WEBP/BMP/TIFF), oversized or missing files become per-image `error` entries.
2. Preprocess (Pillow): EXIF orientation, grayscale, autocontrast, upscale (long side to 1600 px, factor at most 3).
3. OCR adapter (tesseract or fixture). Word boxes are in oriented original-image pixels.
4. Classifier: features (heading "Nutrition Facts" or "Supplement Facts" with fuzzy match, recorded in `features.heading`; serving size, servings per container, Calories, "% Daily Value",
   count of distinct nutrient-row names) -> score -> `likely_label` / `uncertain` / `other`. **Thresholds are uncalibrated.**
   A panel is extracted only for `likely_label`; `uncertain` (e.g. a heading with unreadable text) and `other` carry no panel.
5. Parser: y-overlap line clustering, header recognisers, geometry-ordered rows `name amount unit %DV`, wrapped rows, `Includes 5g
   Added Sugars`, `<1g` / `Less than`, `mcg DFE/RAE`, dual columns (per serving / per container, labelled by header). OCR confusions
   (`O o -> 0`, `l I | -> 1`, `S -> 5`) are corrected only inside numeric tokens and flagged `ocr_numeric_fix`; names are never altered.
   Anything ambiguous keeps the raw text and a flag; nothing is guessed.
   Side-by-side panels/columns: BEFORE row parsing every line is split at panel boundaries. A boundary is an x position where, on
   at least 3 lines, a new nutrient name starts after a complete `name value` and is itself followed by a value (a repeated
   `Amount` column header also counts); printed rules (`|`) are dropped as separators but are not required. Each segment is parsed
   on its own (`segment_index`, per-segment column headers), so a name is never paired with an amount from another segment.
   Fail closed: a word straddling a boundary (`segment_straddle`), words overlapping in x (two printed lines merged by clustering,
   `overlapping_words`) or a second `name value` inside one segment without a supported boundary (`segment_ambiguous`) make the
   row `unparsed`. %DV printed left of the name (`0% Vitamin A`, `20% | Calcium`) is a `dv_only` row (`dv_left_of_name`); such a
   row followed by an amount is `unparsed` (`dv_position_ambiguous`).
   Numeric trust (heuristic, uncalibrated): a row is `present`/`zero`/`less_than` only when its number and unit tokens have OCR
   confidence >= 85 (`NUMBER_CONF_MIN`, else `low_confidence_number`), the unit is recognised, the amount is plausible for its basis
   (one nutrient cannot outweigh the printed serving mass, or 1000 g when none is printed; energy <= 10.8 kcal per serving gram or
   5000 kcal; `implausible`) and a printed %DV agrees with the amount within a factor of 3 of a US reference Daily Value (current or
   pre-2016; exact or unambiguous fuzzy name; `dv_amount_mismatch`). Otherwise the row is `unparsed` with `amount: null` and the raw
   `amount_text`; values are never corrected. US number format only: `1,200` is 1200; `1.200` (a European thousands group) and any
   decimal comma (`1,20`) are `unparsed` with `separator_ambiguous` (`0.420` stays 0.42: a group cannot start with 0).
   Several rows for one canonical nutrient (registry hint, else the squashed name, so `Total Sugars` = `Sugars`) in one segment and
   basis: different values => ALL `unparsed` (`duplicate_row_conflict`); identical values => the rows stay as extracted, flagged
   `duplicate_nutrient_row` (panel flag `duplicate_nutrient_rows`), and NO container amount is produced for that nutrient on either
   the derived or the explicit per-container path. True dual columns (per serving vs per container) are different bases, unaffected.
   Daily Value reference footnote: from the first footnote line of a segment downwards (`Your daily values may be higher or
   lower`, `Calories: 2,000 2,500`, `Percent Daily Values (DV) are based on ...`, `The % Daily Value (DV) tells you ...`) every
   line is `ignored_text` (`dv_footnote`), never a row; a row whose amounts are all reference intakes of the classic 2,000/2,500
   table and that has `Less than` or two amounts and no %DV (`Sodium Less than 2,400mg 2,400mg`, `Dietary Fiber 25g 30g`) is
   `ignored_text` (`dv_reference_row`) wherever it appears. A real `Zinc Less than 1mg` is still a `less_than` row.
   Side-by-side header: servings per container and serving size are parsed per segment (`segment_headers`); a row only uses its own
   segment's header (basis inference, plausibility, derivation). A segment with no header of its own is `no_own_header` and is never
   derived per container (panel flag `segment_header_missing`). A low-confidence %DV is flagged `dv_low_confidence` and nulled (a low-confidence
   dv-only row is `unparsed`). Header numbers (servings per container, serving g/ml) below the same confidence are
   null with `low_confidence_number`. Servings are kept as printed (`1.0` stays 1.0); `about`, `approx.`, `approximately`, `around`
   and `~` => approximate. A servings range (`2-3`, `2 - 3`, `2 to 3`, `2~3`, en dash) is `value: null` with `servings_range`; a count that is not ONE
   plain number (fraction `3 1/2`, `1/2`, `3 1 / 2`, `3½`; alternative `2 or 3`; several numbers `2 3`) is `value: null` with
   `servings_ambiguous`, in either order ("N servings per container" / "Servings per container N"). The approximate marker and
   `raw_text` are kept; nothing is derived per container. A bare `2-3 servings` line is read the same way.
   A single-line servings statement is recognised before column headers and does not become a column (a statement split across two OCR lines still can: see "Known open defects"): any line with a count word (`serving(s)`,
   `serv.`, `svg(s)`, `portion(s)`, also OCR-glued `4servings` / `servingsper`) not preceded by `per`, plus `per`/container word,
   in any order (`Servings: 4 per container`, `Per container: 4 servings`). No count => null + `servings_unparsed`. An approximate
   marker on either side counts (`8 servings per container about`). Servings flags (e.g. `ocr_numeric_fix`) are copied onto every
   derived container amount. Column headers: if a segment has several header lines and one has a basis the widest one lacks, the
   segment gets no columns, its rows are `unknown` + `column_header_conflict` (panel flag too) and nothing is explicit per container.
   Name keys drop a separator between a letter and a digit (`Vitamin B-6` = `Vitamin B6`, never `B12`).
   Household text keeps words that merely look like OCR digits (`1 log (40g)` => `1 log`, 40 g).
6. Derivation: per-container amounts come from an explicit per-container column (as printed, `derived: false`) or, when servings per
   container is printed and unambiguous, servings x per-serving amount (`derived: true`, `approximate: true` for "about N"). An
   explicit column wins (no double counting). %DV is never converted to mass; `<` and dv-only rows are never multiplied.
7. Verification gate: every row and container amount is `source: label_extraction`, `verified: false`; each panel's `verification`
   says `offer_link: "not_linked"`, and consumers must refuse per-package and per-price use unless independently linked (the
   TypeScript integration test applies such a consumer gate and asserts per-dollar is not computable). A manifest `offer_id` is the
   caller's assertion, not evidence.
8. Multi-image: panels of one `product_id` stay separate; disagreeing servings, serving size or nutrient values set `conflict: true`
   with the differing values. Rows never cross products. Images without `product_id` are not grouped.

Rows are RAW label data. `suggested_nutrient_id` is only a hint; the canonical mapping is the existing TypeScript `normalizeDatum`
(`worker/src/domain/measures.ts`), exercised by `worker/test/unit/measures/m20-label-extraction.test.ts` on
`worker/test/fixtures/m20-label-extraction.json` (the golden CLI output of `tests/fixtures/labels/golden`).

## Field description

Report: `schema_version` ("m20.1"), `engine`, `parameters` (caps), `images[]`, `products[]`, `errors[]` (global, e.g. `max_images_exceeded`),
`summary` (counts), optional `generated_at`.

Image result: `path` (relative), `sha256`, `size_bytes`, `product_id`, `offer_id`, `status` (`ok|error|duplicate`), `duplicate_of`,
`error {code,message}` (codes: `corrupt_image`, `unsupported_format`, `image_too_large`, `file_too_large`, `file_not_found`,
`fixture_not_found`, `fixture_invalid`, `ocr_timeout`, `ocr_failed`, `total_time_exceeded`), `image {width,height,format}`, `preprocessing {steps,
exif_transpose_applied, original_size, processed_size, scale}`, `ocr {engine, psm, word_count, truncated, mean_conf, source, words[],
lines[]}`, `classification`, `panel`, `verification`.

Classification: `label`, `score`, `features` (booleans, `heading` `nutrition_facts|supplement_facts|null`, `nutrient_row_matches` =
distinct recognised names with a value token, ignoring a Supplement Facts `(as ...)` source form, `word_count`, `mean_conf`), `thresholds`,
`thresholds_calibrated` (always false), `reasons`.

Panel: `servings_per_container {raw_text, value, approximate, flags}`, `serving_size {raw_text, household_text, grams, ml, approximate,
flags}`, `columns[] {basis, header_text, x_center}` (all segments, x order), `segment_boundaries[]` (x of side-by-side splits),
`segment_headers[] {segment_index, servings_per_container, serving_size, flags}` (side-by-side only; top-level servings and
serving size are segment 0's), `rows[]`, `ignored_text[] {line_index, segment_index, text, reason}`, `container_amounts[]`, `flags[]`
(`servings_conflict`, `serving_size_conflict`, `dual_column_unlabeled`, `duplicate_row_conflict`, `per_container_not_derivable`,
`side_by_side_segments`, `segment_header_missing`, `dv_footnote_ignored`, `container_amount_cross_segment_conflict`).
Panel flags also `duplicate_nutrient_rows`; row flag `duplicate_nutrient_row` (kept as extracted, never derived).
Servings flags add `servings_range`, `servings_ambiguous`, `separator_ambiguous`, `low_confidence_number`.

Row: `index`, `line_index`, `segment_index`, `original_text`, `name` (as printed, plus `DFE`/`RAE` qualifier), `suggested_nutrient_id`, `status`
(`present` value read; `zero` printed 0; `less_than` printed `<N`, amount null; `dv_only` only a percent; `unparsed`), `amount`,
`amount_text`, `comparator`, `unit` (`g mg mcg kcal ml iu`; `µg/μg/ug -> mcg`), `dv_percent` (separate from the mass, never converted),
`basis` (`per_serving|per_container|per_100g|per_100ml|unknown`), `bbox`, `flags`, `source`, `verified`.
Row flags: `ocr_numeric_fix`, `low_confidence_ocr` (conf < 50, uncalibrated), `separator_ambiguous`, `number_unparseable`, `unit_missing`,
`unit_unrecognized`, `unrecognized_nutrient_name`, `wrapped_row`, `column_ambiguous`, `dual_column_unlabeled`, `too_many_columns`,
`basis_inferred_from_serving_size` (single column with a printed serving size), `no_amount_found`, `trailing_text`,
`low_confidence_number`, `implausible`, `dv_amount_mismatch`, `dv_low_confidence`, `segment_straddle`, `overlapping_words`,
`segment_ambiguous`, `dv_left_of_name`, `dv_position_ambiguous` (`low_confidence_number`, `implausible`, `dv_amount_mismatch`,
`segment_straddle`, `overlapping_words`, `segment_ambiguous`, `dv_position_ambiguous`, `separator_ambiguous` and
`duplicate_row_conflict` always mean `unparsed`).
A nutrient that is not printed has NO row (missing); `0g` printed is `zero`.

Container amount: `segment_index` (derived per segment from that segment's own header; a nutrient that would get container amounts
in more than one segment is dropped from all of them, flag `container_amount_cross_segment_conflict`), `name`, `suggested_nutrient_id`, `amount`, `unit`, `basis` (`per_container`), `derived`, `approximate`, `derived_from
{servings_per_container, per_serving_amount, per_serving_row_index}`, `source_row_index`, `flags` (inherited OCR flags, `servings_approximate`,
`explicit_derived_disagree`), `source`, `verified`.

Product group: `product_id`, `offer_ids`, `panel_sha256s`, `conflict`, `conflicts[] {field, values[] {sha256,path,value}}`.

## JSON Schema (generated from the pydantic models)

```json
{
  "$defs": {
    "BBox": {
      "additionalProperties": false,
      "properties": {
        "height": {
          "title": "Height",
          "type": "integer"
        },
        "left": {
          "title": "Left",
          "type": "integer"
        },
        "top": {
          "title": "Top",
          "type": "integer"
        },
        "width": {
          "title": "Width",
          "type": "integer"
        }
      },
      "required": [
        "left",
        "top",
        "width",
        "height"
      ],
      "title": "BBox",
      "type": "object"
    },
    "Classification": {
      "additionalProperties": false,
      "properties": {
        "features": {
          "$ref": "#/$defs/Features"
        },
        "label": {
          "enum": [
            "likely_label",
            "uncertain",
            "other"
          ],
          "title": "Label",
          "type": "string"
        },
        "reasons": {
          "items": {
            "type": "string"
          },
          "title": "Reasons",
          "type": "array"
        },
        "score": {
          "title": "Score",
          "type": "integer"
        },
        "thresholds": {
          "additionalProperties": {
            "type": "integer"
          },
          "title": "Thresholds",
          "type": "object"
        },
        "thresholds_calibrated": {
          "const": false,
          "default": false,
          "title": "Thresholds Calibrated",
          "type": "boolean"
        }
      },
      "required": [
        "label",
        "score",
        "features",
        "thresholds",
        "reasons"
      ],
      "title": "Classification",
      "type": "object"
    },
    "Column": {
      "additionalProperties": false,
      "properties": {
        "basis": {
          "enum": [
            "per_serving",
            "per_container",
            "per_100g",
            "per_100ml",
            "unknown"
          ],
          "title": "Basis",
          "type": "string"
        },
        "header_text": {
          "title": "Header Text",
          "type": "string"
        },
        "x_center": {
          "title": "X Center",
          "type": "integer"
        }
      },
      "required": [
        "basis",
        "header_text",
        "x_center"
      ],
      "title": "Column",
      "type": "object"
    },
    "Conflict": {
      "additionalProperties": false,
      "properties": {
        "field": {
          "title": "Field",
          "type": "string"
        },
        "values": {
          "items": {
            "$ref": "#/$defs/ConflictValue"
          },
          "title": "Values",
          "type": "array"
        }
      },
      "required": [
        "field",
        "values"
      ],
      "title": "Conflict",
      "type": "object"
    },
    "ConflictValue": {
      "additionalProperties": false,
      "properties": {
        "path": {
          "title": "Path",
          "type": "string"
        },
        "sha256": {
          "title": "Sha256",
          "type": "string"
        },
        "value": {
          "title": "Value",
          "type": "string"
        }
      },
      "required": [
        "sha256",
        "path",
        "value"
      ],
      "title": "ConflictValue",
      "type": "object"
    },
    "ContainerAmount": {
      "additionalProperties": false,
      "properties": {
        "amount": {
          "title": "Amount",
          "type": "number"
        },
        "approximate": {
          "title": "Approximate",
          "type": "boolean"
        },
        "basis": {
          "const": "per_container",
          "default": "per_container",
          "title": "Basis",
          "type": "string"
        },
        "derived": {
          "title": "Derived",
          "type": "boolean"
        },
        "derived_from": {
          "anyOf": [
            {
              "$ref": "#/$defs/DerivedFrom"
            },
            {
              "type": "null"
            }
          ]
        },
        "flags": {
          "items": {
            "type": "string"
          },
          "title": "Flags",
          "type": "array"
        },
        "name": {
          "title": "Name",
          "type": "string"
        },
        "segment_index": {
          "default": 0,
          "title": "Segment Index",
          "type": "integer"
        },
        "source": {
          "const": "label_extraction",
          "default": "label_extraction",
          "title": "Source",
          "type": "string"
        },
        "source_row_index": {
          "anyOf": [
            {
              "type": "integer"
            },
            {
              "type": "null"
            }
          ],
          "title": "Source Row Index"
        },
        "suggested_nutrient_id": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "title": "Suggested Nutrient Id"
        },
        "unit": {
          "title": "Unit",
          "type": "string"
        },
        "verified": {
          "const": false,
          "default": false,
          "title": "Verified",
          "type": "boolean"
        }
      },
      "required": [
        "name",
        "suggested_nutrient_id",
        "amount",
        "unit",
        "derived",
        "approximate",
        "derived_from",
        "source_row_index",
        "flags"
      ],
      "title": "ContainerAmount",
      "type": "object"
    },
    "DerivedFrom": {
      "additionalProperties": false,
      "properties": {
        "per_serving_amount": {
          "title": "Per Serving Amount",
          "type": "number"
        },
        "per_serving_row_index": {
          "title": "Per Serving Row Index",
          "type": "integer"
        },
        "servings_per_container": {
          "title": "Servings Per Container",
          "type": "number"
        }
      },
      "required": [
        "servings_per_container",
        "per_serving_amount",
        "per_serving_row_index"
      ],
      "title": "DerivedFrom",
      "type": "object"
    },
    "ErrorEntry": {
      "additionalProperties": false,
      "properties": {
        "code": {
          "title": "Code",
          "type": "string"
        },
        "message": {
          "title": "Message",
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "title": "ErrorEntry",
      "type": "object"
    },
    "Features": {
      "additionalProperties": false,
      "properties": {
        "has_calories": {
          "title": "Has Calories",
          "type": "boolean"
        },
        "has_daily_value_header": {
          "title": "Has Daily Value Header",
          "type": "boolean"
        },
        "has_heading": {
          "title": "Has Heading",
          "type": "boolean"
        },
        "has_serving_size": {
          "title": "Has Serving Size",
          "type": "boolean"
        },
        "has_servings_per_container": {
          "title": "Has Servings Per Container",
          "type": "boolean"
        },
        "heading": {
          "anyOf": [
            {
              "enum": [
                "nutrition_facts",
                "supplement_facts"
              ],
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "description": "Which panel heading was recognised.",
          "title": "Heading"
        },
        "mean_conf": {
          "anyOf": [
            {
              "type": "number"
            },
            {
              "type": "null"
            }
          ],
          "title": "Mean Conf"
        },
        "nutrient_row_matches": {
          "title": "Nutrient Row Matches",
          "type": "integer"
        },
        "word_count": {
          "title": "Word Count",
          "type": "integer"
        }
      },
      "required": [
        "has_heading",
        "heading",
        "has_serving_size",
        "has_servings_per_container",
        "has_calories",
        "has_daily_value_header",
        "nutrient_row_matches",
        "word_count",
        "mean_conf"
      ],
      "title": "Features",
      "type": "object"
    },
    "GlobalError": {
      "additionalProperties": false,
      "properties": {
        "code": {
          "title": "Code",
          "type": "string"
        },
        "message": {
          "title": "Message",
          "type": "string"
        },
        "path": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "title": "Path"
        }
      },
      "required": [
        "path",
        "code",
        "message"
      ],
      "title": "GlobalError",
      "type": "object"
    },
    "IgnoredText": {
      "additionalProperties": false,
      "properties": {
        "line_index": {
          "title": "Line Index",
          "type": "integer"
        },
        "reason": {
          "description": "Daily Value reference footnote (e.g. 'Calories: 2,000 2,500', 'Less than 65g 80g'): not a nutrient row.",
          "enum": [
            "dv_footnote",
            "dv_reference_row"
          ],
          "title": "Reason",
          "type": "string"
        },
        "segment_index": {
          "title": "Segment Index",
          "type": "integer"
        },
        "text": {
          "title": "Text",
          "type": "string"
        }
      },
      "required": [
        "line_index",
        "segment_index",
        "text",
        "reason"
      ],
      "title": "IgnoredText",
      "type": "object"
    },
    "ImageInfo": {
      "additionalProperties": false,
      "properties": {
        "format": {
          "title": "Format",
          "type": "string"
        },
        "height": {
          "title": "Height",
          "type": "integer"
        },
        "width": {
          "title": "Width",
          "type": "integer"
        }
      },
      "required": [
        "width",
        "height",
        "format"
      ],
      "title": "ImageInfo",
      "type": "object"
    },
    "ImageResult": {
      "additionalProperties": false,
      "properties": {
        "classification": {
          "anyOf": [
            {
              "$ref": "#/$defs/Classification"
            },
            {
              "type": "null"
            }
          ]
        },
        "duplicate_of": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "title": "Duplicate Of"
        },
        "error": {
          "anyOf": [
            {
              "$ref": "#/$defs/ErrorEntry"
            },
            {
              "type": "null"
            }
          ]
        },
        "image": {
          "anyOf": [
            {
              "$ref": "#/$defs/ImageInfo"
            },
            {
              "type": "null"
            }
          ]
        },
        "ocr": {
          "anyOf": [
            {
              "$ref": "#/$defs/OcrResult"
            },
            {
              "type": "null"
            }
          ]
        },
        "offer_id": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "title": "Offer Id"
        },
        "panel": {
          "anyOf": [
            {
              "$ref": "#/$defs/Panel"
            },
            {
              "type": "null"
            }
          ]
        },
        "path": {
          "title": "Path",
          "type": "string"
        },
        "preprocessing": {
          "anyOf": [
            {
              "$ref": "#/$defs/Preprocessing"
            },
            {
              "type": "null"
            }
          ]
        },
        "product_id": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "title": "Product Id"
        },
        "sha256": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "title": "Sha256"
        },
        "size_bytes": {
          "anyOf": [
            {
              "type": "integer"
            },
            {
              "type": "null"
            }
          ],
          "title": "Size Bytes"
        },
        "status": {
          "enum": [
            "ok",
            "error",
            "duplicate"
          ],
          "title": "Status",
          "type": "string"
        },
        "verification": {
          "anyOf": [
            {
              "$ref": "#/$defs/Verification"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "path",
        "sha256",
        "size_bytes",
        "product_id",
        "offer_id",
        "status",
        "duplicate_of",
        "error",
        "image",
        "preprocessing",
        "ocr",
        "classification",
        "panel",
        "verification"
      ],
      "title": "ImageResult",
      "type": "object"
    },
    "Line": {
      "additionalProperties": false,
      "properties": {
        "bbox": {
          "$ref": "#/$defs/BBox"
        },
        "index": {
          "title": "Index",
          "type": "integer"
        },
        "mean_conf": {
          "title": "Mean Conf",
          "type": "number"
        },
        "text": {
          "title": "Text",
          "type": "string"
        },
        "word_indices": {
          "items": {
            "type": "integer"
          },
          "title": "Word Indices",
          "type": "array"
        }
      },
      "required": [
        "index",
        "text",
        "bbox",
        "word_indices",
        "mean_conf"
      ],
      "title": "Line",
      "type": "object"
    },
    "OcrResult": {
      "additionalProperties": false,
      "properties": {
        "engine": {
          "enum": [
            "tesseract",
            "fixture"
          ],
          "title": "Engine",
          "type": "string"
        },
        "lines": {
          "items": {
            "$ref": "#/$defs/Line"
          },
          "title": "Lines",
          "type": "array"
        },
        "mean_conf": {
          "anyOf": [
            {
              "type": "number"
            },
            {
              "type": "null"
            }
          ],
          "title": "Mean Conf"
        },
        "psm": {
          "anyOf": [
            {
              "type": "integer"
            },
            {
              "type": "null"
            }
          ],
          "title": "Psm"
        },
        "source": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "description": "Fixture engine: which fixture file key matched (sha256 or filename).",
          "title": "Source"
        },
        "truncated": {
          "title": "Truncated",
          "type": "boolean"
        },
        "word_count": {
          "title": "Word Count",
          "type": "integer"
        },
        "words": {
          "items": {
            "$ref": "#/$defs/Word"
          },
          "title": "Words",
          "type": "array"
        }
      },
      "required": [
        "engine",
        "psm",
        "word_count",
        "truncated",
        "mean_conf",
        "words",
        "lines"
      ],
      "title": "OcrResult",
      "type": "object"
    },
    "Panel": {
      "additionalProperties": false,
      "properties": {
        "columns": {
          "items": {
            "$ref": "#/$defs/Column"
          },
          "title": "Columns",
          "type": "array"
        },
        "container_amounts": {
          "items": {
            "$ref": "#/$defs/ContainerAmount"
          },
          "title": "Container Amounts",
          "type": "array"
        },
        "flags": {
          "items": {
            "type": "string"
          },
          "title": "Flags",
          "type": "array"
        },
        "ignored_text": {
          "items": {
            "$ref": "#/$defs/IgnoredText"
          },
          "title": "Ignored Text",
          "type": "array"
        },
        "rows": {
          "items": {
            "$ref": "#/$defs/Row"
          },
          "title": "Rows",
          "type": "array"
        },
        "segment_boundaries": {
          "description": "x positions where side-by-side panels/columns were split (empty: single panel).",
          "items": {
            "type": "integer"
          },
          "title": "Segment Boundaries",
          "type": "array"
        },
        "segment_headers": {
          "description": "Side-by-side only (else empty): the serving header printed in each segment. Top-level servings/serving_size are segment 0's.",
          "items": {
            "$ref": "#/$defs/SegmentHeader"
          },
          "title": "Segment Headers",
          "type": "array"
        },
        "serving_size": {
          "anyOf": [
            {
              "$ref": "#/$defs/ServingSize"
            },
            {
              "type": "null"
            }
          ]
        },
        "servings_per_container": {
          "anyOf": [
            {
              "$ref": "#/$defs/ServingsPerContainer"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "servings_per_container",
        "serving_size",
        "columns",
        "segment_boundaries",
        "segment_headers",
        "rows",
        "ignored_text",
        "container_amounts",
        "flags"
      ],
      "title": "Panel",
      "type": "object"
    },
    "Preprocessing": {
      "additionalProperties": false,
      "properties": {
        "exif_transpose_applied": {
          "title": "Exif Transpose Applied",
          "type": "boolean"
        },
        "original_size": {
          "maxItems": 2,
          "minItems": 2,
          "prefixItems": [
            {
              "type": "integer"
            },
            {
              "type": "integer"
            }
          ],
          "title": "Original Size",
          "type": "array"
        },
        "processed_size": {
          "maxItems": 2,
          "minItems": 2,
          "prefixItems": [
            {
              "type": "integer"
            },
            {
              "type": "integer"
            }
          ],
          "title": "Processed Size",
          "type": "array"
        },
        "scale": {
          "title": "Scale",
          "type": "number"
        },
        "steps": {
          "items": {
            "type": "string"
          },
          "title": "Steps",
          "type": "array"
        }
      },
      "required": [
        "steps",
        "exif_transpose_applied",
        "original_size",
        "processed_size",
        "scale"
      ],
      "title": "Preprocessing",
      "type": "object"
    },
    "ProductGroup": {
      "additionalProperties": false,
      "properties": {
        "conflict": {
          "title": "Conflict",
          "type": "boolean"
        },
        "conflicts": {
          "items": {
            "$ref": "#/$defs/Conflict"
          },
          "title": "Conflicts",
          "type": "array"
        },
        "offer_ids": {
          "items": {
            "type": "string"
          },
          "title": "Offer Ids",
          "type": "array"
        },
        "panel_sha256s": {
          "items": {
            "type": "string"
          },
          "title": "Panel Sha256S",
          "type": "array"
        },
        "product_id": {
          "title": "Product Id",
          "type": "string"
        }
      },
      "required": [
        "product_id",
        "offer_ids",
        "panel_sha256s",
        "conflict",
        "conflicts"
      ],
      "title": "ProductGroup",
      "type": "object"
    },
    "Row": {
      "additionalProperties": false,
      "properties": {
        "amount": {
          "anyOf": [
            {
              "type": "number"
            },
            {
              "type": "null"
            }
          ],
          "title": "Amount"
        },
        "amount_text": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "title": "Amount Text"
        },
        "basis": {
          "enum": [
            "per_serving",
            "per_container",
            "per_100g",
            "per_100ml",
            "unknown"
          ],
          "title": "Basis",
          "type": "string"
        },
        "bbox": {
          "$ref": "#/$defs/BBox"
        },
        "comparator": {
          "anyOf": [
            {
              "const": "<",
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "title": "Comparator"
        },
        "dv_percent": {
          "anyOf": [
            {
              "type": "number"
            },
            {
              "type": "null"
            }
          ],
          "description": "Percent Daily Value as printed. Never a mass.",
          "title": "Dv Percent"
        },
        "flags": {
          "items": {
            "type": "string"
          },
          "title": "Flags",
          "type": "array"
        },
        "index": {
          "title": "Index",
          "type": "integer"
        },
        "line_index": {
          "title": "Line Index",
          "type": "integer"
        },
        "name": {
          "title": "Name",
          "type": "string"
        },
        "original_text": {
          "title": "Original Text",
          "type": "string"
        },
        "segment_index": {
          "description": "Horizontal segment (side-by-side panel/column) of the line, 0 = leftmost.",
          "title": "Segment Index",
          "type": "integer"
        },
        "source": {
          "const": "label_extraction",
          "default": "label_extraction",
          "title": "Source",
          "type": "string"
        },
        "status": {
          "enum": [
            "present",
            "zero",
            "less_than",
            "dv_only",
            "unparsed"
          ],
          "title": "Status",
          "type": "string"
        },
        "suggested_nutrient_id": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "description": "Hint only; canonical mapping happens in TypeScript normalizeDatum.",
          "title": "Suggested Nutrient Id"
        },
        "unit": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "title": "Unit"
        },
        "verified": {
          "const": false,
          "default": false,
          "title": "Verified",
          "type": "boolean"
        }
      },
      "required": [
        "index",
        "line_index",
        "segment_index",
        "original_text",
        "name",
        "suggested_nutrient_id",
        "status",
        "amount",
        "amount_text",
        "comparator",
        "unit",
        "dv_percent",
        "basis",
        "bbox",
        "flags"
      ],
      "title": "Row",
      "type": "object"
    },
    "SegmentHeader": {
      "additionalProperties": false,
      "properties": {
        "flags": {
          "description": "`no_own_header`: nothing printed in this segment; its rows are never derived per container.",
          "items": {
            "type": "string"
          },
          "title": "Flags",
          "type": "array"
        },
        "segment_index": {
          "title": "Segment Index",
          "type": "integer"
        },
        "serving_size": {
          "anyOf": [
            {
              "$ref": "#/$defs/ServingSize"
            },
            {
              "type": "null"
            }
          ]
        },
        "servings_per_container": {
          "anyOf": [
            {
              "$ref": "#/$defs/ServingsPerContainer"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "segment_index",
        "servings_per_container",
        "serving_size",
        "flags"
      ],
      "title": "SegmentHeader",
      "type": "object"
    },
    "ServingSize": {
      "additionalProperties": false,
      "properties": {
        "approximate": {
          "title": "Approximate",
          "type": "boolean"
        },
        "flags": {
          "items": {
            "type": "string"
          },
          "title": "Flags",
          "type": "array"
        },
        "grams": {
          "anyOf": [
            {
              "type": "number"
            },
            {
              "type": "null"
            }
          ],
          "title": "Grams"
        },
        "household_text": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "title": "Household Text"
        },
        "ml": {
          "anyOf": [
            {
              "type": "number"
            },
            {
              "type": "null"
            }
          ],
          "title": "Ml"
        },
        "raw_text": {
          "title": "Raw Text",
          "type": "string"
        }
      },
      "required": [
        "raw_text",
        "household_text",
        "grams",
        "ml",
        "approximate",
        "flags"
      ],
      "title": "ServingSize",
      "type": "object"
    },
    "ServingsPerContainer": {
      "additionalProperties": false,
      "properties": {
        "approximate": {
          "title": "Approximate",
          "type": "boolean"
        },
        "flags": {
          "items": {
            "type": "string"
          },
          "title": "Flags",
          "type": "array"
        },
        "raw_text": {
          "title": "Raw Text",
          "type": "string"
        },
        "value": {
          "anyOf": [
            {
              "type": "number"
            },
            {
              "type": "null"
            }
          ],
          "title": "Value"
        }
      },
      "required": [
        "raw_text",
        "value",
        "approximate",
        "flags"
      ],
      "title": "ServingsPerContainer",
      "type": "object"
    },
    "Verification": {
      "additionalProperties": false,
      "properties": {
        "offer_link": {
          "const": "not_linked",
          "default": "not_linked",
          "title": "Offer Link",
          "type": "string"
        },
        "reason": {
          "title": "Reason",
          "type": "string"
        },
        "source": {
          "const": "label_extraction",
          "default": "label_extraction",
          "title": "Source",
          "type": "string"
        },
        "verified": {
          "const": false,
          "default": false,
          "title": "Verified",
          "type": "boolean"
        }
      },
      "required": [
        "reason"
      ],
      "title": "Verification",
      "type": "object"
    },
    "Word": {
      "additionalProperties": false,
      "properties": {
        "conf": {
          "description": "OCR confidence 0-100 (engine-reported; not calibrated).",
          "title": "Conf",
          "type": "number"
        },
        "height": {
          "title": "Height",
          "type": "integer"
        },
        "left": {
          "title": "Left",
          "type": "integer"
        },
        "text": {
          "title": "Text",
          "type": "string"
        },
        "top": {
          "title": "Top",
          "type": "integer"
        },
        "width": {
          "title": "Width",
          "type": "integer"
        }
      },
      "required": [
        "text",
        "left",
        "top",
        "width",
        "height",
        "conf"
      ],
      "title": "Word",
      "type": "object"
    }
  },
  "additionalProperties": false,
  "properties": {
    "engine": {
      "enum": [
        "tesseract",
        "fixture"
      ],
      "title": "Engine",
      "type": "string"
    },
    "errors": {
      "items": {
        "$ref": "#/$defs/GlobalError"
      },
      "title": "Errors",
      "type": "array"
    },
    "generated_at": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ],
      "default": null,
      "title": "Generated At"
    },
    "images": {
      "items": {
        "$ref": "#/$defs/ImageResult"
      },
      "title": "Images",
      "type": "array"
    },
    "parameters": {
      "additionalProperties": {
        "anyOf": [
          {
            "type": "integer"
          },
          {
            "type": "number"
          },
          {
            "type": "string"
          },
          {
            "type": "null"
          }
        ]
      },
      "title": "Parameters",
      "type": "object"
    },
    "products": {
      "items": {
        "$ref": "#/$defs/ProductGroup"
      },
      "title": "Products",
      "type": "array"
    },
    "schema_version": {
      "title": "Schema Version",
      "type": "string"
    },
    "summary": {
      "additionalProperties": {
        "type": "integer"
      },
      "title": "Summary",
      "type": "object"
    }
  },
  "required": [
    "schema_version",
    "engine",
    "parameters",
    "images",
    "products",
    "errors",
    "summary"
  ],
  "title": "Report",
  "type": "object"
}
```

## Output sample (fixture run, SYNTHETIC; arrays elided)

```json
{
  "engine": "fixture",
  "images": [
    "... other images elided ...",
    {
      "classification": {
        "features": {
          "has_calories": true,
          "has_daily_value_header": true,
          "has_heading": true,
          "has_serving_size": true,
          "has_servings_per_container": true,
          "heading": "nutrition_facts",
          "mean_conf": 95.0,
          "nutrient_row_matches": 12,
          "word_count": 58
        },
        "label": "likely_label",
        "reasons": [
          "score_and_rows_above_threshold"
        ],
        "score": 15,
        "thresholds": {
          "likely_label_min_rows": 3,
          "likely_label_min_score": 9,
          "max_row_points": 6,
          "uncertain_min_score": 4
        },
        "thresholds_calibrated": false
      },
      "duplicate_of": null,
      "error": null,
      "image": {
        "format": "PNG",
        "height": 16,
        "width": 16
      },
      "ocr": {
        "engine": "fixture",
        "lines": [
          {
            "bbox": {
              "height": 24,
              "left": 40,
              "top": 20,
              "width": 180
            },
            "index": 0,
            "mean_conf": 95.0,
            "text": "Nutrition Facts",
            "word_indices": [
              0,
              1
            ]
          },
          {
            "bbox": {
              "height": 24,
              "left": 40,
              "top": 60,
              "width": 360
            },
            "index": 1,
            "mean_conf": 95.0,
            "text": "About 2 servings per container",
            "word_indices": [
              2,
              3,
              4,
              5,
              6
            ]
          },
          "... elided ..."
        ],
        "mean_conf": 95.0,
        "psm": null,
        "source": "soup_single.png.json",
        "truncated": false,
        "word_count": 58,
        "words": [
          {
            "conf": 95.0,
            "height": 24,
            "left": 40,
            "text": "Nutrition",
            "top": 20,
            "width": 108
          },
          {
            "conf": 95.0,
            "height": 24,
            "left": 160,
            "text": "Facts",
            "top": 20,
            "width": 60
          },
          {
            "conf": 95.0,
            "height": 24,
            "left": 40,
            "text": "About",
            "top": 60,
            "width": 60
          },
          "... elided ..."
        ]
      },
      "offer_id": "offer-soup-1",
      "panel": {
        "columns": [
          {
            "basis": "per_serving",
            "header_text": "per serving",
            "x_center": 178
          }
        ],
        "container_amounts": [
          {
            "amount": 12.0,
            "approximate": true,
            "basis": "per_container",
            "derived": true,
            "derived_from": {
              "per_serving_amount": 6.0,
              "per_serving_row_index": 6,
              "servings_per_container": 2.0
            },
            "flags": [
              "servings_approximate"
            ],
            "name": "Protein",
            "segment_index": 0,
            "source": "label_extraction",
            "source_row_index": null,
            "suggested_nutrient_id": "protein",
            "unit": "g",
            "verified": false
          },
          {
            "amount": 20.0,
            "approximate": true,
            "basis": "per_container",
            "derived": true,
            "derived_from": {
              "per_serving_amount": 10.0,
              "per_serving_row_index": 10,
              "servings_per_container": 2.0
            },
            "flags": [
              "ocr_numeric_fix",
              "servings_approximate"
            ],
            "name": "Magnesium",
            "segment_index": 0,
            "source": "label_extraction",
            "source_row_index": null,
            "suggested_nutrient_id": "magnesium",
            "unit": "mg",
            "verified": false
          },
          "... elided ..."
        ],
        "flags": [],
        "ignored_text": [],
        "rows": [
          {
            "amount": 90.0,
            "amount_text": "90",
            "basis": "per_serving",
            "bbox": {
              "height": 24,
              "left": 40,
              "top": 180,
              "width": 300
            },
            "comparator": null,
            "dv_percent": null,
            "flags": [],
            "index": 0,
            "line_index": 4,
            "name": "Calories",
            "original_text": "Calories 90",
            "segment_index": 0,
            "source": "label_extraction",
            "status": "present",
            "suggested_nutrient_id": "energy",
            "unit": "kcal",
            "verified": false
          },
          {
            "amount": 6.0,
            "amount_text": "6",
            "basis": "per_serving",
            "bbox": {
              "height": 24,
              "left": 40,
              "top": 460,
              "width": 120
            },
            "comparator": null,
            "dv_percent": null,
            "flags": [],
            "index": 6,
            "line_index": 11,
            "name": "Protein",
            "original_text": "Protein 6g",
            "segment_index": 0,
            "source": "label_extraction",
            "status": "present",
            "suggested_nutrient_id": "protein",
            "unit": "g",
            "verified": false
          },
          {
            "amount": null,
            "amount_text": null,
            "basis": "per_serving",
            "bbox": {
              "height": 24,
              "left": 40,
              "top": 580,
              "width": 372
            },
            "comparator": null,
            "dv_percent": 20.0,
            "flags": [],
            "index": 9,
            "line_index": 14,
            "name": "Vitamin C",
            "original_text": "Vitamin C 20%",
            "segment_index": 0,
            "source": "label_extraction",
            "status": "dv_only",
            "suggested_nutrient_id": "vitamin_c",
            "unit": null,
            "verified": false
          },
          {
            "amount": 10.0,
            "amount_text": "l0",
            "basis": "per_serving",
            "bbox": {
              "height": 24,
              "left": 40,
              "top": 620,
              "width": 372
            },
            "comparator": null,
            "dv_percent": 2.0,
            "flags": [
              "ocr_numeric_fix"
            ],
            "index": 10,
            "line_index": 15,
            "name": "Magnesium",
            "original_text": "Magnesium l0mg 2%",
            "segment_index": 0,
            "source": "label_extraction",
            "status": "present",
            "suggested_nutrient_id": "magnesium",
            "unit": "mg",
            "verified": false
          },
          {
            "amount": null,
            "amount_text": "1",
            "basis": "per_serving",
            "bbox": {
              "height": 24,
              "left": 40,
              "top": 660,
              "width": 132
            },
            "comparator": "<",
            "dv_percent": null,
            "flags": [
              "unrecognized_nutrient_name"
            ],
            "index": 11,
            "line_index": 16,
            "name": "Omega-3",
            "original_text": "Omega-3 <1g",
            "segment_index": 0,
            "source": "label_extraction",
            "status": "less_than",
            "suggested_nutrient_id": null,
            "unit": "g",
            "verified": false
          },
          "... elided ..."
        ],
        "segment_boundaries": [],
        "segment_headers": [],
        "serving_size": {
          "approximate": false,
          "flags": [],
          "grams": null,
          "household_text": "1 cup",
          "ml": 240.0,
          "raw_text": "1 cup (240mL)"
        },
        "servings_per_container": {
          "approximate": true,
          "flags": [],
          "raw_text": "About 2 servings per container",
          "value": 2.0
        }
      },
      "path": "images/soup_single.png",
      "preprocessing": {
        "exif_transpose_applied": false,
        "original_size": [
          16,
          16
        ],
        "processed_size": [
          48,
          48
        ],
        "scale": 3.0,
        "steps": [
          "exif_transpose",
          "grayscale",
          "autocontrast",
          "upscale"
        ]
      },
      "product_id": "prod-soup",
      "sha256": "cfbf2e5772184f564e7c135a53aabfd64280bff0ea2d869570f2175d02ee32a4",
      "size_bytes": 85,
      "status": "ok",
      "verification": {
        "offer_link": "not_linked",
        "reason": "label_extraction data is never verified: nothing independently links this panel to the purchasable offer (variant, flavour, pack multiplier); consumers must refuse per-package and per-price use unless independently linked; the offer_id in the manifest is an assertion by the caller, not evidence",
        "source": "label_extraction",
        "verified": false
      }
    }
  ],
  "products": [
    {
      "conflict": true,
      "conflicts": [
        {
          "field": "nutrient:protein@per_serving",
          "values": [
            {
              "path": "images/soup_second.png",
              "sha256": "29c8bfd831cb1e30d5e443ab07bad50369ffa13759dd08598e48b2d991aac901",
              "value": "present:7.0g/dv"
            },
            {
              "path": "images/soup_single.png",
              "sha256": "cfbf2e5772184f564e7c135a53aabfd64280bff0ea2d869570f2175d02ee32a4",
              "value": "present:6.0g/dv"
            }
          ]
        },
        {
          "field": "servings_per_container",
          "values": [
            {
              "path": "images/soup_second.png",
              "sha256": "29c8bfd831cb1e30d5e443ab07bad50369ffa13759dd08598e48b2d991aac901",
              "value": "3"
            },
            {
              "path": "images/soup_single.png",
              "sha256": "cfbf2e5772184f564e7c135a53aabfd64280bff0ea2d869570f2175d02ee32a4",
              "value": "2"
            }
          ]
        }
      ],
      "offer_ids": [
        "offer-soup-1"
      ],
      "panel_sha256s": [
        "29c8bfd831cb1e30d5e443ab07bad50369ffa13759dd08598e48b2d991aac901",
        "cfbf2e5772184f564e7c135a53aabfd64280bff0ea2d869570f2175d02ee32a4"
      ],
      "product_id": "prod-soup"
    }
  ],
  "schema_version": "m20.1",
  "summary": {
    "duplicates": 1,
    "errors": 1,
    "images": 6,
    "likely_label": 3,
    "ok": 4,
    "other": 1,
    "product_conflicts": 1,
    "products": 2,
    "uncertain": 0
  }
}
```

## Limitations

- Real-image accuracy is NOT established: the evaluation below covers 3 label panels from 7 photos used during development, so it
  is not an independent measurement; the Overseer keeps a separate held-out set for that.
- PaddleOCR is not installable here (`paddlepaddle` wheels exist for cp39-cp313 only; the project needs Python >= 3.14), so no
  engine comparison was possible. Tesseract is optional (`sudo apt install tesseract-ocr`, run by the user); tests that need the
  binary are skipped when it is absent, and the smoke test asserts only that the pipeline runs.
- Numeric trust is HEURISTIC and uncalibrated: the 85 number-confidence cutoff, the factor-3 %DV agreement, the plausibility bounds
  and the 3-line boundary support were chosen conservatively on a handful of user-provided practice photos (not in the repository);
  they trade recall for fewer wrong values and are likely overfitted to those photos. Wrong `present` values remain possible:
  Tesseract confidence is not a probability, so a misread digit or a dropped decimal point can still score >= 85, and only the %DV
  and plausibility cross-checks can catch it, and only when a %DV or a serving mass is printed. A value with neither is trusted on
  confidence alone. A wrong name with a right-looking value (e.g. a merged line that happens to parse cleanly) is also possible.
- The DV footnote detection relies on known English phrases and the classic 2,000/2,500 table; an unfamiliar footnote wording is
  parsed as rows (then usually caught by `duplicate_row_conflict`, which fails closed).
- Side-by-side detection needs at least 3 lines with two `name value` pairs; a 1-2 row overlap is left `segment_ambiguous`
  (unparsed). Tilted photos where Tesseract merges two printed lines are flagged `overlapping_words` and not read.
- Classifier thresholds, the 50 low-confidence cutoff, the 20 % explicit-vs-derived tolerance and the preprocessing sizes are
  uncalibrated defaults.
- Per-container identity limitation: a panel photographed on a listing does not prove it describes the purchased variant or pack
  multiplier. The gate therefore always reports `offer_link: not_linked`, and all values stay `verified: false`; per-package or
  per-price use needs independent evidence M20 does not have.
- Derived per-container values multiply label-rounded per-serving amounts (rounded by the manufacturer), so they can be off by the rounding.
- US layout only: no multi-language panels, no vertical/linear layouts, no tabular side-by-side panels with more than two columns,
  no "as prepared" columns (kept as `unknown` basis). Registry aliases missing in TypeScript (`Total Carb.`, bare `Vitamin A`) stay unmapped there.

## Real-image evaluation (2026-10-14; counts only, no image content in the repository)
Inputs: 7 user-provided product images in the git-ignored `practice-images/` folder (3 products: 6 Amazon product photos
at 522-1500 px and 1 browser screenshot). Engine: Tesseract 5.3.4 (eng), CPU, `--psm 6`. Ground truth: read from the
images by the Overseer for evaluation only. PaddleOCR comparison: not possible (no Python 3.14 wheels).

| Metric | Result (denominator) |
|---|---|
| Label detection | 3 of 3 panels found, 0 false positives, 4 of 4 non-labels rejected (before fix cycle 1: 2 of 3; "Supplement Facts" was missed) |
| Servings per container | 3 of 3 correct (incl. "About" => approximate; one panel prints none => null) |
| Serving size household text | 3 of 3; metric grams 1 of 2 (one withheld: low OCR confidence) |
| Printed nutrient rows recovered with a trusted status (`present`/`zero`/`dv_only`) | 17 of 66 (single-column web panel 12/13; two-panel supplement labels 4/31 and 1/22) |
| Trusted rows with a WRONG value | 0 (before fix cycle 1: about 12 on the two-panel label, from merged panels and lost decimals) |
| Verified rows | 0 (by design: `label_extraction` is never verified) |

Caveats: the confidence cutoff (85), %DV agreement factor (3) and panel-split rule were tuned on these same 7 images, so
these numbers are optimistic and NOT a calibrated accuracy estimate; recall on low-resolution two-panel labels is poor
(most rows `unparsed`); a high-confidence misread on a row with no printed %DV can still be trusted. A listing-rendered
panel showed "1.0 servings per container" for a multi-serving tub, which is why per-container totals stay `derived`,
unverified and `not_linked` to any offer.

### Held-out evaluation (2026-10-14, after fix cycle 2; counts only)
The user added 11 more images (3 further products). They were kept HELD OUT: the developer never opened them and no
threshold was changed after they arrived. Ground truth read by the Overseer: 3 label panels (2 "Supplement Facts",
1 "Nutrition Facts"; 1500 px product photos in which the panel is only part of the image), 8 non-labels.

| Metric | Result (denominator) |
|---|---|
| Panels classified `likely_label` | 0 of 3 (2 `uncertain`, kept for review without rows; 1 `other`) |
| Non-labels rejected | 8 of 8 (no false positive) |
| Trusted nutrient rows | 0 of 16 printed rows (no panel was extracted) |
| Trusted rows with a wrong value | 0 |

Cause: whole-image Tesseract (`--psm 6`) read only 24-68 words per image and missed the panel headings; the pipeline has
no panel-region detection/cropping step. Conclusion: on unseen real product photos the pipeline currently fails SAFE
(no invented values) but its extraction recall is effectively zero; the 7-image results above do not generalise.
Panel localisation (crop, then OCR) is the main gap for a future milestone.

## Known open defects (unresolved at the end of M20; final Opus QA FAIL)
- H1 (high): a servings statement split across two OCR lines ("4 servings" / "per container", "Servings" / "per container 4")
  can still become an explicit, unflagged per_container column, so per-serving values are emitted as per-container amounts.
- M1 (medium): unanchored "per" lets directions or marketing lines ("take 1 serving per day", "Supports 1 serving of ...")
  be read as an exact servings count; when the real servings line is missing, per-serving amounts are relabelled as
  per-container totals without a flag.
- Lows: "4 approx." fails closed and "(about)" is not read as approximate; servings and serving size on one OCR line lose
  the servings count.
All extracted values remain `label_extraction`, `verified: false`, `offer_link: not_linked`; per-container amounts must
not be used for per-package or per-price metrics.
