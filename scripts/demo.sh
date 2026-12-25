#!/usr/bin/env bash
set -uo pipefail

# Bulwark one-command end-to-end demo runner on Stellar Testnet.
# Usage:
#   bash scripts/demo.sh
#   bash scripts/demo.sh --only S1,S3

START_TS=$(date +%s)
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$HOME/.nvm/versions/node/v24.10.0/bin:$HOME/.cargo/bin:$PATH"
export NODE_OPTIONS="--dns-result-order=ipv4first --no-network-family-autoselection"

ONLY_RAW=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --only)
      if [[ $# -lt 2 ]]; then
        echo "ERROR: --only requires a comma-separated list (e.g. --only S1,S2,S3,S4)." >&2
        exit 1
      fi
      ONLY_RAW="$2"
      shift 2
      ;;
    --only=*)
      ONLY_RAW="${1#--only=}"
      shift
      ;;
    -h|--help)
      echo "Usage: bash scripts/demo.sh [--only S1,S2,S3,S4]"
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument '$1'. Usage: bash scripts/demo.sh [--only S1,S2,S3,S4]" >&2
      exit 1
      ;;
  esac
done

RUN_S1=0
RUN_S2=0
RUN_S3=0
RUN_S4=0
if [[ -z "$ONLY_RAW" ]]; then
  RUN_S1=1; RUN_S2=1; RUN_S3=1; RUN_S4=1
  ONLY_NORMALIZED="S1,S2,S3,S4"
