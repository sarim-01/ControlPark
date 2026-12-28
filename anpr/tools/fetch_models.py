"""Downloads registered model weights into anpr/models/ and verifies them.

    uv run python tools/fetch_models.py                 # all models
    uv run python tools/fetch_models.py yolox-nano-coco # selected ids
    uv run python tools/fetch_models.py --pin           # write sha256 of newly downloaded files into the registry

A file whose registry sha256 is set must match it exactly (the download is deleted otherwise). A file with
no pinned hash is reported and only pinned with --pin (trust on first use, recorded in the registry).
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
import urllib.request
from pathlib import Path

from controlpark_anpr.models import MODELS_DIR, REGISTRY_PATH, load_registry, sha256_file


def download(url: str, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    request = urllib.request.Request(url, headers={"User-Agent": "controlpark-fetch-models"})
    with urllib.request.urlopen(request, timeout=120) as response, tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as tmp:
        while chunk := response.read(1 << 20):
            tmp.write(chunk)
    Path(tmp.name).replace(target)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("ids", nargs="*")
    parser.add_argument("--pin", action="store_true", help="record sha256 for files that have none")
    args = parser.parse_args(argv)
    registry = load_registry()
    wanted = args.ids or list(registry)
    unknown = [i for i in wanted if i not in registry]
    if unknown:
        print(f"unknown model ids: {unknown}", file=sys.stderr)
        return 2
    raw = json.loads(REGISTRY_PATH.read_text(encoding="utf-8"))
    entries = {e["id"]: e for e in raw["models"]}
    problems = 0
    for model_id in wanted:
        spec = registry[model_id]
        for url, name, key in ((spec.url, spec.file, "sha256"), (spec.config_url, spec.config_file, "config_sha256")):
            if not url or not name:
                continue
            target = MODELS_DIR / name
            if not target.is_file():
                print(f"downloading {model_id}: {url}")
                download(url, target)
            actual = sha256_file(target)
            expected = entries[model_id].get(key)
            size_mb = target.stat().st_size / 1e6
            if expected is None:
                if args.pin:
                    entries[model_id][key] = actual
                    print(f"PINNED   {name} {size_mb:.1f} MB sha256={actual}")
                else:
                    print(f"UNPINNED {name} {size_mb:.1f} MB sha256={actual} (rerun with --pin to record)")
            elif actual == expected:
                print(f"OK       {name} {size_mb:.1f} MB")
            else:
                target.unlink()
                print(f"MISMATCH {name}: expected {expected}, got {actual} — file deleted", file=sys.stderr)
                problems += 1
    if args.pin:
        REGISTRY_PATH.write_text(json.dumps(raw, indent=2) + "\n", encoding="utf-8")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
