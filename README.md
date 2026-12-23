# Bulwark

Multi-source SEP-40 aggregating oracle for Blend lending pools on Stellar/Soroban — built for the Stellar Hacks: Full Orbit hackathon.

Step 1 of N delivers:
- **`bulwark_oracle`** — SEP-40-compatible contract that reads Reflector, RedStone, and ChaosFeed (or any configured mix), normalizes decimals and timestamps, drops stale/failing quotes, excludes outliers beyond the warning band, and reports a confidence tier (`GREEN = 0`, `AMBER = 1`, `RED = 2`). When fewer than `min_agree` fresh agreeing sources remain, `lastprice` returns `None` so Blend refuses price-dependent actions.
- **`chaos_feed`** — **DEMO ONLY** controllable SEP-40-shaped feed used to replay thin-market manipulation attacks on testnet.
- **Unit & property tests** — 12 Soroban host tests (`cargo test`).
- **Deploy & keeper CLI/server** — `scripts/deploy.sh`, `keeper/readBulwark.mjs`, `keeper/chaos.mjs`, and localhost-only signing server `keeper/server.mjs`.
- **Live dashboard** — Vite + React + TypeScript app in `app/` that reads on-chain state via Soroban RPC simulation (no wallet needed) and triggers demo attacks through `keeper/server.mjs`.

## Repo Layout

```
oracle-shield/
├── contracts/
│   ├── Cargo.toml
│   └── contracts/
│       ├── bulwark_oracle/   # SEP-40 aggregating oracle contract + tests
│       └── chaos_feed/       # DEMO ONLY controllable test feed + tests
├── deployments/
│   └── testnet.json          # Public testnet contract IDs & XLM source config
├── scripts/
│   └── deploy.sh             # Idempotent testnet deploy + asset configuration
├── keeper/
│   ├── lib.mjs               # Shared RPC simulation & signing helpers
│   ├── readPrices.mjs        # Original Reflector smoke-test reader
│   ├── readBulwark.mjs       # Print Bulwark tier, lastprice & per-source quotes
│   ├── chaos.mjs             # CLI: set | spike | drop | stale | clear | reset
│   └── server.mjs            # Localhost-only HTTP server for dashboard attacks
├── app/                      # Vite + React + TypeScript live dashboard
├── STATUS.md                 # Study findings, test results, limitations, open questions
└── README.md
```

(`blend-utils/` is a local reference clone and is git-ignored.)

## Prerequisites (WSL Ubuntu)

- Rust >= 1.84 with `wasm32v1-none` target (`rustup target add wasm32v1-none`)
- Stellar CLI `30.x` with funded testnet identity `alice`
- Node v24 (via nvm at `~/.nvm/versions/node/v24.10.0/bin` if not on default `PATH`)

Set these in WSL before running Node commands:

```bash
export PATH="$HOME/.nvm/versions/node/v24.10.0/bin:$HOME/.cargo/bin:$PATH"
export NODE_OPTIONS="--dns-result-order=ipv4first --no-network-family-autoselection"
```

## Build & Test Contracts

```bash
cd ~/oracle-shield/contracts
cargo test
stellar contract build
```

## Deploy to Testnet

Uses `alice` as admin by default (never stores or commits secret keys):

```bash
cd ~/oracle-shield
./scripts/deploy.sh
```

Contract IDs are written to `deployments/testnet.json`. Set `FORCE_REDEPLOY=1` to deploy fresh contract instances instead of reusing existing IDs.

## Read & Attack via CLI

```bash
cd ~/oracle-shield/keeper

# Read Bulwark XLM (Asset::Stellar native SAC, same call Blend makes)
node readBulwark.mjs XLM

# Read the 1-source RED demo asset
node readBulwark.mjs REDTEST

# Replay attacks on ChaosFeed (DEMO ONLY stand-in)
node chaos.mjs spike 100
node chaos.mjs drop 45
node chaos.mjs stale
node chaos.mjs reset
```

Or invoke directly with Stellar CLI:

```bash
ORACLE=$(python3 -c "import json; print(json.load(open('deployments/testnet.json'))['contracts']['bulwarkOracle'])")
XLM_SAC=$(python3 -c "import json; print(json.load(open('deployments/testnet.json'))['assets']['XLM']['sac'])")

stellar contract invoke --id "$ORACLE" --source-account alice --network testnet --send=no -- tier --asset "{\"Stellar\":\"$XLM_SAC\"}"
stellar contract invoke --id "$ORACLE" --source-account alice --network testnet --send=no -- lastprice --asset "{\"Stellar\":\"$XLM_SAC\"}"
stellar contract invoke --id "$ORACLE" --source-account alice --network testnet --send=no -- quotes --asset "{\"Stellar\":\"$XLM_SAC\"}"
```

## Run the Live Dashboard

Terminal 1 — local signing server (`127.0.0.1:8787`, CORS restricted to Vite dev origins; reads `alice`'s secret at runtime via `stellar keys show alice` or `ALICE_SECRET`):

```bash
export PATH="$HOME/.nvm/versions/node/v24.10.0/bin:$HOME/.cargo/bin:$PATH"
export NODE_OPTIONS="--dns-result-order=ipv4first --no-network-family-autoselection"
cd ~/oracle-shield/keeper
node server.mjs
```

Terminal 2 — dashboard (`http://127.0.0.1:5173`):

```bash
export PATH="$HOME/.nvm/versions/node/v24.10.0/bin:$HOME/.cargo/bin:$PATH"
export NODE_OPTIONS="--dns-result-order=ipv4first --no-network-family-autoselection"
cd ~/oracle-shield/app
npm run dev -- --host 127.0.0.1 --port 5173
```

## Safety Notes

- Never commit secret keys or `.env` files.
- `ChaosFeed` is a controllable stand-in used only to replay thin-market manipulation on testnet. Reflector and RedStone are real testnet oracles.
- During quiet gaps between RedStone testnet relay pushes, RedStone exceeds `max_age_s = 900` and is correctly flagged `stale`. In that state, spiking ChaosFeed leaves only 2 disagreeing fresh sources, so Bulwark fails closed to **RED** (`lastprice = None`) rather than trusting either feed. When all 3 sources are fresh, spiking ChaosFeed excludes only ChaosFeed and reports **AMBER** with the median price unchanged.
