"""M25 PaddleOCR adapter (experimental, opt-in, NOT the default). Drives ``paddle_worker.py`` in an ISOLATED python environment
(outside the project lock) as one long-lived subprocess per run: JSON lines over stdin/stdout, no shell, per-image timeouts,
killed on timeout/close, temp files removed. PaddleOCR returns LINE-level boxes; words are produced by splitting a line on
whitespace and allocating the line box proportionally to character counts (geometry is approximate: provenance says so).
Coordinates follow the Tesseract adapter: boxes are in the OCRed image and divided by ``scale`` (oriented original pixels)."""
from __future__ import annotations

import json
import os
import queue
import re
import shutil
import subprocess
import tempfile
import threading
from pathlib import Path
from typing import Any

from PIL import Image

from .models import Word
from .ocr import OcrError

ENGINE = "paddle"
DET_MODEL = "PP-OCRv5_mobile_det"
REC_MODEL = "PP-OCRv5_mobile_rec"
STARTUP_TIMEOUT_S = 180.0
MAX_REPLY_CHARS = 8_000_000  # M26: one worker reply line larger than this is refused (worker killed) instead of buffered
_OVERSIZED = "\x00oversized"
ENV_PYTHON = "VALUE_SCOPE_PADDLE_PYTHON"
ENV_MODELS = "VALUE_SCOPE_PADDLE_MODELS"
WORKER = Path(__file__).with_name("paddle_worker.py")
_REPO = Path(__file__).resolve().parents[3]


def venv_python() -> Path:
    return Path(os.environ.get(ENV_PYTHON) or _REPO / ".cache" / "m25-paddle-venv" / "bin" / "python")


def models_dir() -> Path:
    return Path(os.environ.get(ENV_MODELS) or _REPO / ".cache" / "m25-paddle-models")


def availability() -> str | None:
    """None when the isolated venv, the worker script and both cached models are present; else a human-readable reason."""
    py = venv_python()
    if not py.is_file() or not os.access(py, os.X_OK):
        return f"paddle python not found at {py} (set {ENV_PYTHON}; see docs/m25-plan.md)"
    if not WORKER.is_file():
        return "paddle_worker.py is missing"
    for m in (DET_MODEL, REC_MODEL):
        if not (models_dir() / "official_models" / m).is_dir():
            return f"paddle model {m} not found under {models_dir()} (set {ENV_MODELS}); models are never downloaded"
    return None


_VIT_GLUED = re.compile(r"(?<![^\s])(Vitamin|VITAMIN)(?=[A-K](?:(?<=[BDK])\d+)?(?:\(|(?![^\s])))")
_PAREN_AMOUNT = re.compile(r"\)(?=\d+(?:[.,]\d+)?\s?(?:mg|mcg|µg|ug|g|IU|kcal)\b)")


def split_glued_tokens(text: str) -> str:
    """Product-path-only split of two PaddleOCR glue patterns: `VitaminE` -> `Vitamin E` (vitamin letter A-K, digits only after
    B/D/K, then end/`(`) and `)50mcg` -> `) 50mcg` (explicit unit required). Nothing else is ever split."""
    return _PAREN_AMOUNT.sub(") ", _VIT_GLUED.sub(r"\1 ", text))


def lines_to_words(lines: list[dict[str, Any]], scale: float, split_glued: bool = False) -> list[Word]:
    """Split each line into whitespace words; word boxes share the line box proportionally to character counts. Lines are
    ordered by (top, left); conf = line score * 100. Empty/blank lines are dropped."""
    s = scale or 1.0
    ordered = sorted((ln for ln in lines if str(ln.get("text", "")).strip()), key=lambda ln: (ln["box"][1], ln["box"][0]))
    words: list[Word] = []
    for ln in ordered:
        x0, y0, x1, y1 = (float(v) for v in ln["box"])
        parts = (split_glued_tokens(str(ln["text"])) if split_glued else str(ln["text"])).split()
        total = sum(len(p) for p in parts) + (len(parts) - 1)  # spaces count as one character each
        if total <= 0 or x1 <= x0 and y1 <= y0:
            continue
        conf = round(max(0.0, min(1.0, float(ln.get("score", 0.0)))) * 100, 1)
        unit = (x1 - x0) / total
        pos = 0
        for p in parts:
            left = x0 + unit * pos
            right = x0 + unit * (pos + len(p))
            pos += len(p) + 1
            words.append(Word(text=p, left=round(left / s), top=round(y0 / s), width=max(1, round((right - left) / s)),
                              height=max(1, round((y1 - y0) / s)), conf=conf))
    return words


def provenance(versions: dict[str, str] | None = None) -> dict[str, str]:
    p = {"engine": ENGINE, "det_model": DET_MODEL, "rec_model": REC_MODEL, "word_boxes": "split_from_line"}
    if versions:
        p.update({f"{k}_version": v for k, v in sorted(versions.items())})
    return p


