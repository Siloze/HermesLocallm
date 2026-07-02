#!/usr/bin/env bash
set -euo pipefail

cd /srv/hermes/service

HERMES_HOME="${HERMES_HOME:-/var/lib/hermes/home}"
mkdir -p "${HERMES_HOME}/profiles" "${HERMES_HOME}/.cache" "${HERMES_HOME}/.local/share"

if command -v hermes >/dev/null 2>&1; then
  hermes --help >/dev/null || true
fi

# Runtime imports resolve only from the backend package itself.
export PYTHONPATH="/srv/hermes/service/srcs/backend:${PYTHONPATH:-}"

exec python -m uvicorn srcs.main:app \
  --host "${API_HOST:-0.0.0.0}" \
  --port "${API_PORT:-7200}" \
  --log-level "$(printf '%s' "${LOG_LEVEL:-INFO}" | tr '[:upper:]' '[:lower:]')"
