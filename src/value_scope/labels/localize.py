"""Panel localisation (M21): propose candidate boxes for a Nutrition/Supplement Facts panel inside a product photo.

Pure geometry/OpenCV heuristics, no models, no network. Boxes are always in ORIGINAL (EXIF-oriented) pixel coordinates.
Candidates are only proposals: the pipeline OCRs each crop and the existing classifier decides. The whole image is always
kept as a separate fallback by the pipeline, so localisation can only add recall."""
from __future__ import annotations

import io
import math
from dataclasses import dataclass, field
from typing import Protocol

import cv2
import numpy as np
from PIL import Image, ImageOps

DEFAULT_MAX_CANDIDATES = 6
PAD_FRACTION = 0.04
MAX_WORK_SIDE = 1400  # candidate search runs on a downscaled copy; boxes are mapped back
MAX_DESKEW_DEG = 10.0
MIN_DESKEW_DEG = 0.7


@dataclass
class Candidate:
    x: int
    y: int
    w: int
    h: int
    score: float
    method: str
    features: dict[str, float] = field(default_factory=dict)
    quad: list[tuple[float, float]] | None = None  # 4 corners (tl,tr,br,bl) in original coords, contour method only
    angle: float | None = None  # minAreaRect tilt in degrees, contour method only

    @property
    def box(self) -> tuple[int, int, int, int]:
        return (self.x, self.y, self.w, self.h)


class Localizer(Protocol):
    name: str

    def candidates(self, image: Image.Image, max_candidates: int = DEFAULT_MAX_CANDIDATES) -> list[Candidate]: ...


def load_oriented(data: bytes) -> Image.Image:
    """Decoded image, EXIF-oriented, RGB (the coordinate system for every box)."""
    with Image.open(io.BytesIO(data)) as src:
        src.load()
        return ImageOps.exif_transpose(src).convert("RGB")


def iou(a: tuple[int, int, int, int], b: tuple[int, int, int, int]) -> float:
    ax2, ay2, bx2, by2 = a[0] + a[2], a[1] + a[3], b[0] + b[2], b[1] + b[3]
    iw, ih = min(ax2, bx2) - max(a[0], b[0]), min(ay2, by2) - max(a[1], b[1])
    if iw <= 0 or ih <= 0:
        return 0.0
    inter = iw * ih
    return inter / (a[2] * a[3] + b[2] * b[3] - inter)


class NoneLocalizer:
    name = "none"

    def candidates(self, image: Image.Image, max_candidates: int = DEFAULT_MAX_CANDIDATES) -> list[Candidate]:
        return []  # the whole-image fallback is added by the pipeline


# ruled-line clusters start at the first rule, below the "Supplement/Nutrition Facts" heading, so they get extra top padding
RULED_PAD = (PAD_FRACTION, 0.30, PAD_FRACTION, 0.10)  # left, top, right, bottom as fractions of the box size


def _clamp_pad(x: float, y: float, w: float, h: float, W: int, H: int, pad: tuple[float, float, float, float] = (PAD_FRACTION,) * 4) -> tuple[int, int, int, int]:
    x0, y0 = max(0, int(math.floor(x - w * pad[0]))), max(0, int(math.floor(y - h * pad[1])))
    x1, y1 = min(W, int(math.ceil(x + w + w * pad[2]))), min(H, int(math.ceil(y + h + h * pad[3])))
    return x0, y0, max(1, x1 - x0), max(1, y1 - y0)


def _horizontal_lines(binary: np.ndarray, min_len: int) -> np.ndarray:
    return cv2.morphologyEx(binary, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_RECT, (min_len, 1)))


def _stats(binary: np.ndarray, lines: np.ndarray, x: int, y: int, w: int, h: int) -> dict[str, float]:
    roi, lroi = binary[y:y + h, x:x + w], lines[y:y + h, x:x + w]
    area = float(max(1, w * h))
    n_rules = 0
    if lroi.size:
        rows = (lroi > 0).sum(axis=1) > 0.6 * w
        # count separate rule bands (consecutive rows collapse into one)
        n_rules = int(np.count_nonzero(np.diff(np.concatenate(([0], rows.astype(np.int8)))) == 1))
    return {"ink": round(float((roi > 0).sum()) / area, 3), "rules": float(n_rules), "aspect": round(h / max(1, w), 2)}


