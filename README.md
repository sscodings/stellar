# Bulwark

Multi-source SEP-40 aggregating oracle, smart-account Shield defense, and factory registry for Blend v2 lending pools on Stellar/Soroban — built for the Stellar Hacks: Full Orbit hackathon.

## Architecture

Bulwark protects Blend v2 lending pools in two layers:
1. **`bulwark_oracle` (protocol layer):** implements SEP-40 (`lastprice`, `decimals`, `resolution`) while internally reading multiple independent feeds, normalizing decimals/timestamps, dropping stale or failing quotes, excluding outliers beyond the warning band, and reporting a confidence tier (`GREEN = 0`, `AMBER = 1`, `RED = 2`). Fewer than `min_agree` agreeing fresh sources returns `None`, failing closed so dependent pools block borrowing and collateral withdrawals.
2. **`shield_account` + `shield_factory` (user layer):** each user can deploy one isolated `ShieldAccount` per pool through `ShieldFactory` (deterministic `sha256(owner || pool)` salt, indexed registry, no admin backdoor). The Shield owns the Blend position and exposes a permissionless `defend(keeper)` that can **only** repay debt (and delete an open liquidation auction in the same `submit`) plus pay a capped keeper tip (≤ 100 bps), bounded by both a pre-funded reserve and a rolling 24-hour spend cap (`daily_cap`).

## Scenarios

| Code | Name | Script | Pool A (stock, single thin feed) | Pool B (Bulwark Oracle + Shield) |
| --- | --- | --- | --- | --- |
| **S1** | Over-borrow (YieldBlox ×100) | `replay/s1.mjs` | `POOL DRAINED` (~$939k borrowed on $13.8k collateral) | `ATTACK BLOCKED` (AMBER, `#1205`) |
| **S2** | Wrongful liquidation (−45% drop) | `replay/s2.mjs` | `ALICE LIQUIDATABLE` (HF ~0.97, auction opened) | `ALICE SAFE` (AMBER, HF ~1.77, `#1211`) |
| **S3** | Blackout (fail-closed) | `replay/s3.mjs` | N/A (single feed cannot detect lost references) | `BLOCKED: NO SECOND SOURCE` (RED, `None`, `InvalidAction`) |
| **S4** | Honest crash (Shield defense) | `replay/shield.mjs` | Unprotected loan drops to HF `1.275` | `DEFENDED` (factory Shield repays, HF `1.275 → 1.60`, 24h cap tracked) |

## Repo Layout

```
oracle-shield/
├── contracts/
│   └── contracts/
│       ├── bulwark_oracle/   # SEP-40 aggregating oracle + 11 tests
│       ├── chaos_feed/       # DEMO ONLY controllable test feed + 1 test
│       ├── shield_account/   # Smart account with 24h spend cap + 19 tests
│       └── shield_factory/   # Per-(owner, pool) factory & registry + 2 tests
├── deployments/
│   └── testnet.json          # Public testnet IDs (oracles, mock tokens, Pools A & B, factory)
├── scripts/
│   ├── deploy.sh             # Step 1: Bulwark + ChaosFeed + live XLM config
│   ├── deploy-step2.mjs      # Step 2: mock tokens, ref feeds, private Blend v2 Pools A & B
│   ├── deploy-step4.mjs      # Step 4: upload Shield WASM & deploy ShieldFactory
│   └── demo.sh               # One-command end-to-end demo (S1–S4 + summary.html/json)
├── keeper/
│   ├── lib.mjs               # Shared RPC simulation & runtime signing helpers
│   ├── readBulwark.mjs       # Print Bulwark tier, lastprice & quotes
│   ├── chaos.mjs             # CLI: set | spike | drop | stale | clear | reset
│   ├── autodefend.mjs        # Keeper bot (discovers Shields from ShieldFactory)
│   └── server.mjs            # Localhost-only HTTP server for dashboard actions
├── replay/
│   ├── lib.mjs               # Shared Blend SDK + feed helpers
│   ├── s1.mjs, s2.mjs, s3.mjs, shield.mjs
│   ├── reset.mjs, refresh.mjs, experiments.mjs
│   ├── summary.mjs           # Builds replay/results/summary.json & summary.html
│   ├── verdict.mjs           # Single source of truth for S1–S4 verdicts
│   ├── verdict.test.mjs      # 25 Node unit tests
│   └── results/              # Machine-readable JSON results + summary.html
├── app/                      # Vite + React + TypeScript dashboard (Oracle, Replay, S4 Shield)
├── STATUS.md                 # Findings, test counts, addresses, results, limitations
└── README.md
```

