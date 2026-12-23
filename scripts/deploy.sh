#!/usr/bin/env bash
set -euo pipefail

# Deploy ChaosFeed and BulwarkOracle to Stellar Testnet and configure XLM.
# Public contract IDs are written to deployments/testnet.json (safe to commit).
# Signing identity defaults to `alice` (override with DEPLOYER_IDENTITY env var).

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONTRACTS_DIR="$ROOT_DIR/contracts"
DEPLOY_FILE="$ROOT_DIR/deployments/testnet.json"
IDENTITY="${DEPLOYER_IDENTITY:-alice}"
NETWORK="${NETWORK:-testnet}"
FORCE_REDEPLOY="${FORCE_REDEPLOY:-0}"

REFLECTOR_ID="CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63"
REDSTONE_MULTI_ID="CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3"
MAX_AGE_S=900
BAND_OK_BPS=100
BAND_WARN_BPS=300
MIN_AGREE=2

export PATH="$HOME/.cargo/bin:$PATH"

mkdir -p "$ROOT_DIR/deployments"

ADMIN_ADDR="$(stellar keys address "$IDENTITY")"
XLM_SAC="$(stellar contract id asset --asset native --network "$NETWORK")"

echo "Deployer/admin ($IDENTITY): $ADMIN_ADDR"
echo "Native XLM SAC: $XLM_SAC"

EXISTING_CHAOS=""
EXISTING_BULWARK=""
if [[ -f "$DEPLOY_FILE" && "$FORCE_REDEPLOY" != "1" ]]; then
  EXISTING_CHAOS="$(python3 -c "import json,sys; d=json.load(open('$DEPLOY_FILE')); print(d.get('contracts',{}).get('chaosFeed',''))" 2>/dev/null || true)"
  EXISTING_BULWARK="$(python3 -c "import json,sys; d=json.load(open('$DEPLOY_FILE')); print(d.get('contracts',{}).get('bulwarkOracle',''))" 2>/dev/null || true)"
fi

if [[ -n "$EXISTING_CHAOS" ]]; then
  CHAOS_ID="$EXISTING_CHAOS"
  echo "Reusing existing chaos_feed: $CHAOS_ID"
else
  echo "Deploying chaos_feed..."
  CHAOS_ID="$(stellar contract deploy \
    --wasm "$CONTRACTS_DIR/target/wasm32v1-none/release/chaos_feed.wasm" \
    --source-account "$IDENTITY" \
    --network "$NETWORK" \
    -- --admin "$ADMIN_ADDR" | tail -n 1 | tr -d '[:space:]')"
  echo "Deployed chaos_feed: $CHAOS_ID"
fi

if [[ -n "$EXISTING_BULWARK" ]]; then
  BULWARK_ID="$EXISTING_BULWARK"
  echo "Reusing existing bulwark_oracle: $BULWARK_ID"
else
  echo "Deploying bulwark_oracle..."
  BULWARK_ID="$(stellar contract deploy \
    --wasm "$CONTRACTS_DIR/target/wasm32v1-none/release/bulwark_oracle.wasm" \
    --source-account "$IDENTITY" \
    --network "$NETWORK" \
    -- --admin "$ADMIN_ADDR" | tail -n 1 | tr -d '[:space:]')"
  echo "Deployed bulwark_oracle: $BULWARK_ID"
fi

echo "Reading live Reflector XLM price to seed chaos_feed..."
REFLECTOR_JSON="$(stellar contract invoke \
  --id "$REFLECTOR_ID" \
  --source-account "$IDENTITY" \
  --network "$NETWORK" \
  --send=no \
  -- lastprice --asset '{"Other":"XLM"}' | tail -n 1)"
LIVE_PRICE_14="$(python3 -c "import json,sys; print(json.loads(sys.argv[1])['price'])" "$REFLECTOR_JSON")"
echo "Live Reflector XLM price (14dp): $LIVE_PRICE_14"

echo "Seeding chaos_feed XLM price..."
stellar contract invoke \
  --id "$CHAOS_ID" \
  --source-account "$IDENTITY" \
  --network "$NETWORK" \
  -- set_price --admin "$ADMIN_ADDR" --asset '{"Other":"XLM"}' --price_14 "$LIVE_PRICE_14"

