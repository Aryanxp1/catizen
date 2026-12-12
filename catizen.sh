#!/bin/sh
# CATIZEN launcher (macOS/Linux):  ./catizen.sh demo | ./catizen.sh d --fast | ./catizen.sh (interactive shell, type / for commands)
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PY="$DIR/.venv/bin/python"
[ -x "$PY" ] || PY="${PYTHON:-python3}"
PYTHONPATH="$DIR${PYTHONPATH:+:$PYTHONPATH}" exec "$PY" -m catizen "$@"
