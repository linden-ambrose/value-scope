"""Input stage: folder or manifest -> deterministic list of image entries with sha256; caps; per-image errors (never a crash)."""
from __future__ import annotations

import hashlib
import io
import json
from dataclasses import dataclass, field
from pathlib import Path

from PIL import Image

IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff", ".gif"}
SUPPORTED_FORMATS = {"PNG", "JPEG", "WEBP", "BMP", "TIFF"}

DEFAULT_MAX_IMAGES = 200
DEFAULT_MAX_PIXELS = 25_000_000
DEFAULT_MAX_BYTES = 20_000_000


class InputError(Exception):
    """Fatal input problem (bad folder/manifest): the CLI exits non-zero with the message."""


@dataclass
class Entry:
    path: str  # relative, posix, as given: never an absolute path
    abs_path: Path
    product_id: str | None = None
    offer_id: str | None = None
    data: bytes | None = None
    sha256: str | None = None
    error: tuple[str, str] | None = None
    width: int = 0
    height: int = 0
    fmt: str = ""
    extra: dict = field(default_factory=dict)


def _clean_id(v: object, what: str) -> str | None:
    if v is None:
        return None
    if not isinstance(v, str) or not v.strip() or len(v) > 200:
        raise InputError(f"manifest {what} must be a non-empty string of at most 200 characters")
    return v


def _shown_path(given: Path, root: Path) -> str:
    """Output path: as given relative to the manifest folder; an absolute path is made relative to it when inside, otherwise
    only its basename is emitted (the sha256 identifies the image). Never an absolute path."""
    if not given.is_absolute():
        return given.as_posix()
    try:
        return given.resolve().relative_to(root.resolve()).as_posix()
    except ValueError:
        return given.name


def list_entries(source: Path) -> list[Entry]:
    if source.is_dir():
        found = sorted(
            (p for p in source.rglob("*") if p.is_file() and p.suffix.lower() in IMAGE_EXTENSIONS),
            key=lambda p: p.relative_to(source).as_posix(),
        )
        return [Entry(path=p.relative_to(source).as_posix(), abs_path=p) for p in found]
    if source.is_file() and source.suffix.lower() == ".json":
        try:
            doc = json.loads(source.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise InputError(f"cannot read manifest {source.name}: {exc}") from exc
        items = doc.get("images") if isinstance(doc, dict) else doc
        if not isinstance(items, list):
            raise InputError('manifest must be a list or an object with an "images" list')
        out: list[Entry] = []
        for i, it in enumerate(items):
            if not isinstance(it, dict) or not isinstance(it.get("path"), str) or not it["path"]:
                raise InputError(f"manifest item {i} needs a string \"path\"")
            given = Path(it["path"])
            out.append(Entry(
                path=_shown_path(given, source.parent), abs_path=given if given.is_absolute() else source.parent / given,
                product_id=_clean_id(it.get("product_id"), "product_id"), offer_id=_clean_id(it.get("offer_id"), "offer_id"),
            ))
        out.sort(key=lambda e: (e.product_id or "", e.path))
        return out
    raise InputError(f"--input must be a folder or a .json manifest: {source.name}")


def load_entry(e: Entry, *, max_pixels: int, max_bytes: int) -> None:
    """Read bytes, hash, and validate the image header. Sets e.error instead of raising."""
    try:
        size = e.abs_path.stat().st_size
    except OSError:
        e.error = ("file_not_found", "image file cannot be read")
        return
    if size > max_bytes:
        e.error = ("file_too_large", f"{size} bytes exceeds the cap of {max_bytes}")
        return
    try:
        e.data = e.abs_path.read_bytes()
    except OSError:
        e.error = ("file_not_found", "image file cannot be read")
        return
    e.sha256 = hashlib.sha256(e.data).hexdigest()
    try:
        with Image.open(io.BytesIO(e.data)) as im:
            fmt = im.format or ""
            w, h = im.size
            if fmt not in SUPPORTED_FORMATS:
                e.error = ("unsupported_format", f"format {fmt or 'unknown'} is not supported")
                return
            if w * h > max_pixels:
                e.error = ("image_too_large", f"{w}x{h} pixels exceeds the cap of {max_pixels}")
                return
            im.verify()
            e.width, e.height, e.fmt = w, h, fmt
    except Exception:  # noqa: BLE001 - any decode failure (incl. decompression bomb) is a per-image error
        e.error = ("corrupt_image", "image cannot be decoded")
