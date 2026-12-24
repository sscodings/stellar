#!/usr/bin/env bash
set -uo pipefail

# Bulwark one-command end-to-end demo runner on Stellar Testnet.
# Usage: bash scripts/demo.sh

START_TS=$(date +%s)
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$HOME/.nvm/versions/node/v24.10.0/bin:$HOME/.cargo/bin:$PATH"
export NODE_OPTIONS="${NODE_OPTIONS:---dns-result-order=ipv4first --no-network-family-autoselection}"

cd "$ROOT_DIR"

echo "=== 1. Prerequisites ==="
for cmd in node stellar python3; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "ERROR: required command '$cmd' not found on PATH." >&2
    exit 1
  fi
done
if [[ ! -f deployments/testnet.json ]]; then
  echo "ERROR: deployments/testnet.json missing." >&2
  exit 1
fi
RPC_URL="$(python3 -c "import json; print(json.load(open('deployments/testnet.json'))['rpcUrl'])")"
if ! curl -sS --max-time 8 -X POST -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' "$RPC_URL" | grep -q '"healthy"'; then
  echo "ERROR: Soroban RPC ($RPC_URL) not healthy or unreachable." >&2
  exit 1
fi
echo "OK: node $(node -v), stellar $(stellar --version | head -n 1), RPC healthy."

RUN_START_MS="$(node -e 'console.log(Date.now())')"
echo ""
echo "=== 1a. Clearing previous S1-S4 result files ==="
rm -f replay/results/s1-A.json \
      replay/results/s1-B.json \
      replay/results/s2-A.json \
      replay/results/s2-B.json \
      replay/results/s3-B.json \
      replay/results/shield.json \
      replay/results/summary.json \
      replay/results/summary.html
echo "OK: Cleared stale result JSONs (run start ms: ${RUN_START_MS})."

FAILED=0
run_step() {
  local label="$1"
  shift
  echo ""
  echo "=== $label ==="
  if "$@"; then
    echo "OK: $label"
  else
    echo "FAIL: $label (continuing demo)" >&2
    FAILED=1
  fi
}

run_step "1b. Ensure demo accounts hold mock tokens" node replay/topup.mjs
run_step "2. Refresh reference feeds" node replay/refresh.mjs
run_step "3. Reset mock feeds & clean positions" node replay/reset.mjs
run_step "4. S1 Over-borrow — Pool A (stock)" node replay/s1.mjs A
run_step "5. S1 Over-borrow — Pool B (Bulwark)" node replay/s1.mjs B
run_step "6. S2 Wrongful liquidation — Pool A (stock)" node replay/s2.mjs A
run_step "7. S2 Wrongful liquidation — Pool B (Bulwark)" node replay/s2.mjs B
run_step "8. S3 Blackout (fail-closed) — Pool B" node replay/s3.mjs
run_step "9. S4 Honest crash (Shield defense via factory) — Pool B" node replay/shield.mjs
run_step "10. Generate summary.json & summary.html" node replay/summary.mjs --min-time "$RUN_START_MS"

END_TS=$(date +%s)
ELAPSED=$((END_TS - START_TS))
echo ""
echo "Total demo elapsed time: ${ELAPSED}s"

if [[ "$FAILED" -ne 0 ]]; then
  echo "Demo finished with failures (see summary above)." >&2
  exit 1
fi
echo "Demo completed cleanly!"