else
  IFS=',' read -ra TOKENS <<< "$ONLY_RAW"
  NORM_LIST=()
  for raw_tok in "${TOKENS[@]}"; do
    tok="$(echo "$raw_tok" | tr '[:lower:]' '[:upper:]' | xargs)"
    case "$tok" in
      S1) RUN_S1=1; NORM_LIST+=("S1") ;;
      S2) RUN_S2=1; NORM_LIST+=("S2") ;;
      S3) RUN_S3=1; NORM_LIST+=("S3") ;;
      S4) RUN_S4=1; NORM_LIST+=("S4") ;;
      *)
        echo "ERROR: invalid scenario '$raw_tok' in --only. Expected comma-separated S1,S2,S3,S4." >&2
        exit 1
        ;;
    esac
  done
  if [[ ${#NORM_LIST[@]} -eq 0 ]]; then
    echo "ERROR: --only cannot be empty." >&2
    exit 1
  fi
  ONLY_NORMALIZED="$(IFS=,; echo "${NORM_LIST[*]}")"
fi

cd "$ROOT_DIR"

RUN_LOG="$(mktemp -t bulwark-demo.XXXXXX.log)"
trap 'rm -f "$RUN_LOG"' EXIT

echo "=== 1. Prerequisites ==="
echo "Scenarios: ${ONLY_NORMALIZED}"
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
if ! curl -sS --max-time 8 --retry 2 --retry-delay 1 -X POST -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' "$RPC_URL" | grep -q '"healthy"'; then
  echo "ERROR: Soroban RPC ($RPC_URL) not healthy or unreachable." >&2
  exit 1
fi
echo "OK: node $(node -v), stellar $(stellar --version | head -n 1), RPC healthy."

RUN_START_MS="$(node -e 'console.log(Date.now())')"
echo ""
echo "=== 1a. Clearing previous result files (${ONLY_NORMALIZED}) ==="
rm -f replay/results/summary.json replay/results/summary.html
if [[ "$RUN_S1" -eq 1 ]]; then rm -f replay/results/s1-A.json replay/results/s1-B.json replay/results/s1-A.failed.json replay/results/s1-B.failed.json; fi
if [[ "$RUN_S2" -eq 1 ]]; then rm -f replay/results/s2-A.json replay/results/s2-B.json replay/results/s2-A.failed.json replay/results/s2-B.failed.json; fi
if [[ "$RUN_S3" -eq 1 ]]; then rm -f replay/results/s3-B.json replay/results/s3-B.failed.json; fi
if [[ "$RUN_S4" -eq 1 ]]; then rm -f replay/results/shield.json; fi
echo "OK: Cleared stale result JSONs (run start ms: ${RUN_START_MS})."

FAILED=0
SCENARIO_RETRIES=0

run_step() {
  local label="$1"
  shift
  local t0 t1 dt rc
  t0=$(date +%s)
  echo ""
  echo "=== $label ==="
  "$@" 2>&1 | tee -a "$RUN_LOG"
  rc=${PIPESTATUS[0]}
  t1=$(date +%s)
  dt=$((t1 - t0))
  if [[ "$rc" -eq 0 ]]; then
    echo "OK: $label (${dt}s)"
  else
    echo "FAIL: $label (exit ${rc}, ${dt}s; continuing demo)" >&2
    FAILED=1
  fi
}

run_scenario() {
  local label="$1"
  shift
  local t0 t1 t2 dt1 dt2 dtr rc1 rc2
  t0=$(date +%s)
  echo ""
  echo "=== $label (attempt 1) ==="
  "$@" 2>&1 | tee -a "$RUN_LOG"
  rc1=${PIPESTATUS[0]}
  t1=$(date +%s)
  dt1=$((t1 - t0))
  if [[ "$rc1" -eq 0 ]]; then
    echo "OK: $label (${dt1}s)"
    return 0
  fi

  SCENARIO_RETRIES=$((SCENARIO_RETRIES + 1))
  echo "WARN: $label attempt 1 failed (exit ${rc1}, ${dt1}s) — running replay/refresh.mjs then retrying once..." >&2

  local rt0 rt1
  rt0=$(date +%s)
  echo "--- Refreshing reference feeds before retry of $label ---"
  node replay/refresh.mjs 2>&1 | tee -a "$RUN_LOG"
  rt1=$(date +%s)
  dtr=$((rt1 - rt0))
  echo "--- Refresh finished (${dtr}s) ---"

  echo ""
  echo "=== $label (attempt 2) ==="
  t1=$(date +%s)
  "$@" 2>&1 | tee -a "$RUN_LOG"
  rc2=${PIPESTATUS[0]}
  t2=$(date +%s)
  dt2=$((t2 - t1))
  if [[ "$rc2" -eq 0 ]]; then
    echo "OK: $label (succeeded on attempt 2: ${dt2}s, total $((t2 - t0))s)"
    return 0
  fi

  echo "FAIL: $label attempt 2 failed (exit ${rc2}, ${dt2}s, total $((t2 - t0))s; continuing demo)" >&2
  FAILED=1
  return 1
}

run_step "1b. Ensure demo accounts hold mock tokens" node replay/topup.mjs
run_step "2. Refresh reference feeds" node replay/refresh.mjs
run_step "3. Reset mock feeds & clean positions" node replay/reset.mjs

if [[ "$RUN_S1" -eq 1 ]]; then
  run_scenario "4. S1 Over-borrow — Pool A (stock)" node replay/s1.mjs A
  run_scenario "5. S1 Over-borrow — Pool B (Bulwark)" node replay/s1.mjs B
fi
if [[ "$RUN_S2" -eq 1 ]]; then
  run_scenario "6. S2 Wrongful liquidation — Pool A (stock)" node replay/s2.mjs A
  run_scenario "7. S2 Wrongful liquidation — Pool B (Bulwark)" node replay/s2.mjs B
fi
if [[ "$RUN_S3" -eq 1 ]]; then
  run_scenario "8. S3 Blackout (fail-closed) — Pool B" node replay/s3.mjs
fi
run_step_nonfatal() {
  local label="$1"
  shift
  local t0 t1 dt rc
  t0=$(date +%s)
  echo ""
  echo "=== $label (non-fatal) ==="
  "$@" 2>&1 | tee -a "$RUN_LOG"
  rc=${PIPESTATUS[0]}
  t1=$(date +%s)
  dt=$((t1 - t0))
  if [[ "$rc" -eq 0 ]]; then
    echo "OK: $label (${dt}s)"
  else
    echo "WARN: $label exited ${rc} (${dt}s; non-fatal, continuing demo)" >&2
  fi
}

if [[ "$RUN_S4" -eq 1 ]]; then
  run_scenario "9. S4 Honest crash (Shield defense via factory) — Pool B" node replay/shield.mjs
fi

run_step_nonfatal "9b. Live oracle check (BTC + BTCDEMO spike/reset)" node replay/liveOracleCheck.mjs

SUMMARY_ARGS=(--min-time "$RUN_START_MS")
if [[ -n "$ONLY_RAW" ]]; then
  SUMMARY_ARGS+=(--only "$ONLY_NORMALIZED")
fi
run_step "10. Generate summary.json & summary.html" node replay/summary.mjs "${SUMMARY_ARGS[@]}"

RPC_RETRIES="$(grep -c '^\[retry\]' "$RUN_LOG" || true)"
END_TS=$(date +%s)
ELAPSED=$((END_TS - START_TS))
echo ""
echo "RPC/HTTP retries fired: ${RPC_RETRIES}"
echo "Scenario retries (refresh+rerun): ${SCENARIO_RETRIES}"
echo "Total demo elapsed time: ${ELAPSED}s"

if [[ "$FAILED" -ne 0 ]]; then
  echo "Demo finished with failures (see summary above)." >&2
  exit 1
fi
echo "Demo completed cleanly!"
