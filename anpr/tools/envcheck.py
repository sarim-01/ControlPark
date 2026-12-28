"""Prints (and optionally saves) the environment facts attached to every Phase 0 benchmark.

    uv run python tools/envcheck.py                      # human-readable summary
    uv run python tools/envcheck.py --json reports/env-dev-laptop.json
    uv run python tools/envcheck.py --role site-box      # only on the real N100 site box

Exit code 0 = environment usable for benchmarks, 1 = a required backend/candidate is missing.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from controlpark_anpr.envinfo import ROLES, backend_problems, collect_environment


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--role", choices=ROLES, default="dev-laptop")
    parser.add_argument("--json", type=Path, help="write the full report to this file")
    args = parser.parse_args(argv)

    info = collect_environment(args.role)
    problems = backend_problems(info)

    cpu, mem, backends = info["cpu"], info["memory"], info["backends"]
    lines = [
        f"environment fingerprint : {info['fingerprint']}",
        f"machine role            : {info['machine_role']}",
        f"os                      : {info['os']['platform']}",
        f"cpu                     : {cpu['name']} ({cpu['physical_cores']} cores / {cpu['logical_cpus']} threads, {cpu['arch']})",
        f"ram                     : {mem['total_gb']} GB",
        f"python                  : {info['python']['implementation']} {info['python']['version']}",
        f"uv                      : {info['uv']}",
        "packages                : "
        + ", ".join(f"{k}={v}" for k, v in info["packages"].items() if v is not None),
        f"onnxruntime             : {backends['onnxruntime']}",
        f"openvino                : {backends['openvino']}",
        f"opencv                  : {backends['opencv']}",
    ]
    print("\n".join(lines))
    if info["machine_role"] != "site-box":
        print(
            f"note: measurements from this machine are labelled '{info['machine_role']}' and must "
            "not be presented as site-box (N100) performance."
        )

    if args.json:
        args.json.parent.mkdir(parents=True, exist_ok=True)
        args.json.write_text(json.dumps(info, indent=2) + "\n", encoding="utf-8")
        print(f"wrote {args.json}")

    for problem in problems:
        print(f"PROBLEM: {problem}", file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
