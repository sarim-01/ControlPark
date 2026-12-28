# ControlPark ANPR service

Per-camera plate-recognition worker plus the benchmark tooling that evaluates it.
Camera frames go through vehicle detection → plate detection → OCR → tracking with best-of-N voting →
the shared Pakistani plate parser, and each vehicle becomes one `PlateSighted` payload (the schema is
exported from `packages/shared` to `test-vectors/schemas/`).

**Status:** validated in Phase 2 and measured on the development laptop (p50 135 ms / p95 186 ms per frame with the
configuration below). Not yet deployable: the plate-detector weights are licensed for internal evaluation only, nothing has been measured on the Intel N100 site box, and Pakistani
accuracy has not been formally measured.

## Setup (reproducible)

Requires [uv](https://docs.astral.sh/uv/) ≥ 0.12.5 and Python 3.13 (uv can install it).

```sh
cd anpr
uv sync --frozen                               # exactly what uv.lock pins
uv run --frozen pytest -m "not integration"    # unit tests; no models, network or camera
uv run --frozen python tools/fetch_models.py   # weights → models/ (sha256-verified against models/registry.json)
uv run --frozen pytest                         # everything, incl. real-model and loopback-socket tests
```

## Running a camera worker

```sh
uv run --frozen python -m controlpark_anpr.worker --config camera.json [--max-frames N]
```

```json
{
  "camera": {"source_id": "entry-1", "source_type": "rtsp", "uri": "rtsp://user:pass@192.168.1.64/stream1", "sample_fps": 10},
  "gate_id": "01920000-0000-7000-8000-00000000000d",
  "direction": "in",
  "models": {"vehicle": "yolox-tiny-coco", "plate": "yolo-v9-t-384-plate", "ocr": "cct-s-v2-global-ocr"},
  "allow_internal_evaluation_models": true,
  "backend": "openvino",
  "threads": 4,
  "plate_search": "full-frame",
  "thresholds": {"vehicle": 0.3, "plate": 0.25, "orphan_plate": 0.5},
  "motion": {"enabled": true},
  "dedupe_window_s": 30,
  "output": {"events_path": "out/events.jsonl", "crops_dir": "out/crops"},
  "health": {"path": "out/health.json", "interval_s": 5, "stall_timeout_s": 30, "http_port": 8791}
}
```

- **Sources:** `file` (recorded video), `rtsp`/`rtsps` (IP cameras), `http`/`https` MJPEG (phone "IP Webcam"
  demo). Streams reconnect with bounded backoff, and credentials are redacted in logs.
- **Output:** a JSON-lines outbox. Each sighting is appended and fsynced, and the best plate crop is saved as a JPEG. Payloads
  validate against `test-vectors/schemas/plate-sighted-payload.schema.json`. The WebSocket hand-off to the site
  server arrives with the server (Phase 3).
- **Operations:** JSON logs on stderr. The heartbeat file is rewritten atomically. An optional loopback `GET /health`
  returns 200 when healthy and 503 otherwise. A watchdog exits with code 3 on a stall so a supervisor restarts the worker.
  Exit codes: 0 ok, 2 config, 3 stalled, 4 input error.
- **Counting integrity:** one vehicle produces one sighting — overlapping detections of the same vehicle are
  merged (`stages.class_agnostic_nms`), the tracker follows a vehicle by its box *or* its plate, and the same
  plate seen again on this camera within `dedupe_window_s` is suppressed (set to 0 to disable).
- **Licence guard:** weights marked `internal-evaluation` load only with `allow_internal_evaluation_models: true`.
  A site deployment must never set it.

## Tools

| Command | Purpose |
|---|---|
| `tools/envcheck.py [--role …] [--json PATH]` | Machine + software facts embedded in every report |
| `tools/dependency_licenses.py` | Licences declared by every installed package |
| `tools/fetch_models.py [ids…] [--pin]` | Download + sha256-verify registered weights |
| `tools/validate_manifest.py <manifest.json>` | Validate an evaluation manifest (schema + cross-field rules + file hashes) |
| `tools/build_openimages_subset.py` | Build D10 (Open Images V7 validation, 200 images with plate boxes) |
| `tools/build_kaggle_d1.py` | Build the D1 manifest (Kaggle CC0 Pakistani plates), merging `text_labels.csv` |
| `tools/benchmark.py accuracy --dataset DIR` | M1 vehicle, M2 plate, and M3/M4/M5 when the dataset has plate text |
| `tools/benchmark.py latency --dataset DIR` | Per-stage and end-to-end latency, ONNX Runtime vs OpenVINO |
| `tools/benchmark.py score-readings --dataset DIR --readings FILE` | Score OCR readings produced in another environment (PP-OCR) |
| `tools/failure_analysis.py --dataset DIR [--sweep …]` | Per-plate failure matrix (earliest failing stage) and threshold sweep with downstream effects |
| `tools/voting_experiment.py --dataset DIR` | Temporal voting policies on deterministic synthetic approach sequences |
| `tools/replay.py run --config camera.json --expect expected.json` | Recorded video → worker → compare sightings (regression) |
| `tools/replay.py synth --image … --plate-box … --out clip.avi` | Synthetic approach clip from a still photo (tests only) |

Add `--allow-internal-evaluation-models` to benchmarks that use internal-evaluation weights.

## Separate environments

| Path | Why separate |
|---|---|
| `envs/ppocr/` | PP-OCR candidate (RapidOCR ONNX). Needs `opencv-python`, which would overwrite `opencv-python-headless` here. `read_plates.py` writes readings for `score-readings`. |

## Measurement rules

- Every report embeds the `envcheck` block and fingerprint, the power state and RAM/CPU load at start and end.
- Numbers from the development laptop (i7-6600U) are labelled `dev-laptop`. They are **never** presented as
  site-box (N100) performance.
- Precision is reported as exact only when labels are exhaustive (`dataset.label_coverage`).
- `models/*`, `datasets/*` and `reports/*.json` are git-ignored. Plate images and plate texts never leave this machine.
