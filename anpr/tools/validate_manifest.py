"""Validates an evaluation manifest (and, by default, the image files it references).

    uv run python tools/validate_manifest.py datasets/example-v1/manifest.json
    uv run python tools/validate_manifest.py path/to/manifest.json --no-files

Exit code 0 = valid, 1 = problems found (each printed on its own line).
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from controlpark_anpr.manifest import validate_manifest


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--no-files", action="store_true", help="skip file existence/sha256 checks")
    args = parser.parse_args(argv)

    manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
    dataset_dir = None if args.no_files else args.manifest.parent
    problems = validate_manifest(manifest, dataset_dir)
    for problem in problems:
        print(problem)
    images = manifest.get("images", []) if isinstance(manifest, dict) else []
    print(f"{args.manifest}: {len(images)} images, {len(problems)} problems")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
