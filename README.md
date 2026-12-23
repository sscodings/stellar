# Bulwark

Multi-source SEP-40 aggregating oracle for Blend v2 lending pools on Stellar/Soroban — built for the Stellar Hacks: Full Orbit hackathon.

## What's Built

- **Step 1 — Oracle core + live dashboard**
  - **`bulwark_oracle`** — SEP-40-compatible contract that reads multiple independent feeds (Reflector, RedStone, or stand-ins), normalizes decimals and timestamps, drops stale/failing quotes, excludes outliers beyond the warning band, and reports a confidence tier (`GREEN = 0`, `AMBER = 1`, `RED = 2`). Fewer than `min_agree` agreeing fresh sources returns `None`.
  - **`chaos_feed`** — **DEMO ONLY** controllable SEP-40-shaped feed used to replay thin-market manipulation attacks on testnet.
  - **Live dashboard (`app/`)** — polls on-chain state every 5 s via Soroban RPC simulation (no wallet needed) with a horizontal SVG price-band chart, sources table, history strip, and demo attack panel wired to `keeper/server.mjs`.
- **Step 2 — Private Blend v2 Pools A & B + exploit replay**
  - Private Blend v2 stack deployed on Stellar Testnet from official WASMs (`blend-utils/wasm_v1`, `wasm_v2`) with mock SAC tokens (`tUSTRY`, `tUSDC`, `tXLM`) and private backstop tokens (`bBLND`, `bUSDC`).
  - **Pool A (stock):** reads `chaos_feed` directly (single thin feed).
  - **Pool B (protected):** reads `bulwark_oracle`, which cross-checks `chaos_feed` against two DEMO stand-in reference feeds (`ref_feed_1`, `ref_feed_2`).
  - **Replay scripts (`replay/`):** live testnet replays of **S1** (YieldBlox ×100 over-borrow) and **S2** (−45% mirror wrongful liquidation), plus **4 Shield design experiments** (`experiments.mjs`).
  - **Exploit Replay dashboard tab:** side-by-side Pool A vs Pool B live oracle prices, Alice/Bob positions & health factors, verdicts, tx-linked step logs, and server-backed **Run S1**, **Run S2**, **Reset** buttons.

## Repo Layout

```
oracle-shield/
├── contracts/
│   └── contracts/
│       ├── bulwark_oracle/   # SEP-40 aggregating oracle contract + tests
│       └── chaos_feed/       # DEMO ONLY controllable test feed + tests
├── deployments/
│   └── testnet.json          # Public testnet IDs (oracles, mock tokens, Blend stack, Pools A & B)
├── scripts/
│   ├── deploy.sh             # Step 1: deploy Bulwark + ChaosFeed, configure live XLM
│   └── deploy-step2.mjs      # Step 2: mock tokens, ref feeds, private Blend v2 stack, Pools A & B
├── keeper/
│   ├── lib.mjs               # Shared RPC simulation & runtime signing helpers
│   ├── readPrices.mjs        # Original Reflector smoke-test reader
│   ├── readBulwark.mjs       # Print Bulwark tier, lastprice & per-source quotes
│   ├── chaos.mjs             # CLI: set | spike | drop | stale | clear | reset
│   └── server.mjs            # Localhost-only HTTP server for dashboard attacks & replays
├── replay/
│   ├── lib.mjs               # Shared Blend SDK + feed helpers
│   ├── s1.mjs                # YieldBlox ×100 over-borrow replay (A | B)
│   ├── s2.mjs                # −45% mirror wrongful liquidation replay (A | B)
│   ├── reset.mjs             # Reset mock feeds & clean user positions
│   ├── refresh.mjs           # Refresh ref_feed_1 & ref_feed_2 timestamps
│   ├── experiments.mjs       # 4 Shield design experiments (results -> replay/results/experiments.json)
│   └── results/              # Machine-readable JSON verdicts & tx hashes
├── app/                      # Vite + React + TypeScript live dashboard (Oracle + Exploit Replay tabs)
├── STATUS.md                 # Study findings, results, experiments, limitations, open questions
└── README.md
```

(`blend-utils/` is a local reference clone and is git-ignored.)

## Prerequisites (WSL Ubuntu)

- Rust >= 1.84 with `wasm32v1-none` target
- Stellar CLI `30.x` with funded testnet identities `alice`, `bob` (plus `issuer`, `lp` created by `deploy-step2.mjs`)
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

## Run Step 1 (Live XLM Oracle)

```bash
cd ~/oracle-shield/keeper
node readBulwark.mjs XLM
node readBulwark.mjs REDTEST
node chaos.mjs spike 100 && node readBulwark.mjs XLM
node chaos.mjs reset && node readBulwark.mjs XLM
```

## Run Step 2 (Exploit Replay on Pools A & B)

```bash
cd ~/oracle-shield

# S1: YieldBlox ×100 over-borrow replay
node replay/s1.mjs A     # Pool A (stock) -> POOL DRAINED (~$939k borrowed)
node replay/s1.mjs B     # Pool B (Bulwark) -> ATTACK BLOCKED (#1205)

# S2: −45% mirror wrongful liquidation replay
node replay/s2.mjs A     # Pool A (stock) -> ALICE LIQUIDATABLE (HF ~0.97, auction created)
node replay/s2.mjs B     # Pool B (Bulwark) -> ALICE SAFE (HF ~1.77, auction rejected #1211)

# Reset feeds & clean demo positions
node replay/reset.mjs

# Refresh reference feed timestamps (keeps them fresh if idle > 15 min)
node replay/refresh.mjs

# Run the 4 Shield design experiments
node replay/experiments.mjs
```

Result JSONs are written to `replay/results/`.

## Run the Live Dashboard (Oracle Guard + Exploit Replay)

Terminal 1 — local signing & replay server (`127.0.0.1:8787`, CORS limited to Vite dev origins; reads signing keys at runtime via `stellar keys show <name>` or `<NAME>_SECRET` env var):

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
- `chaos_feed`, `ref_feed_1`, and `ref_feed_2` are controllable **DEMO ONLY** stand-ins used for mock pool tokens (`tUSTRY`, `tUSDC`, `tXLM`). Real testnet oracles (**Reflector** and **RedStone**) feed live `XLM` on the Oracle Guard tab.
