"""Model registry: which weights exist, where they come from, their SHA-256 and what they may be used for.

`allowed_use` enforces the licence policy in code: `internal-evaluation` weights (licence unresolved or
informal) can only be loaded when the caller explicitly opts in, and never by a production deployment.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

ANPR_ROOT = Path(__file__).resolve().parents[1]
REGISTRY_PATH = ANPR_ROOT / "models" / "registry.json"
MODELS_DIR = ANPR_ROOT / "models"

Stage = Literal["vehicle", "plate", "ocr"]
AllowedUse = Literal["production-candidate", "internal-evaluation"]


class ModelPolicyError(RuntimeError):
    """A model's licence status does not permit the requested use."""


class ModelIntegrityError(RuntimeError):
    """A model file is missing or does not match its pinned SHA-256."""


@dataclass(frozen=True, slots=True)
class ModelSpec:
    id: str
    stage: Stage
    family: str
    file: str
    url: str
    sha256: str | None
    allowed_use: AllowedUse
    input_size: tuple[int, int] | None = None
    config_file: str | None = None
    config_url: str | None = None
    config_sha256: str | None = None

    @property
    def path(self) -> Path:
        return MODELS_DIR / self.file

    @property
    def config_path(self) -> Path | None:
        return MODELS_DIR / self.config_file if self.config_file else None


def load_registry(path: Path = REGISTRY_PATH) -> dict[str, ModelSpec]:
    data: dict[str, Any] = json.loads(path.read_text(encoding="utf-8"))
    specs: dict[str, ModelSpec] = {}
    for entry in data["models"]:
        size = entry.get("input_size")
        specs[entry["id"]] = ModelSpec(
            id=entry["id"],
            stage=entry["stage"],
            family=entry["family"],
            file=entry["file"],
            url=entry["url"],
            sha256=entry.get("sha256"),
            allowed_use=entry["allowed_use"],
            input_size=(int(size[0]), int(size[1])) if size else None,
            config_file=entry.get("config_file"),
            config_url=entry.get("config_url"),
            config_sha256=entry.get("config_sha256"),
        )
    return specs


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def resolve_model(model_id: str, *, allow_internal_evaluation: bool, registry: dict[str, ModelSpec] | None = None) -> ModelSpec:
    """Returns a verified, policy-checked model spec ready to load."""
    specs = registry if registry is not None else load_registry()
    if model_id not in specs:
        raise KeyError(f"unknown model {model_id!r}; registered: {sorted(specs)}")
    spec = specs[model_id]
    if spec.allowed_use == "internal-evaluation" and not allow_internal_evaluation:
        raise ModelPolicyError(
            f"model {model_id!r} is licensed for internal evaluation only; "
            "set allow_internal_evaluation explicitly for benchmarks, never for a site deployment"
        )
    for file_path, expected in ((spec.path, spec.sha256), (spec.config_path, spec.config_sha256)):
        if file_path is None:
            continue
        if not file_path.is_file():
            raise ModelIntegrityError(f"{file_path.name} not downloaded; run: uv run python tools/fetch_models.py {model_id}")
        if expected is None:
            raise ModelIntegrityError(f"{file_path.name} has no pinned sha256 in the registry")
        actual = sha256_file(file_path)
        if actual != expected:
            raise ModelIntegrityError(f"{file_path.name} sha256 mismatch: expected {expected}, got {actual}")
    return spec
