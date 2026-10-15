"""M25 PaddleOCR worker. Runs ONLY under the isolated venv python (stdlib + paddleocr; never imported by the main project).
Protocol (JSON lines): stdout first {"ready": true, "versions": {...}}, then for each stdin request {"id": n, "path": "<png>"}
one reply {"id": n, "lines": [{"text", "score", "box": [x0, y0, x1, y1]}]} or {"id": n, "error": "..."}.
Paddle's own console noise is routed to stderr; stdout carries protocol lines only."""
from __future__ import annotations

import json
import os
import sys

DET = "PP-OCRv5_mobile_det"
REC = "PP-OCRv5_mobile_rec"


def main() -> int:
    out = os.fdopen(os.dup(1), "w", encoding="utf-8")
    os.dup2(2, 1)  # anything printed by libraries goes to stderr
    sys.stdout = sys.stderr
    from importlib.metadata import version

    from paddleocr import PaddleOCR

    ocr = PaddleOCR(text_detection_model_name=DET, text_recognition_model_name=REC, use_doc_orientation_classify=False,
                    use_doc_unwarping=False, use_textline_orientation=False, device="cpu", enable_mkldnn=False)
    vers = {k: version(k) for k in ("paddleocr", "paddlex", "paddlepaddle")}
    out.write(json.dumps({"ready": True, "versions": vers, "det": DET, "rec": REC}) + "\n")
    out.flush()
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        try:
            req = json.loads(raw)
            rid = req["id"]
        except (ValueError, KeyError, TypeError):
            continue
        try:
            res = ocr.predict(req["path"])
            lines = []
            for r in res:
                texts, scores = r["rec_texts"], r["rec_scores"]
                polys = r["rec_polys"]
                for t, s, p in zip(texts, scores, polys):
                    xs = [float(q[0]) for q in p]
                    ys = [float(q[1]) for q in p]
                    lines.append({"text": str(t), "score": float(s), "box": [min(xs), min(ys), max(xs), max(ys)]})
            reply = {"id": rid, "lines": lines}
        except Exception as exc:  # noqa: BLE001
            reply = {"id": rid, "error": exc.__class__.__name__ + ": " + str(exc)[:200]}
        out.write(json.dumps(reply, ensure_ascii=False) + "\n")
        out.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
