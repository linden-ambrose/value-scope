"""Per-container amounts. Only (a) an explicit per-container column, or (b) servings-per-container x per-serving amount when the
servings count is printed and unambiguous (``derived``; ``approximate`` for "about N"). %DV is never converted to mass."""
from __future__ import annotations

from .models import ContainerAmount, DerivedFrom, Panel, Row, ServingsPerContainer
from .names import nutrient_key

TOLERANCE = 0.2  # uncalibrated: relative disagreement between explicit and derived per-container amounts


BLOCKING = ("duplicate_row_conflict", "duplicate_nutrient_row")


def _usable(r: Row) -> bool:
    """A row that may feed a container amount: a read value, and not one of several rows for the same nutrient."""
    return r.status in ("present", "zero") and r.amount is not None and r.unit is not None and not any(f in r.flags for f in BLOCKING)


def _segment_header(panel: Panel, seg: int) -> tuple[ServingsPerContainer | None, bool]:
    """(servings header of this segment, has an own header). Single panel: the panel header is segment 0's."""
    if not panel.segment_headers:
        return panel.servings_per_container, True
    for h in panel.segment_headers:
        if h.segment_index == seg:
            return h.servings_per_container, "no_own_header" not in h.flags
    return None, False


def _derive_segment(panel: Panel, seg: int) -> list[ContainerAmount]:
    out: list[ContainerAmount] = []
    rows = [r for r in panel.rows if r.segment_index == seg]
    sv, own = _segment_header(panel, seg)
    servings = sv.value if own and sv is not None and sv.value is not None and sv.value > 0 else None
    explicit: dict[str, Row] = {}
    for r in rows:
        if r.basis == "per_container" and _usable(r):
            explicit[nutrient_key(r.name, r.suggested_nutrient_id)] = r
            out.append(ContainerAmount(
                segment_index=seg, name=r.name, suggested_nutrient_id=r.suggested_nutrient_id, amount=float(r.amount or 0.0), unit=r.unit or "",
                derived=False, approximate=False, derived_from=None, source_row_index=r.index, flags=sorted(set(r.flags)),
            ))
    for r in rows:
        if r.basis != "per_serving" or not _usable(r) or servings is None:
            continue
        key = nutrient_key(r.name, r.suggested_nutrient_id)
        amount = round((r.amount or 0.0) * servings, 6)
        flags = {f for f in r.flags if f in ("ocr_numeric_fix", "low_confidence_ocr", "basis_inferred_from_serving_size")}
        if sv is not None and sv.approximate:
            flags.add("servings_approximate")
        if sv is not None:
            flags.update(sv.flags)  # e.g. an OCR-fixed servings count ("l2") taints every derived amount
        if key in explicit:
            e = explicit[key]
            if e.unit == r.unit and e.amount is not None and amount > 0 and abs(e.amount - amount) / amount > TOLERANCE:
                for c in out:
                    if c.source_row_index == e.index:
                        c.flags = sorted(set(c.flags) | {"explicit_derived_disagree"})
            continue  # explicit column wins: no second (double-counted) container amount
        out.append(ContainerAmount(
            segment_index=seg, name=r.name, suggested_nutrient_id=r.suggested_nutrient_id, amount=amount, unit=r.unit or "", derived=True,
            approximate=bool(sv and sv.approximate), derived_from=DerivedFrom(servings_per_container=servings, per_serving_amount=float(r.amount or 0.0), per_serving_row_index=r.index),
            source_row_index=None, flags=sorted(flags),
        ))
    return out


def derive_container_amounts(panel: Panel) -> tuple[list[ContainerAmount], bool]:
    """Per segment, each with its OWN header only. A nutrient that would get container amounts in more than one segment is dropped
    from all of them (never duplicated across side-by-side panels). Returns (amounts, cross-segment conflict seen)."""
    segs = sorted({r.segment_index for r in panel.rows})
    per = {g: _derive_segment(panel, g) for g in segs}
    owners: dict[str, set[int]] = {}
    for g, cs in per.items():
        for c in cs:
            owners.setdefault(nutrient_key(c.name, c.suggested_nutrient_id), set()).add(g)
    clash = {k for k, gs in owners.items() if len(gs) > 1}
    return [c for g in segs for c in per[g] if nutrient_key(c.name, c.suggested_nutrient_id) not in clash], bool(clash)


def apply_derivation(panel: Panel) -> None:
    panel.container_amounts, clash = derive_container_amounts(panel)
    extra = {"container_amount_cross_segment_conflict"} if clash else set()
    if panel.rows and not panel.container_amounts:
        extra.add("per_container_not_derivable")
    panel.flags = sorted(set(panel.flags) | extra)
