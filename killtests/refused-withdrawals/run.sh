#!/usr/bin/env bash
# Kill test: refused Blend withdrawals on mainnet. See README.md.
set -euo pipefail
cd "$(dirname "$0")"
python3 -m venv .venv >/dev/null
.venv/bin/pip -q install -r requirements.txt
.venv/bin/python -I scan.py stress  2026-02-22 61340371 61341900 "${WORKERS:-24}"
.venv/bin/python -I scan.py control 2026-02-15 61236297 61237826 "${WORKERS:-24}"
.venv/bin/python -I summarize.py
