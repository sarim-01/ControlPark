"""Lists the licence each installed distribution *declares* in its package metadata.

    uv run python tools/dependency_licenses.py

Declared metadata is a starting point, not a legal review: model weights are not covered here and
are tracked separately.
"""

from __future__ import annotations

import sys
from importlib import metadata


def declared_license(dist: metadata.Distribution) -> str:
    meta = dist.metadata
    expression = meta.get("License-Expression")
    if expression:
        return expression.strip()
    classifiers = [
        c.split(" :: ")[-1] for c in meta.get_all("Classifier") or [] if c.startswith("License ::")
    ]
    if classifiers:
        return " / ".join(classifiers)
    text = (meta.get("License") or "").strip()
    if text:
        first_line = text.splitlines()[0].strip()
        return first_line if len(first_line) <= 60 else first_line[:57] + "..."
    return "UNDECLARED"


def main() -> int:
    rows = sorted(
        (dist.metadata["Name"], dist.version, declared_license(dist))
        for dist in metadata.distributions()
    )
    print("| Package | Version | Declared licence |")
    print("|---|---|---|")
    for name, version, license_ in rows:
        print(f"| {name} | {version} | {license_} |")
    undeclared = [name for name, _, license_ in rows if license_ == "UNDECLARED"]
    print(f"\n{len(rows)} distributions, {len(undeclared)} undeclared: {undeclared}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