def _panel_score(f: dict[str, float], area_frac: float) -> float:
    ink = f["ink"]
    ink_s = 1.0 - min(1.0, abs(ink - 0.17) / 0.17)  # facts panels are dense dark-on-light text, roughly 10-25 % ink
    rules_s = min(1.0, f["rules"] / 8.0)
    asp = f["aspect"]
    asp_s = 1.0 if 0.8 <= asp <= 2.6 else (0.5 if 0.5 <= asp <= 3.5 else 0.15)
    size_s = 1.0 if 0.03 <= area_frac <= 0.6 else 0.4
    return round(0.3 * ink_s + 0.4 * rules_s + 0.15 * asp_s + 0.15 * size_s, 4)


class OpenCvLocalizer:
    name = "opencv"

    def candidates(self, image: Image.Image, max_candidates: int = DEFAULT_MAX_CANDIDATES) -> list[Candidate]:
        W, H = image.size
        if W < 60 or H < 60:
            return []
        gray_full = np.asarray(image.convert("L"))
        k = min(1.0, MAX_WORK_SIDE / max(W, H))
        gray = cv2.resize(gray_full, (max(1, round(W * k)), max(1, round(H * k))), interpolation=cv2.INTER_AREA) if k < 1.0 else gray_full
        h0, w0 = gray.shape
        norm = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8)).apply(gray)
        norm = cv2.GaussianBlur(norm, (3, 3), 0)
        binary = cv2.adaptiveThreshold(norm, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY_INV, 31, 12)
        min_rule = max(25, int(0.06 * min(w0, h0)))
        lines = _horizontal_lines(binary, min_rule)

        raw: list[Candidate] = []
        raw += self._contours(norm, binary, w0, h0)
        raw += self._ruled(binary, lines, w0, h0)
        raw += self._text_density(norm, binary, lines, w0, h0)

        # dedupe by IoU keeping the higher score, then map to original coordinates and pad
        raw.sort(key=lambda c: (-c.score, c.method, c.x, c.y, c.w, c.h))
        kept: list[Candidate] = []
        for c in raw:
            if all(iou(c.box, o.box) < 0.55 for o in kept):
                kept.append(c)
        out: list[Candidate] = []
        for c in kept[:max_candidates]:
            x, y, w, h = _clamp_pad(c.x / k, c.y / k, c.w / k, c.h / k, W, H, RULED_PAD if c.method == "ruled" else (PAD_FRACTION,) * 4)
            quad = [(round(px / k, 1), round(py / k, 1)) for px, py in c.quad] if c.quad else None
            out.append(Candidate(x, y, w, h, c.score, c.method, c.features, quad, c.angle))
        return out

    # -- (a) contours of large rectangular, ruled regions
    def _contours(self, norm: np.ndarray, binary: np.ndarray, w0: int, h0: int) -> list[Candidate]:
        closed = cv2.morphologyEx(binary, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_RECT, (7, 7)))
        edges = cv2.Canny(cv2.GaussianBlur(norm, (5, 5), 0), 90, 200)
        edges = cv2.dilate(edges, np.ones((3, 3), np.uint8))
        merged = cv2.bitwise_or(closed, edges)
        merged = cv2.morphologyEx(merged, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_RECT, (25, 25)))
        cnts, _ = cv2.findContours(merged, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        # bright/uniform panel regions (white label on a darker or coloured background), eroded so touching text does not bridge them
        _, bright = cv2.threshold(cv2.GaussianBlur(norm, (9, 9), 0), 0, 255, cv2.THRESH_BINARY | cv2.THRESH_OTSU)
        bright = cv2.morphologyEx(bright, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_RECT, (15, 15)))
        bright = cv2.morphologyEx(bright, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_RECT, (9, 9)))
        bc, _ = cv2.findContours(bright, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        cnts = list(cnts) + list(bc)
        lines = _horizontal_lines(binary, max(25, int(0.06 * min(w0, h0))))
        out: list[Candidate] = []
        for c in sorted(cnts, key=cv2.contourArea, reverse=True)[:12]:
            x, y, w, h = cv2.boundingRect(c)
            frac = w * h / float(w0 * h0)
            if frac < 0.02 or frac > 0.85 or w < 60 or h < 80:
                continue
            rect_fill = cv2.contourArea(c) / float(w * h)
            if rect_fill < 0.6:
                continue
            f = _stats(binary, lines, x, y, w, h)
            f["rect_fill"] = round(rect_fill, 3)
            score = _panel_score(f, frac) * (0.6 + 0.4 * rect_fill) * 0.95
            quad, angle = None, None
            peri = cv2.arcLength(c, True)
            approx = cv2.approxPolyDP(c, 0.02 * peri, True)
            if len(approx) == 4 and cv2.isContourConvex(approx):
                quad = _order_quad(approx.reshape(4, 2).astype(float))
            (_, _), (rw, rh), ang = cv2.minAreaRect(c)
            ang = ((ang + 45) % 90) - 45  # tilt relative to the nearest axis
            if rw * rh > 0.8 * w * h * 0.5 and rect_fill > 0.8:
                angle = float(ang)
            out.append(Candidate(x, y, w, h, round(score, 4), "contour", f, quad, angle))
        return out

    # -- long horizontal rules (typical of facts panels), clustered by horizontal overlap and vertical proximity
    def _ruled(self, binary: np.ndarray, lines: np.ndarray, w0: int, h0: int) -> list[Candidate]:
        # rule rows of one panel sit closer than ~4 % of the image height; dilating vertically joins them into one blob
        joined = cv2.dilate(lines, cv2.getStructuringElement(cv2.MORPH_RECT, (1, max(3, int(0.04 * h0)))))
        n, _, st, _ = cv2.connectedComponentsWithStats(joined, connectivity=8)
        out: list[Candidate] = []
        for i in range(1, n):
            x, y, w, h, _a = (int(v) for v in st[i])
            frac = w * h / float(w0 * h0)
            if w < 60 or h < 80 or frac < 0.015 or frac > 0.85:
                continue
            f = _stats(binary, lines, x, y, w, h)
            if f["rules"] < 3:
                continue
            out.append(Candidate(x, y, w, h, round(_panel_score(f, frac) * 0.9, 4), "ruled", f))
        return out

    # -- (b) text-density regions
    def _text_density(self, norm: np.ndarray, binary: np.ndarray, lines: np.ndarray, w0: int, h0: int) -> list[Candidate]:
        grad = cv2.morphologyEx(norm, cv2.MORPH_GRADIENT, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)))
        _, bw = cv2.threshold(grad, 0, 255, cv2.THRESH_BINARY | cv2.THRESH_OTSU)
        hk = max(9, int(0.02 * w0))
        vk = max(5, int(0.012 * h0))
        conn = cv2.morphologyEx(bw, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_RECT, (hk, 3)))
        conn = cv2.morphologyEx(conn, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_RECT, (hk, vk)))
        conn = cv2.morphologyEx(conn, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_RECT, (5, 5)))
        n, _, st, _ = cv2.connectedComponentsWithStats(conn, connectivity=8)
        boxes = []
        for i in range(1, n):
            x, y, w, h, a = (int(v) for v in st[i])
            if w < 50 or h < 60 or w * h < 0.012 * w0 * h0 or w * h > 0.85 * w0 * h0:
                continue
            if a / float(w * h) < 0.45:  # dense blob, not a ragged shape
                continue
            boxes.append([x, y, w, h])
        boxes = _merge_near(boxes, gap=int(0.015 * max(w0, h0)))
        out: list[Candidate] = []
        for x, y, w, h in boxes:
            frac = w * h / float(w0 * h0)
            if frac > 0.85:
                continue
            f = _stats(binary, lines, x, y, w, h)
            out.append(Candidate(x, y, w, h, round(_panel_score(f, frac) * 0.8, 4), "text_density", f))
        return out


