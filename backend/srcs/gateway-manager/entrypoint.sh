#!/usr/bin/env bash
set -euo pipefail

cd /srv/hermes/service
export PYTHONPATH="/srv/hermes/service/srcs/gateway-manager/srcs:${PYTHONPATH:-}"
export HERMES_GATEWAY_MANAGER_ROLE="${HERMES_GATEWAY_MANAGER_ROLE:-service}"
exec python -m uvicorn main:app \
  --host "${GATEWAY_MANAGER_HOST:-0.0.0.0}" \
  --port "${GATEWAY_MANAGER_PORT:-7210}" \
  --log-level "$(printf '%s' "${LOG_LEVEL:-INFO}" | tr '[:upper:]' '[:lower:]')"