(`blend-utils/` is a local reference clone and is git-ignored.)

## Prerequisites (WSL Ubuntu)

```bash
export PATH="$HOME/.nvm/versions/node/v24.10.0/bin:$HOME/.cargo/bin:$PATH"
export NODE_OPTIONS="--dns-result-order=ipv4first --no-network-family-autoselection"
```

## Build & Test

```bash
# Rust contracts (build shield_account first if refreshing shield_factory/testdata)
cd ~/oracle-shield/contracts
stellar contract build
cargo test

# Verdict unit tests
cd ~/oracle-shield
node --test replay/verdict.test.mjs

# Dashboard build
cd ~/oracle-shield/app
npm run build
```

## One-Command End-to-End Demo

Runs prerequisites, `refresh.mjs`, `reset.mjs`, **S1 A/B**, **S2 A/B**, **S3 B**, **S4 Shield (via factory)**, and builds self-contained `replay/results/summary.html` + `summary.json`:

```bash
cd ~/oracle-shield
bash scripts/demo.sh
```

## Individual Commands

```bash
cd ~/oracle-shield

# Deploy / update ShieldFactory
node scripts/deploy-step4.mjs

# Step 1 oracle CLI
node keeper/readBulwark.mjs XLM
node keeper/chaos.mjs spike 100 && node keeper/readBulwark.mjs XLM
node keeper/chaos.mjs reset

# Step 2–4 replays
node replay/refresh.mjs
node replay/reset.mjs
node replay/s1.mjs A
node replay/s1.mjs B
node replay/s2.mjs A
node replay/s2.mjs B
node replay/s3.mjs
node replay/shield.mjs           # or --no-defend to leave rescue to autodefend.mjs
node replay/summary.mjs

# Auto-defend keeper (discovers Shields from ShieldFactory)
node keeper/autodefend.mjs
```

## Dashboard

```bash
# Terminal 1 (local signing & replay server, 127.0.0.1:8787)
cd ~/oracle-shield/keeper && node server.mjs

# Terminal 2 (Vite dev server, http://127.0.0.1:5173)
cd ~/oracle-shield/app && npm run dev -- --host 127.0.0.1 --port 5173
```

## Honest Limitations

- **Testnet only & unaudited:** Contracts have unit/property tests and live testnet demos, not a formal security audit.
- **DEMO stand-in feeds:** `chaos_feed`, `ref_feed_1`, and `ref_feed_2` are controllable stand-ins for mock pool tokens (`tUSTRY`, `tUSDC`, `tXLM`). Real testnet oracles (**Reflector** and **RedStone**) feed live `XLM` on the Oracle tab.
- **Shield requires a confirmed price:** `defend()` relies on `health()`, which fails closed (`OracleUnavailable`) whenever Bulwark is in **RED** mode.
- **Direct token transfers:** Tokens transferred directly to a Shield (bypassing `deposit_reserve`) cannot be extracted by keepers or withdrawn via `withdraw_reserve`, so they remain safely locked unless accounted for in a future recovery method.
- **Reference feed freshness:** Mock reference feeds expire after `900` s; run `node replay/refresh.mjs` before manual demos if idle > 15 min.
