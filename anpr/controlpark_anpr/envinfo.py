"""Collects the facts that identify which machine and software produced a benchmark.

Every probe is isolated: a failing backend is recorded as an error string, never hidden and
never allowed to crash collection. Nothing here downloads models or touches the network.
"""

from __future__ import annotations

import hashlib
import json
import os
import platform
import subprocess
import sys
from datetime import UTC, datetime
from importlib import metadata
from typing import Any

SCHEMA = "controlpark.envinfo/1"

# Roles make the provenance of a measurement explicit. Only "site-box" numbers may be quoted
# as target-hardware performance.
ROLES = ("dev-laptop", "site-box", "ci", "other")

TRACKED_PACKAGES = (
    "fast-alpr",
    "fast-plate-ocr",
    "open-image-models",
    "onnxruntime",
    "openvino",
    "opencv-python-headless",
    "numpy",
    "psutil",
    "onnx",
    "pytest",
)


def _package_version(name: str) -> str | None:
    try:
        return metadata.version(name)
    except metadata.PackageNotFoundError:
        return None


def _cpu_name() -> str:
    system = platform.system()
    try:
        if system == "Windows":
            import winreg

            key = winreg.OpenKey(
                winreg.HKEY_LOCAL_MACHINE, r"HARDWARE\DESCRIPTION\System\CentralProcessor\0"
            )
            return str(winreg.QueryValueEx(key, "ProcessorNameString")[0]).strip()
        if system == "Linux":
            with open("/proc/cpuinfo", encoding="utf-8") as cpuinfo:
                for line in cpuinfo:
                    if line.startswith("model name"):
                        return line.split(":", 1)[1].strip()
        if system == "Darwin":
            return subprocess.run(
                ["sysctl", "-n", "machdep.cpu.brand_string"],
                capture_output=True,
                text=True,
                check=True,
                timeout=5,
            ).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        pass
    return platform.processor() or "unknown"


def _cpu_and_memory() -> tuple[dict[str, Any], dict[str, Any]]:
    cpu: dict[str, Any] = {
        "name": _cpu_name(),
        "arch": platform.machine(),
        "logical_cpus": os.cpu_count(),
        "physical_cores": None,
    }
    memory: dict[str, Any] = {"total_gb": None}
    try:
        import psutil

        cpu["physical_cores"] = psutil.cpu_count(logical=False)
        memory["total_gb"] = round(psutil.virtual_memory().total / 1024**3, 1)
    except Exception as error:  # noqa: BLE001 - recorded, not hidden
        memory["error"] = f"{type(error).__name__}: {error}"
    return cpu, memory


def _onnxruntime() -> dict[str, Any]:
    try:
        import onnxruntime as ort

        return {"version": ort.__version__, "available_providers": ort.get_available_providers()}
    except Exception as error:  # noqa: BLE001
        return {"error": f"{type(error).__name__}: {error}"}


def _openvino() -> dict[str, Any]:
    try:
        import openvino as ov

        core = ov.Core()
        devices = list(core.available_devices)
        info: dict[str, Any] = {"version": ov.get_version(), "available_devices": devices}
        if "CPU" in devices:
            info["cpu_full_device_name"] = core.get_property("CPU", "FULL_DEVICE_NAME")
        return info
    except Exception as error:  # noqa: BLE001
        return {"error": f"{type(error).__name__}: {error}"}


def _opencv() -> dict[str, Any]:
    try:
        import cv2

        # OpenCV 5 dropped the cv2.CPU_* constants; the features line lists baseline and
        # dispatched (*) instruction sets, with "?" marking ones this CPU lacks.
        features = (
            cv2.getCPUFeaturesLine()
            if hasattr(cv2, "getCPUFeaturesLine")
            else "unavailable: cv2.getCPUFeaturesLine missing"
        )
        return {
            "version": cv2.__version__,
            "threads": cv2.getNumThreads(),
            "optimized": cv2.useOptimized(),
            "cpu_features": features,
        }
    except Exception as error:  # noqa: BLE001
        return {"error": f"{type(error).__name__}: {error}"}


def _uv_version() -> str | None:
    try:
        result = subprocess.run(
            ["uv", "--version"], capture_output=True, text=True, check=True, timeout=10
        )
        return result.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None


def fingerprint(info: dict[str, Any]) -> str:
    """Short stable id for grouping reports produced on the same hardware + software."""
    stable = {
        "role": info["machine_role"],
        "os": info["os"]["platform"],
        "cpu": info["cpu"]["name"],
        "cores": [info["cpu"]["physical_cores"], info["cpu"]["logical_cpus"]],
        "ram_gb": info["memory"]["total_gb"],
        "python": info["python"]["version"],
        "packages": info["packages"],
        "ort_providers": info["backends"]["onnxruntime"].get("available_providers"),
        "ov_devices": info["backends"]["openvino"].get("available_devices"),
    }
    digest = hashlib.sha256(json.dumps(stable, sort_keys=True).encode("utf-8")).hexdigest()
    return digest[:12]


def collect_environment(role: str = "dev-laptop") -> dict[str, Any]:
    if role not in ROLES:
        raise ValueError(f"role must be one of {ROLES}, got {role!r}")
    cpu, memory = _cpu_and_memory()
    info: dict[str, Any] = {
        "schema": SCHEMA,
        "collected_at": datetime.now(UTC).isoformat(timespec="seconds"),
        "machine_role": role,
        "os": {
            "system": platform.system(),
            "release": platform.release(),
            "version": platform.version(),
            "platform": platform.platform(),
        },
        "cpu": cpu,
        "memory": memory,
        "python": {
            "version": platform.python_version(),
            "implementation": platform.python_implementation(),
            "is_64bit": sys.maxsize > 2**32,
        },
        "uv": _uv_version(),
        "packages": {name: _package_version(name) for name in TRACKED_PACKAGES},
        "backends": {
            "onnxruntime": _onnxruntime(),
            "openvino": _openvino(),
            "opencv": _opencv(),
        },
    }
    info["fingerprint"] = fingerprint(info)
    return info


def backend_problems(info: dict[str, Any]) -> list[str]:
    """Problems that make this environment unusable for Phase 0 benchmarks."""
    problems: list[str] = []
    backends = info["backends"]
    if "error" in backends["onnxruntime"]:
        problems.append(f"onnxruntime unavailable: {backends['onnxruntime']['error']}")
    elif "CPUExecutionProvider" not in backends["onnxruntime"]["available_providers"]:
        problems.append("onnxruntime has no CPUExecutionProvider")
    if "error" in backends["openvino"]:
        problems.append(f"openvino unavailable: {backends['openvino']['error']}")
    elif "CPU" not in backends["openvino"]["available_devices"]:
        problems.append("openvino has no CPU device")
    if "error" in backends["opencv"]:
        problems.append(f"opencv unavailable: {backends['opencv']['error']}")
    for name in ("fast-alpr", "fast-plate-ocr", "open-image-models"):
        if info["packages"].get(name) is None:
            problems.append(f"candidate package not installed: {name}")
    return problems
