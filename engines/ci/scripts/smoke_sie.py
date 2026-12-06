"""Run CATIZEN_CI Quickstart parity + cookbook SIE smoke checks against SIE Serverless."""

from __future__ import annotations

from pathlib import Path

from catizen_ci.cli import print_doctor_report
from catizen_ci.sie import DEFAULT_MODELS_PATH, run_doctor


def main() -> int:
    """Execute live SIE doctor via the central ``CatizenSIE`` wrapper."""
    report = run_doctor(
        db_path=Path("data/catizen_ci.sqlite"),
        models_config_path=DEFAULT_MODELS_PATH,
        models_out_path=Path("docs/models.json"),
    )
    print_doctor_report(report)
    all_ok = all(bool(item["success"]) for item in report["checks"])
    return 0 if all_ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
