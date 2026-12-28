# PP-OCR candidate environment (isolated)

Separate uv project for the Phase 0 **PP-OCRv5 mobile** candidate via
[RapidOCR](https://github.com/RapidAI/RapidOCR) (ONNX conversions of PaddleOCR models, Apache-2.0 —
see the PP-OCR project).

**Why separate:** `rapidocr` requires `opencv-python`; FastALPR (in `anpr/`) requires
`opencv-python-headless`. Both install the same `cv2` module and overwrite each other, so they must never
share an environment. This project has its own `uv.lock` and `.venv`.

```sh
cd anpr/envs/ppocr
uv sync --frozen
uv run --frozen pytest      # isolation + configuration checks; downloads no models
```

Notes:
- PP-OCRv5 ONNX weights are downloaded from ModelScope (`RapidAI/RapidOCR`) only when a benchmark
  constructs the engine with PP-OCRv5 selected — not during install or tests.
- The rapidocr 3.9.2 wheel itself bundles PP-OCRv6 small det/rec + a v2.0 classifier (Apache-2.0).
- The official PaddleOCR + PaddlePaddle route (69 packages) is **not** installed; see
  the PP-OCRv5 mobile notes.
