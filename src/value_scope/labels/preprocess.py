"""Preprocess (Pillow only): EXIF orientation, grayscale, autocontrast, bounded upscale. Nothing is guessed beyond that."""
from __future__ import annotations

import io

from PIL import Image, ImageOps

from .models import Preprocessing

TARGET_LONG_SIDE = 1600
MAX_UPSCALE = 3.0
MAX_PROCESSED_PIXELS = 12_000_000


def preprocess(data: bytes) -> tuple[Image.Image, Preprocessing]:
    with Image.open(io.BytesIO(data)) as src:
        src.load()
        oriented = ImageOps.exif_transpose(src)
        exif_applied = oriented is not src and src.getexif().get(0x0112, 1) != 1
        im = oriented.convert("L")
    original = im.size
    im = ImageOps.autocontrast(im)
    long_side = max(im.size)
    scale = 1.0
    if long_side < TARGET_LONG_SIDE:
        scale = min(MAX_UPSCALE, TARGET_LONG_SIDE / long_side)
        while im.size[0] * im.size[1] * scale * scale > MAX_PROCESSED_PIXELS and scale > 1.0:
            scale = max(1.0, scale - 0.25)
    if scale > 1.0:
        im = im.resize((round(im.size[0] * scale), round(im.size[1] * scale)), Image.Resampling.LANCZOS)
    steps = ["exif_transpose", "grayscale", "autocontrast"] + (["upscale"] if scale > 1.0 else [])
    return im, Preprocessing(
        steps=steps, exif_transpose_applied=bool(exif_applied), original_size=original, processed_size=im.size, scale=round(scale, 4)
    )