class PaddleSession:
    """One worker subprocess (started lazily). Not thread-safe; one request at a time."""

    def __init__(self) -> None:
        self.proc: subprocess.Popen[str] | None = None
        self.versions: dict[str, str] = {}
        self.calls = 0
        self.peak_rss_kb = 0
        self._tmp: str | None = None
        self._q: queue.Queue[str | None] = queue.Queue()
        self._n = 0

    def _reader(self, proc: subprocess.Popen[str], q: queue.Queue[str | None]) -> None:
        assert proc.stdout is not None
        while True:
            line = proc.stdout.readline(MAX_REPLY_CHARS + 1)
            if not line:
                break
            if len(line) > MAX_REPLY_CHARS:
                q.put(_OVERSIZED)
                break
            q.put(line)
        q.put(None)

    def _get(self, timeout_s: float, what: str) -> dict[str, Any]:
        try:
            line = self._q.get(timeout=timeout_s)
        except queue.Empty:
            self.close()
            raise OcrError("ocr_timeout", f"paddle {what} exceeded {timeout_s}s") from None
        if line == _OVERSIZED:
            self.close()
            raise OcrError("ocr_output_too_large", f"paddle {what} reply exceeded {MAX_REPLY_CHARS} characters")
        if line is None:
            code = self.proc.poll() if self.proc else None
            self.close()
            raise OcrError("ocr_failed", f"paddle worker exited unexpectedly (exit {code})")
        try:
            return json.loads(line)
        except ValueError:
            self.close()
            raise OcrError("ocr_failed", "paddle worker sent a malformed reply") from None

    def start(self, timeout_s: float | None = None) -> None:
        if self.proc is not None and self.proc.poll() is None:
            return
        why = availability()
        if why is not None:
            raise OcrError("paddle_not_available", why)
        env = {k: v for k, v in os.environ.items() if k not in ("PYTHONPATH", "PYTHONHOME")}
        env.update(PADDLE_PDX_CACHE_HOME=str(models_dir()), PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK="True", OMP_NUM_THREADS="2",
                   HF_HUB_OFFLINE="1", PYTHONUNBUFFERED="1")
        self._tmp = tempfile.mkdtemp(prefix="vs-paddle-")
        try:
            self.proc = subprocess.Popen([str(venv_python()), "-I", str(WORKER)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,  # noqa: S603
                                         stderr=subprocess.DEVNULL, text=True, encoding="utf-8", env=env, cwd=self._tmp)
        except OSError as exc:
            self.close()
            raise OcrError("paddle_not_available", f"paddle worker could not start: {exc.__class__.__name__}") from exc
        self._q = queue.Queue()
        threading.Thread(target=self._reader, args=(self.proc, self._q), daemon=True).start()
        hello = self._get(STARTUP_TIMEOUT_S if timeout_s is None else min(timeout_s, STARTUP_TIMEOUT_S), "startup")
        if not hello.get("ready"):
            self.close()
            raise OcrError("ocr_failed", "paddle worker did not report ready")
        self.versions = {str(k): str(v) for k, v in (hello.get("versions") or {}).items()}

    def _sample_rss(self) -> None:
        if self.proc is None:
            return
        try:
            for ln in Path(f"/proc/{self.proc.pid}/status").read_text().splitlines():
                if ln.startswith("VmHWM:"):
                    self.peak_rss_kb = max(self.peak_rss_kb, int(ln.split()[1]))
        except (OSError, ValueError, IndexError):
            pass

    def read_lines(self, im: Image.Image, timeout_s: float, *, startup_timeout_s: float | None = None) -> list[dict[str, Any]]:
        self.start(startup_timeout_s)
        assert self.proc is not None and self.proc.stdin is not None and self._tmp is not None
        self._n += 1
        path = Path(self._tmp) / f"in{self._n}.png"
        im.save(path, format="PNG")
        try:
            self.proc.stdin.write(json.dumps({"id": self._n, "path": str(path)}) + "\n")
            self.proc.stdin.flush()
        except OSError as exc:
            self.close()
            raise OcrError("ocr_failed", f"paddle worker is not accepting input: {exc.__class__.__name__}") from exc
        self.calls += 1
        try:
            while True:
                reply = self._get(timeout_s, "read")
                if reply.get("id") == self._n:
                    break
        finally:
            self._sample_rss()
            path.unlink(missing_ok=True)
        if "error" in reply:
            raise OcrError("ocr_failed", f"paddle: {str(reply['error'])[:200]}")
        return list(reply.get("lines") or [])

    def close(self) -> None:
        proc, self.proc = self.proc, None
        if proc is not None:
            self._sample_rss_for(proc)
            try:
                if proc.stdin:
                    proc.stdin.close()
            except OSError:
                pass
            if proc.poll() is None:
                proc.kill()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:  # pragma: no cover
                pass
            if proc.stdout:
                proc.stdout.close()
        if self._tmp:
            shutil.rmtree(self._tmp, ignore_errors=True)
            self._tmp = None

    def _sample_rss_for(self, proc: subprocess.Popen[str]) -> None:
        try:
            for ln in Path(f"/proc/{proc.pid}/status").read_text().splitlines():
                if ln.startswith("VmHWM:"):
                    self.peak_rss_kb = max(self.peak_rss_kb, int(ln.split()[1]))
        except (OSError, ValueError, IndexError):
            pass


_session: PaddleSession | None = None


def get_session() -> PaddleSession:
    global _session
    if _session is None:
        _session = PaddleSession()
    return _session


def close_session() -> None:
    global _session
    if _session is not None:
        _session.close()
        _session = None


def run_paddle(im: Image.Image, *, timeout_s: float, scale: float) -> list[Word]:
    return lines_to_words(get_session().read_lines(im, timeout_s), scale)
