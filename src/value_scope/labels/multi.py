"""Multi-image: panels for one product are never merged; disagreeing facts are flagged as a conflict. Rows never cross products."""
from __future__ import annotations

from .models import Conflict, ConflictValue, ImageResult, ProductGroup, Row
from .names import squash


def _facts(img: ImageResult) -> dict[str, str]:
    p = img.panel
    out: dict[str, str] = {}
    if p is None:
        return out
    if p.servings_per_container is not None:
        sv = p.servings_per_container
        out["servings_per_container"] = "unreadable" if sv.value is None else f"{sv.value:g}"
    if p.serving_size is not None:
        s = p.serving_size
        out["serving_size"] = f"{s.household_text or ''}|{s.grams if s.grams is not None else ''}g|{s.ml if s.ml is not None else ''}ml"
    seen: dict[str, list[Row]] = {}
    for r in p.rows:
        if r.basis in ("per_serving", "per_container", "per_100g", "per_100ml") and r.status != "unparsed":
            seen.setdefault(f"{squash(r.name)}@{r.basis}", []).append(r)
    for k, rs in seen.items():
        out[f"nutrient:{k}"] = ";".join(sorted({f"{r.status}:{r.comparator or ''}{r.amount if r.amount is not None else ''}{r.unit or ''}/dv{r.dv_percent if r.dv_percent is not None else ''}" for r in rs}))
    return out


def group_products(images: list[ImageResult]) -> list[ProductGroup]:
    by_product: dict[str, list[ImageResult]] = {}
    for im in images:
        if im.product_id is not None and im.status == "ok":
            by_product.setdefault(im.product_id, []).append(im)
    groups: list[ProductGroup] = []
    for pid in sorted(by_product):
        ims = by_product[pid]
        panels = [i for i in ims if i.panel is not None and i.sha256]
        facts = {i.sha256: _facts(i) for i in panels if i.sha256}
        keys = sorted({k for f in facts.values() for k in f})
        conflicts: list[Conflict] = []
        for k in keys:
            vals = [(i, facts[i.sha256][k]) for i in panels if i.sha256 and k in facts[i.sha256]]
            if len({v for _, v in vals}) > 1:
                conflicts.append(Conflict(field=k, values=[ConflictValue(sha256=i.sha256 or "", path=i.path, value=v) for i, v in vals]))
        groups.append(ProductGroup(
            product_id=pid, offer_ids=sorted({i.offer_id for i in ims if i.offer_id}),
            panel_sha256s=sorted({i.sha256 for i in panels if i.sha256}), conflict=bool(conflicts), conflicts=conflicts,
        ))
    return groups
