# ControlPark

Camera-first parking control for malls, plazas and commercial lots in Pakistan. A camera at the gate reads each vehicle's number plate with AI, the booth screen shows the reading, and the fee is calculated automatically on exit. Every entry, exit and payment is written to a signed, hash-chained event log, so records cannot be silently edited or deleted. The booth keeps working during power cuts and internet outages.

> **Status: prototype.** Built in September 2026 as a solo project. It has been exercised with recorded video and a phone camera, not in a live parking lot.

## Timeline

| | |
|---|---|
| Built | September 2026, as a solo prototype |
| This repository | Created on 28 December 2026, when the finished code was published. The commit history here starts on that date and does not show the original build period. |

## How it works

```
Gate camera ──► ANPR worker (Python) ──► Site server (Node.js) ──► Booth app (Angular)
 RTSP / phone    vehicle detection         signed, hash-chained     attendant screen,
                 plate detection           event log (SQLite)       ticket printing
                 OCR + tracking                    │
                 best-of-N voting                  └──► Cloud sync (PostgreSQL)
```

1. **Capture.** A fixed camera (RTSP, MJPEG, a recorded file, or the Flutter phone app in `apps/camera_simulator`) feeds frames to the ANPR worker. Motion gating skips frames where nothing has changed.
2. **Recognise.** Each frame goes through vehicle detection, plate detection and OCR. A tracker follows each vehicle and votes across frames, so one vehicle produces one sighting. Plate text is normalised by a Pakistani plate parser.
3. **Record.** The site server turns each sighting into a signed event and appends it to an event log. State such as open tickets, shifts and cash is derived from that log.
4. **Operate.** The attendant sees the plate on the booth screen and confirms entry or exit. The fee comes from the configured tariff, and tickets print over a network printer.
5. **Sync.** Events are queued and sent to a cloud server when a connection exists. Parking never waits on the cloud.

## Models and approach

| Stage | Models and tools |
|---|---|
| Vehicle detection | YOLOX (nano, tiny, small; COCO) and RF-DETR nano |
| Plate detection | YOLOv9 licence-plate detectors (tiny 384, small 608) and RT-DETR v2 R18, through [open-image-models](https://github.com/ankandrew/open-image-models) |
| Plate OCR | CCT models from [fast-plate-ocr](https://github.com/ankandrew/fast-plate-ocr) (via FastALPR), and PP-OCRv5 mobile through RapidOCR as a comparison candidate |
| Inference | ONNX Runtime (CPU) and OpenVINO, with the same `.onnx` files |
| Tracking | IoU tracker that follows a vehicle by its box or its plate, with best-of-N text voting and a de-duplication window |

Model weights are **not** included in this repository. `anpr/models/registry.json` lists every model with its source URL, SHA-256 and licence status, and `tools/fetch_models.py` downloads and verifies them. Some plate detectors are licensed for evaluation only, so the worker refuses to load them unless explicitly allowed. The registry marks which are which.

On a development laptop (CPU only, ONNX/OpenVINO) the ANPR pipeline measured a median of about 135 ms per frame (p95 186 ms). Accuracy on Pakistani plates has not been formally measured, so no accuracy figure is claimed.

## Design decisions

- **Event-sourced.** The log is the source of truth. Projections (tickets, shifts, revenue) are rebuilt from it and can be re-verified.
- **Tamper-evident.** Events are Ed25519-signed and linked by SHA-256 hashes. `verify-events` checks the whole chain.
- **Offline-first.** The site server owns its data in SQLite on the box. The booth is only a client; the cloud is a replica.
- **Idempotent commands.** A retried confirmation returns the first result, so a flaky network cannot double-charge or double-park.
- **One shared contract.** The TypeScript and Python plate parsers are tested against the same test vectors in `test-vectors/`.

## Repository layout

| Path | What it is |
|---|---|
| `packages/shared` | Domain core: events, signing, hash chain, tariffs, plates, tickets |
| `apps/server` | Fastify site server (SQLite) and cloud server (PostgreSQL), API, WebSocket, sync, CLI tools |
| `apps/booth` | Angular + PrimeNG attendant terminal (strings loaded through Transloco), Playwright end-to-end tests |
| `apps/camera_simulator` | Flutter Android app that turns a phone into a gate camera |
| `anpr` | Python plate-recognition worker, benchmark tools and tests |
| `test-vectors` | Shared test data used by both TypeScript and Python |
| `deploy/local` | Local start-up scripts |

## Run the tests

```sh
pnpm install
pnpm test                      # shared package, server and booth unit tests
pnpm run check                 # lint, format check, typecheck and tests

cd anpr
uv sync --frozen
uv run --frozen pytest -m "not integration"   # no models, camera or network needed
```

Some server tests need PostgreSQL and are skipped without it. The browser end-to-end tests run with `pnpm run test:e2e`.

At the time of writing, a run without PostgreSQL, model weights or a camera passes 483 tests: 125 in the shared package, 79 on the server, 23 in the booth and 256 in the ANPR service. Two ANPR tests depend on a downloaded model file or on CPU precision and do not pass in every environment.

## Tech stack

TypeScript, Node.js, Fastify, SQLite (better-sqlite3), PostgreSQL, Angular, PrimeNG, Playwright, Vitest, Python 3.13, ONNX Runtime, OpenVINO, OpenCV, Flutter.

All rights reserved.