CFG_JSON="$(cat <<EOF
{"sources":[{"kind":0,"contract":"$REFLECTOR_ID","key":"XLM"},{"kind":1,"contract":"$REDSTONE_MULTI_ID","key":"XLM"},{"kind":0,"contract":"$CHAOS_ID","key":"XLM"}],"max_age_s":$MAX_AGE_S,"band_ok_bps":$BAND_OK_BPS,"band_warn_bps":$BAND_WARN_BPS,"min_agree":$MIN_AGREE}
EOF
)"

echo "Configuring bulwark_oracle for Asset::Stellar($XLM_SAC)..."
stellar contract invoke \
  --id "$BULWARK_ID" \
  --source-account "$IDENTITY" \
  --network "$NETWORK" \
  -- set_asset --admin "$ADMIN_ADDR" --asset "{\"Stellar\":\"$XLM_SAC\"}" --cfg "$CFG_JSON"

echo "Configuring bulwark_oracle for Asset::Other(XLM)..."
stellar contract invoke \
  --id "$BULWARK_ID" \
  --source-account "$IDENTITY" \
  --network "$NETWORK" \
  -- set_asset --admin "$ADMIN_ADDR" --asset '{"Other":"XLM"}' --cfg "$CFG_JSON"

# Also configure a RED-demo asset (1 live source + 1 unconfigured source, min_agree=2)
RED_DEMO_CFG="$(cat <<EOF
{"sources":[{"kind":0,"contract":"$REFLECTOR_ID","key":"XLM"},{"kind":0,"contract":"$CHAOS_ID","key":"REDTEST"}],"max_age_s":$MAX_AGE_S,"band_ok_bps":$BAND_OK_BPS,"band_warn_bps":$BAND_WARN_BPS,"min_agree":2}
EOF
)"
echo "Configuring bulwark_oracle for Asset::Other(REDTEST) (1-source RED demonstration)..."
stellar contract invoke \
  --id "$BULWARK_ID" \
  --source-account "$IDENTITY" \
  --network "$NETWORK" \
  -- set_asset --admin "$ADMIN_ADDR" --asset '{"Other":"REDTEST"}' --cfg "$RED_DEMO_CFG"

DEPLOYED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
cat > "$DEPLOY_FILE" <<EOF
{
  "network": "$NETWORK",
  "rpcUrl": "https://soroban-testnet.stellar.org",
  "networkPassphrase": "Test SDF Network ; September 2015",
  "explorerBase": "https://stellar.expert/explorer/testnet",
  "deployedAt": "$DEPLOYED_AT",
  "admin": "$ADMIN_ADDR",
  "assets": {
    "XLM": {
      "symbol": "XLM",
      "sac": "$XLM_SAC",
      "decimals": 14,
      "maxAgeS": $MAX_AGE_S,
      "bandOkBps": $BAND_OK_BPS,
      "bandWarnBps": $BAND_WARN_BPS,
      "minAgree": $MIN_AGREE,
      "sources": [
        { "index": 0, "name": "Reflector", "kind": 0, "contract": "$REFLECTOR_ID", "key": "XLM", "label": "CEX/DEX SEP-40" },
        { "index": 1, "name": "RedStone", "kind": 1, "contract": "$REDSTONE_MULTI_ID", "key": "XLM", "label": "Multi-feed (8dp, ms)" },
        { "index": 2, "name": "ChaosFeed", "kind": 0, "contract": "$CHAOS_ID", "key": "XLM", "label": "Demo stand-in" }
      ]
    }
  },
  "contracts": {
    "bulwarkOracle": "$BULWARK_ID",
    "chaosFeed": "$CHAOS_ID",
    "reflector": "$REFLECTOR_ID",
    "redstoneMulti": "$REDSTONE_MULTI_ID"
  },
  "redDemoAsset": "REDTEST"
}
EOF

echo "Wrote $DEPLOY_FILE"
cat "$DEPLOY_FILE"
