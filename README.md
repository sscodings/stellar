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
│       ├── chaos_feed/       # DEMO ONLY controllable test feed + tests
│       └── shield_account/   # Single-owner Shield Account contract + tests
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
│   ├── shield.mjs            # Shield Account honest crash defense replay (Pool B)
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

## Step 3 — Shield Account (`shield_account`)

`shield_account` is a single-owner Soroban smart account that owns a Blend v2 position and lets any keeper rescue it during an honest price crash without giving the keeper custody of collateral or borrow rights:

- **Owner-only:** `supply_collateral`, `borrow`, `repay` (refunds any excess above debt to `owner`), `withdraw_collateral`, `deposit_reserve`, `withdraw_reserve`, `set_params`, `pause`, `unpause`.
- **Permissionless:** `health()` and `defend(keeper)`.
- **`defend(keeper)` behavior:**
  - Does nothing unless `health() < trigger_hf`.
  - Fails safely when paused, when the oracle returns `None` (`RED`), or when the reserve is empty.
  - Computes the `Repay` amount needed to restore `target_hf`, capped by `max_repay`, current debt, and `reserve` (with `repay + tip <= reserve`, `tip_bps <= 100`).
  - Bundles `DeleteLiquidationAuction` with `Repay` in the same `pool.submit()` if an open liquidation auction exists.
  - Emits `DefendEvent` on every call.

Run the Pool B honest-crash replay on testnet:

```bash
cd ~/oracle-shield
node replay/shield.mjs
```

The script deploys a fresh `ShieldAccount` on Pool B, supplies `100,000` tXLM, borrows `5,000` tUSDC, funds a `1,500` tUSDC reserve, lowers all three tXLM feeds to `$0.085` (HF `1.77 -> 1.275`), calls `defend(bob)`, verifies `repaid > 0` and `hfAfter >= 1.59`, and writes `replay/results/shield.json`.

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

## Limitations

- **Mock feeds for mock tokens:** `chaos_feed`, `ref_feed_1`, and `ref_feed_2` are controllable demo stand-ins used for mock pool tokens (`tUSTRY`, `tUSDC`, `tXLM`) in Pools A & B and Shield replays.
- **Oracle timestamp aggregation:** `bulwark_oracle` currently reports the newest agreeing source timestamp in `lastprice` rather than the oldest agreeing timestamp.
- **Not audited:** `bulwark_oracle`, `chaos_feed`, and `shield_account` have not undergone a formal security audit.
- **Testnet only:** All deployments, scripts, and dashboard configurations target Stellar Testnet.

## Safety Notes

- Never commit secret keys or `.env` files.
- `chaos_feed`, `ref_feed_1`, and `ref_feed_2` are controllable **DEMO ONLY** stand-ins used for mock pool tokens (`tUSTRY`, `tUSDC`, `tXLM`). Real testnet oracles (**Reflector** and **RedStone**) feed live `XLM` on the Oracle Guard tab.