def _merge_near(boxes: list[list[int]], gap: int) -> list[list[int]]:
    boxes = [b[:] for b in boxes]
    changed = True
    while changed:
        changed = False
        for i in range(len(boxes)):
            for j in range(i + 1, len(boxes)):
                a, b = boxes[i], boxes[j]
                if a[0] - gap <= b[0] + b[2] and b[0] - gap <= a[0] + a[2] and a[1] - gap <= b[1] + b[3] and b[1] - gap <= a[1] + a[3]:
                    x0, y0 = min(a[0], b[0]), min(a[1], b[1])
                    x1, y1 = max(a[0] + a[2], b[0] + b[2]), max(a[1] + a[3], b[1] + b[3])
                    boxes[i] = [x0, y0, x1 - x0, y1 - y0]
                    del boxes[j]
                    changed = True
                    break
            if changed:
                break
    return boxes


def _order_quad(pts: np.ndarray) -> list[tuple[float, float]]:
    s, d = pts.sum(axis=1), np.diff(pts, axis=1).ravel()
    tl, br, tr, bl = pts[np.argmin(s)], pts[np.argmax(s)], pts[np.argmin(d)], pts[np.argmax(d)]
    return [(float(p[0]), float(p[1])) for p in (tl, tr, br, bl)]


def crop_candidate(image: Image.Image, c: Candidate) -> tuple[Image.Image, dict]:
    """Cut the candidate out of the original image. Applies a perspective warp only for a clear convex 4-point quad that is
    visibly non-axis-aligned (tilt 2-25 degrees on an edge), else a small confident deskew, else a plain crop.
    Returns (RGB crop, provenance {rotation_deg, warp})."""
    prov = {"rotation_deg": 0.0, "warp": "none"}
    if c.quad is not None:
        q = np.array(c.quad, dtype=np.float32)
        top, bot = q[1] - q[0], q[2] - q[3]
        left, right = q[3] - q[0], q[2] - q[1]
        tilts = [abs(math.degrees(math.atan2(v[1], v[0]))) for v in (top, bot)] + [abs(90 - abs(math.degrees(math.atan2(v[1], v[0])))) for v in (left, right)]
        wq = (np.linalg.norm(top) + np.linalg.norm(bot)) / 2
        hq = (np.linalg.norm(left) + np.linalg.norm(right)) / 2
        if wq >= 60 and hq >= 80 and 2.0 <= max(tilts) <= 25.0 and wq * hq >= 0.5 * c.w * c.h:
            dst = np.array([[0, 0], [wq, 0], [wq, hq], [0, hq]], dtype=np.float32)
            m = cv2.getPerspectiveTransform(q, dst)
            arr = cv2.warpPerspective(np.asarray(image), m, (int(wq), int(hq)), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
            prov.update(warp="perspective")
            return Image.fromarray(arr), prov
    crop = image.crop((c.x, c.y, c.x + c.w, c.y + c.h))
    if c.angle is not None and MIN_DESKEW_DEG <= abs(c.angle) <= MAX_DESKEW_DEG:
        arr = np.asarray(crop)
        hh, ww = arr.shape[:2]
        m = cv2.getRotationMatrix2D((ww / 2, hh / 2), c.angle, 1.0)
        arr = cv2.warpAffine(arr, m, (ww, hh), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
        prov.update(rotation_deg=round(float(c.angle), 2))
        return Image.fromarray(arr), prov
    return crop, prov


def get_localizer(name: str) -> Localizer:
    if name == "none":
        return NoneLocalizer()
    if name == "opencv":
        return OpenCvLocalizer()
    raise ValueError(f"unknown localizer {name!r}")
