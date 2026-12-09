"""Entry point for `python -m catizen`."""

from __future__ import annotations

import sys

from catizen.cli import main

if __name__ == "__main__":
    sys.exit(main())
