"""ControlPark ANPR service.

Ingest (`ingest`) → per-frame engine (`engine`, `stages`, `runtime`, `models`) → tracking and best-of-N voting
(`tracking`) → Pakistani plate normalization (`plates`) → `PlateSighted` payloads (`sighting`), run per camera
by `worker`. `evaluation` and `metrics` implement the evaluation metrics for the benchmark tools.
"""

__version__ = "0.0.1"
