"""One inference interface over ONNX Runtime (CPU EP) and OpenVINO (CPU), loading the same .onnx files.

Stages call `session.run({name: array})` and never know which backend executes the model, so the choice
is a configuration switch measured by the benchmarks rather than a code change.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Literal, Protocol

import numpy as np
import numpy.typing as npt

Backend = Literal["onnxruntime", "openvino"]
BACKENDS: tuple[Backend, ...] = ("onnxruntime", "openvino")


@dataclass(frozen=True, slots=True)
class TensorInfo:
    name: str
    shape: tuple[int | str | None, ...]


class InferenceSession(Protocol):
    backend: Backend
    inputs: list[TensorInfo]
    outputs: list[TensorInfo]

    def run(self, feeds: dict[str, npt.NDArray[np.generic]]) -> list[npt.NDArray[np.generic]]: ...


class OnnxRuntimeSession:
    backend: Backend = "onnxruntime"

    def __init__(self, path: Path, *, threads: int | None = None) -> None:
        import onnxruntime as ort

        options = ort.SessionOptions()
        if threads is not None:
            options.intra_op_num_threads = threads
        options.log_severity_level = 3
        self._session = ort.InferenceSession(str(path), sess_options=options, providers=["CPUExecutionProvider"])
        self.inputs = [TensorInfo(i.name, tuple(i.shape)) for i in self._session.get_inputs()]
        self.outputs = [TensorInfo(o.name, tuple(o.shape)) for o in self._session.get_outputs()]

    def run(self, feeds: dict[str, npt.NDArray[np.generic]]) -> list[npt.NDArray[np.generic]]:
        return [np.asarray(x) for x in self._session.run(None, feeds)]


class OpenVinoSession:
    backend: Backend = "openvino"

    def __init__(self, path: Path, *, threads: int | None = None) -> None:
        import openvino as ov

        core = ov.Core()
        config: dict[str, object] = {"PERFORMANCE_HINT": "LATENCY"}
        if threads is not None:
            config["INFERENCE_NUM_THREADS"] = threads
        model = core.read_model(str(path))
        self._compiled = core.compile_model(model, "CPU", config)
        self._request = self._compiled.create_infer_request()
        self.inputs = [TensorInfo(p.get_any_name(), tuple(str(d) for d in p.get_partial_shape())) for p in self._compiled.inputs]
        self.outputs = [TensorInfo(p.get_any_name(), tuple(str(d) for d in p.get_partial_shape())) for p in self._compiled.outputs]

    def run(self, feeds: dict[str, npt.NDArray[np.generic]]) -> list[npt.NDArray[np.generic]]:
        result = self._request.infer(feeds)
        return [np.asarray(result[output]) for output in self._compiled.outputs]


def open_session(path: Path, backend: Backend = "onnxruntime", *, threads: int | None = None) -> InferenceSession:
    if backend == "onnxruntime":
        return OnnxRuntimeSession(path, threads=threads)
    if backend == "openvino":
        return OpenVinoSession(path, threads=threads)
    raise ValueError(f"unknown backend {backend!r}; expected one of {BACKENDS}")
