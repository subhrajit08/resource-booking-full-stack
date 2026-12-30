#!/usr/bin/env sh
set -eu

API_BASE_URL="${API_BASE_URL:-http://localhost:4000}"
DEMO_WEBHOOK_SECRET="${DEMO_WEBHOOK_SECRET:-dev_demo_webhook_secret}"
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

run_k6() {
  script_name="$1"
  echo "==> Running ${script_name}..."
  if command -v k6 >/dev/null 2>&1; then
    k6 run \
      -e "API_BASE_URL=${API_BASE_URL}" \
      -e "DEMO_WEBHOOK_SECRET=${DEMO_WEBHOOK_SECRET}" \
      "${SCRIPT_DIR}/${script_name}"
  elif command -v docker >/dev/null 2>&1; then
    docker compose --profile loadtest run --rm k6 run "/scripts/${script_name}"
  else
    echo "Error: neither 'k6' nor 'docker' is installed." >&2
    exit 1
  fi
}

run_k6 "contention-200.js"
run_k6 "checkout-p95.js"
run_k6 "webhook-idempotency.js"

echo "All SeatLock k6 load tests passed."
