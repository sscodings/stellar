# BULWARK

## Multi-source Oracle, Fail-Closed Risk Controls & Automated Shielding on Stellar

> **Network:** Stellar Testnet  
> **Live demo:** https://bulwark-red.vercel.app  
> **Code:** https://github.com/sscodings/stellar
> 
> **Demo Video Link:** https://youtu.be/6K97y8hPibI

------------------------------------------------------------------------

## 1. What is Bulwark?

Bulwark is a Stellar/Soroban testnet prototype that explores how lending
applications can make safer decisions when external price feeds
disagree, become stale, or become unavailable.

It combines:

1. **Bulwark Oracle** — reads multiple price sources, checks
   freshness and agreement, excludes outliers, and returns a health
   tier with a price only when the configured quorum is satisfied.
2. **ChaosFeed** — a controllable test feed used to reproduce
   abnormal-price and unavailable-feed scenarios in a controlled
   testnet environment.
3. **Blend v2 demo pools** — two isolated pools used to compare a
   thin-feed baseline with an oracle-protected configuration.
4. **ShieldAccount and ShieldFactory** — an owner-controlled account
   and factory for a capped automated repayment/defence mechanism.
5. **Keeper and replay tools** — scripts and a local HTTP service for
   reads, controlled testnet scenarios, result capture, and Shield
   defence.
6. **Blackout Repay** — an optional Shield mode that repays a small,
   pre-approved amount when the oracle gives no price.
7. **React dashboard** — a landing page and three dashboard sections:
   Oracle, Exploit Replay, and Shield.

Bulwark is a **testnet research/demo project**, not a production lending
protocol or a formally audited security product.

### The problem it demonstrates

A lending protocol relies on asset prices to calculate collateral value,
borrowing capacity, and liquidation eligibility. If a price feed is
manipulated or unreliable, those calculations can become unsafe.

Bulwark's Oracle V2 checks multiple independent sources and can reject a
source that deviates too far from the agreeing group. If there are not
enough usable agreeing sources, it fails closed by returning no usable
price and a RED tier.

### Blackout Repay result (testnet)

Two Shields hold matching positions at health factor 1.20. The price
becomes unavailable, then returns 20% lower.

| | Blackout Repay OFF | Blackout Repay ON |
|---|---|---|
| Repaid during blackout | 0 | 850 tUSDC (keeper tip 4.25 tUSDC) |
| Health after price returns | 0.96 | 1.16 |
| Outcome | Liquidatable | Safe |

- `record_health`: [`caa91a73…`](https://stellar.expert/explorer/testnet/tx/caa91a739b77e97d9f095e49e8211384276744acf607c9657fdc92e07aed9ac2)
- `blackout_repay`: [`d39e72a6…`](https://stellar.expert/explorer/testnet/tx/d39e72a62f2d745004ac0e00a17fdb01fe085a22f0076304b1aebe0d9900499b)
- Full record: [`replay/results/blackout.json`](replay/results/blackout.json)

The replay uses mock feeds and tokens on Pool B (Oracle V1). The blackout is
simulated by clearing feeds, and the keeper account also owns the protected
Shield. Rejected calls are checked in simulation and have no transaction.

## 2. Core concepts

| Concept | Meaning in Bulwark |
|---|---|
| Oracle | Smart contract logic that reads configured external price sources and produces a price/tier result. |
| Quote | A price and timestamp reported by one configured source. |
| Quorum (`min_agree`) | Minimum number of valid agreeing sources required to produce a usable price. |
| Freshness | Whether a source's quote is within its configured maximum age. |
| Outlier | A quote sufficiently far from the agreeing price group that it is excluded. |
| GREEN | Sources meet the configured agreement band and quorum. |
| AMBER | A price can still be produced, but the source set is degraded or an outlier/wider spread was detected. |
| RED | No safe price is returned; downstream risk-increasing actions should fail closed. |
| ChaosFeed | Controlled feed used to demonstrate spikes, drops, stale data, and reset behaviour. |
| Keeper | Off-chain service/scripts that submit approved test actions and run replay/defence jobs. |
| Shield | Owner-specific smart account that can repay debt under configured conditions and limits. |
| Health Factor (HF) | Blend position safety metric; below 1.0 indicates the position is below the liquidation threshold in the demo logic. |

### Oracle tier interpretation

- **GREEN (tier 0):** enough fresh sources agree within the configured `band_ok_bps`.
- **AMBER (tier 1):** quorum still supports a price, but the source set is degraded, an outlier is excluded, or the spread is outside the GREEN band but within the configured warning band.
- **RED (tier 2):** fewer than `min_agree` valid agreeing sources remain, or the configuration cannot provide a safe price. `lastprice` is `None`.

The configured basis-point values are:
- `band_ok_bps = 100` → 1.00%
- `band_warn_bps = 300` → 3.00%
- `min_agree = 2`

The contract's implementation is authoritative for exact edge-case
classification. Do not describe AMBER as a halted pool: the demonstrated
BTCDEMO AMBER case retained the consensus price.

## 3. System architecture

```mermaid
flowchart LR
  R["Reflector SEP-40"] --> V2["Bulwark Oracle V2"]
  RS["RedStone Multi-feed"] --> V2
  CL["Chainlink BTC/USD Proxy"] --> V2
  CF["ChaosFeed (BTCDEMO demo source)"] --> V2

  V2 --> UI["React Oracle dashboard"]
  V2 --> READ["keeper/readBulwark.mjs"]
  CF <-->|"controlled testnet write"| K["Keeper / local HTTP server"]
  K --> REPLAY["Replay scripts S1–S4"]
  REPLAY --> RESULTS["replay/results/*.json"]
  RESULTS --> UI

  CF --> PA["Pool A · baseline"]
  V1["Bulwark Oracle V1"] --> PB["Pool B · protected demo"]
  SF["ShieldFactory"] --> SA["ShieldAccount"]
  K -->|"defend()"| SA
  SA --> PB
```

**Important version boundary:** Oracle V2 is the live
BTC/BTCDEMO/XLM/REDTEST oracle. The existing Blend Pool B remains bound
to Oracle V1 in the current deployment; deploying V2 did not silently
rebind Pool B. Pool A remains bound to ChaosFeed. Therefore, the V2
BTCDEMO outlier demonstration and the historical Pool A vs Pool B replay
demonstrations are related project components, but they are not the same
live pool integration.

## 4. Oracle V2 data flow

```mermaid
flowchart TD
  A["Read configured source quotes"] --> B["Validate quote value and timestamp"]
  B --> C{"Fresh and usable?"}
  C -->|"No"| D["Mark stale/unavailable"]
  C -->|"Yes"| E["Normalize decimals and timestamps"]
  D --> F["Collect usable quotes"]
  E --> F
  F --> G["Find agreeing group / median"]
  G --> H["Exclude outliers"]
  H --> I{"At least min_agree?"}
  I -->|"No"| RED["RED · lastprice = None"]
  I -->|"Yes"| J{"Spread within GREEN band?"}
  J -->|"Yes"| GREEN["GREEN · usable consensus"]
  J -->|"No, within warning policy"| AMBER["AMBER · usable consensus"]
  J -->|"Outside safe warning policy"| RED
```

Oracle V2 includes:
- Reflector source adapter (`kind = 0`)
- RedStone multi-feed adapter (`kind = 1`)
- Chainlink Data Feeds proxy adapter (`kind = 2`)
- Per-source `max_age_s` override
- Outlier exclusion
- Fail-closed RED behaviour
- Oldest timestamp among agreeing quotes for the reported `lastprice` timestamp

The oldest agreeing timestamp is intentional: it avoids making the final
price appear fresher than the oldest quote that contributed to the
consensus.

## 5. Configured Oracle V2 assets

| Asset | Source set | Purpose |
|---|---|---|
| `BTC` | Reflector BTC, RedStone BTC, Chainlink BTC/USD | Real-source BTC reference, no ChaosFeed attacker. |
| `BTCDEMO` | Same three real BTC sources + ChaosFeed `BTCDEMO` | Controlled outlier/spike demonstration. |
| `XLM` | Reflector XLM + RedStone XLM | Real-source XLM reference. |
| `Stellar(XLM_SAC)` | Reflector XLM + RedStone XLM | XLM SAC representation. |
| `REDTEST` | Reflector XLM + unset ChaosFeed `REDTEST` | Deliberate fail-closed RED example. |

### Freshness limits

| Source | Configured maximum age | Reason recorded in the project |
|---|---:|---|
| Reflector | 900 seconds | Asset default. |
| ChaosFeed | 900 seconds | Controlled test feed. |
| RedStone | 7,200 seconds (2 hours) | Testnet update cadence showed gaps up to about 4,940 seconds. |
| Chainlink BTC/USD | 10,800 seconds (3 hours) | Testnet round cadence showed a maximum observed gap of about 8,235 seconds. |

These are testnet configuration decisions based on the cadence evidence
documented in `docs/notes/STEP5_REPORT.md`; they are not universal recommendations
for other deployments.

## 6. Smart contracts and responsibilities

| Contract | Responsibility |
|---|---|
| `bulwark_oracle` | Multi-source oracle implementation. V1 is used by Pool B; V2 is a separately deployed instance with the newer source configuration and timestamp logic. |
| `chaos_feed` | Admin-controlled feed used for controlled test/demo inputs. |
| `shield_account` | Owner-controlled account that interacts with a Blend pool and can defend under its configured policy. |
| `shield_factory` | Deploys and indexes one Shield per `(owner, pool)` pair using deterministic salt derivation. |

### Shield design

The Shield stores its owner, pool, oracle, repay asset, trigger HF,
target HF, max repay, keeper tip, and rolling 24-hour daily cap.

Key properties implemented in the contract:
- Owner-only operational functions such as supply collateral, borrow, and repay.
- Permissionless `defend(keeper)` subject to the Shield's configured conditions and spend cap.
- `repay()` initiated by the owner does not consume the automated defence spend cap.
- Factory registry is indexed and deterministic per `(owner, pool)`.
- Factory does not retain an admin backdoor to move funds or reconfigure already deployed Shields.

### Blackout Repay

`ShieldAccount` also supports an optional **Blackout Repay** mode (`OFF` by default, enabled by the owner via `set_blackout`). While oracle prices are available, anyone can call `record_health()` to snapshot the position's health factor and timestamp. If the oracle later loses its price (`RED` / `None`), a keeper can call `blackout_repay(keeper)` to repay a bounded `max_repay` from the reserve (without needing a price, subject to expiry, cooldown, and the 24-hour spend cap) before prices return and liquidators can open an auction.

**Limits of Blackout Repay:**
- The recorded health factor can be out of date if the market moved after `record_health()` and before the blackout.
- A pre-funded `tUSDC` reserve in the Shield is still required.
- Nothing works once a liquidation auction is already open and the oracle has no price (`blackout_repay` refuses when an auction is open, and `DeleteLiquidationAuction` cannot run without prices).

The exact contract source is in:
- `contracts/contracts/shield_account/src/lib.rs`
- `contracts/contracts/shield_factory/src/lib.rs`

## 7. Pool mapping and deployed testnet contracts

**Network:** Stellar Testnet  
**Network passphrase:** `Test SDF Network ; September 2015`  
**RPC:** `https://soroban-testnet.stellar.org`  
**Explorer:** `https://stellar.expert/explorer/testnet`

| Component | Testnet address | Role |
|---|---|---|
| Oracle V2 | `CA3AQT3GVMMN6RNIEMIH2K63UNK4AD4V34GPH4CM3ZR7DGECMSU3E2CD` | Live BTC/BTCDEMO/XLM/REDTEST oracle. |
| Oracle V2 WASM hash | `f53c437a93821146b686dde6ff7a3d1f0a35b08949641d2fab7a67be09d6593e` | Deployed WASM hash. |
| Oracle V1 | `CB7Z7HYHDM5XKJXDIGZJENPB5CEUIZ5MM5YAGTAUSVBTA4QQZLKJGNH4` | Existing Oracle V1; Pool B remains bound to it. |
| ChaosFeed | `CDSOMTCNA5GNJI2AZO7YKBM6QSXDTKVLJBHQUHDXG4CK7KZM52EEK5SO` | Pool A demo feed and BTCDEMO/REDTEST test source. |
| Reflector | `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63` | SEP-40 feed. |
| RedStone Multi-feed | `CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3` | Multi-feed source. |
| Chainlink Proxy | `CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4` | Data Feeds proxy for BTC/USD. |
| ShieldFactory | `CA3AVJBDFR436GNPY54ZJ6CR5X43VFL42APKYMJ2EUMB3XMGFC6RWQO6` | Shield deployment registry. |
| ShieldFactory V2 | `CCWWWFFEFGGPI6X2ZDPXHEL2MSIHPF6JCS45H4XUHK5F5DL5LD5VBGYF` | Deploys Shields with Blackout Repay. |
| Pool A (`BulwarkDemoA`) | `CCREBMPPURXEZYLVUVDOQWRHZ46ZNQGIMGDUO5WJTWPS3DK3VCO3EIRG` | Bound to ChaosFeed. |
| Pool B (`BulwarkDemoB`) | `CCGK53HG4B2YO5IOUBWGGAYBGQQLTIURE4IUSB6QH7GDKYVTUUPOFRO6` | Bound to Oracle V1. |

### Redeployment warning

**Do not run `node scripts/deploy-step5.mjs` on a stale snapshot without
first ensuring the already-deployed V2 address and WASM hash are present
in `deployments/testnet.json`.** The script checks this file; if the V2
address is absent, it can deploy a new Oracle V2 instance. The detailed
procedure is in [DEPLOYMENT_GUIDE.md](DEPLOYMENT_GUIDE.md).

## 8. Frontend overview

The frontend is a React 19 + TypeScript + Vite application under `app/`.

### Landing page

The landing page introduces the project and contains:
- Hero statement and dashboard CTA
- Defence doctrine / architecture explanation
- S1–S4 scenario cards
- Pool comparison
- On-chain proof links
- Run-it-yourself commands
- Contract directory
- Motion and responsive layout

### Dashboard sections

```mermaid
flowchart TD
  LAND["Landing page"] --> DASH["Open dashboard"]
  DASH --> ORA["01 · Oracle"]
  DASH --> REP["02 · Exploit Replay"]
  DASH --> SH["03 · Shield"]
  ORA --> AS["Select BTC / BTCDEMO / XLM / REDTEST"]
  AS --> SNAP["Read Oracle V2 snapshot"]
  SNAP --> PIPE["Price + tier + source pipeline + history"]
  SNAP --> ATT["BTCDEMO attack controls"]
  REP --> POOLS["Pool A vs Pool B live state + saved S1/S2/S3 results"]
  SH --> REG["Factory Shield registry + latest S4 result"]
```

#### Oracle tab

- Asset selector: BTC, BTCDEMO, XLM, REDTEST.
- Price and tier.
- Source pipeline with source status, age, and deviation.
- Price band visualisation and tier history.
- BTCDEMO attack controls: Spike, Drop, Make stale, Reset to live.
- Saved attack/replay information and activity feed.
- Refresh action and guided tour.

**Note:** BTCDEMO attack buttons are write actions through the local
keeper server. They submit Stellar Testnet transactions. Do not click
them casually on a shared testnet.

#### Exploit Replay tab

- Pool A vs Pool B comparison.
- Live pool prices and positions.
- Saved S1/S2/S3 replay verdicts and transaction links.
- Replay controls can start testnet jobs. Treat them as transaction-producing actions.

#### Shield tab

- Factory-deployed Shield registry.
- Health factor and trigger/target values.
- Reserve and remaining 24-hour cap.
- Latest S4 defence result, repayment, tip and health-factor changes.
- Blackout Repay: side-by-side OFF and ON replay with a step timeline.

### Frontend data flow

```mermaid
sequenceDiagram
  participant Browser
  participant React as React app
  participant RPC as Stellar Soroban RPC
  participant Keeper as Local keeper server
  participant Chain as Stellar Testnet

  Browser->>React: Open dashboard
  React->>RPC: Simulate read-only oracle calls
  RPC-->>React: tier / lastprice / source diagnostics
  React-->>Browser: Render price, tier and sources
  Browser->>Keeper: POST /chaos/... (only on user action)
  Keeper->>Chain: Sign and submit testnet transaction
  Chain-->>Keeper: Confirmed transaction + hash
  Keeper-->>Browser: Result and explorer URL
  React->>RPC: Poll/read updated oracle state
```

### Frontend local run

Terminal 1:

```bash
NODE_OPTIONS="--dns-result-order=ipv4first --no-network-family-autoselection" node keeper/server.mjs
```

Terminal 2:

```bash
npm --prefix app run dev -- --host 127.0.0.1 --port 5173
```

Open:
- `http://127.0.0.1:5173/` — landing page
- `http://127.0.0.1:5173/#/app?tab=oracle` — Oracle dashboard
- `http://127.0.0.1:5173/#/app?tab=replay` — Exploit Replay
- `http://127.0.0.1:5173/#/app?tab=shield` — Shield

The local keeper server binds to `127.0.0.1:8787`. It is not a publicly
hosted service. A hosted frontend cannot use a judge's own `127.0.0.1`
to reach the developer's computer. For a remote public demo, the keeper
API needs a properly deployed and secured backend, or the write actions
should be disabled and the demo should use read-only/saved evidence.

### Keeper HTTP endpoints

| Method | Path | Purpose | State change? |
|---|---|---|---|
| GET | `/health` | Server status | No |
| GET | `/replay/status` | Current replay job status | No |
| GET | `/replay/results` | Saved replay JSON | No |
| POST | `/chaos/spike` | Spike ChaosFeed (default BTCDEMO) | **Yes** |
| POST | `/chaos/drop` | Drop ChaosFeed (default BTCDEMO) | **Yes** |
| POST | `/chaos/stale` | Make ChaosFeed stale | **Yes** |
| POST | `/chaos/reset` | Reset ChaosFeed to live BTC consensus baseline | **Yes** |
| POST | `/replay/s1?pool=A\|B` | Run S1 replay | **Yes** |
| POST | `/replay/s2?pool=A\|B` | Run S2 replay | **Yes** |
| POST | `/replay/s3` | Run S3 replay | **Yes** |
| POST | `/replay/reset` | Reset replay feeds/state | **Yes** |
| POST | `/replay/shield` | Run S4 Shield replay | **Yes** |
| POST | `/replay/blackout` | Run Blackout Repay replay | **Yes** |

## 9. Demonstration scenarios S1–S4

| Scenario | What is tested | Pool A baseline | Pool B protected demo |
|---|---|---|---|
| S1 — Over-borrow | A ×100 bad price attempts to inflate collateral value and enable excessive borrowing. | Historical result: `POOL DRAINED`. | Historical result: `ATTACK BLOCKED` (error `#1205` for oversized borrow; normal borrow succeeded). |
| S2 — Wrongful liquidation | A −45% manipulated price attempts to make a healthy borrower appear liquidatable. | Historical result: `ALICE LIQUIDATABLE` (HF 1.7700 → 0.9735). | Historical result: `ALICE SAFE` (auction rejected, `#1211`). |
| S3 — Blackout | Too few independent sources are available. | Not applicable to the single-feed baseline. | Historical result: `BLOCKED: NO SECOND SOURCE` (RED, `lastprice=None`). |
| S4 — Honest crash | A genuine adverse price move tests automatic repayment defence. | Unprotected position's HF falls below the configured safety threshold. | Historical result: `DEFENDED`; Shield repays and HF improves from about 1.2750 to 1.6000. |

**Scope note:** The Pool A/Pool B S1–S4 replay stack uses the existing
pool bindings described above. It should not be represented as Pool B
running Oracle V2.

## 10. Verified Oracle V2 live attack test

Results recorded from a controlled BTCDEMO test on Stellar Testnet:

| Stage | BTCDEMO tier | Price |
|---|---|---:|
| Before spike | GREEN | \$48,868.05 |
| After 100× ChaosFeed spike | AMBER | \$48,868.05 |
| After reset | GREEN | \$48,868.05 |

- Spike transaction:
  `9dee1b7ee2fa1f5359cf09afe167beb5c9ef252f4b14eb31d528a85ef6852b77`
- Reset transaction:
  `7b58518fd27b5b036059412bf6841bd5961e12c6ed2bc46d50dd270048ff605d`

The final read-only check showed:
- BTC: GREEN, `$48,868.05`
- BTCDEMO: GREEN, `$48,868.05`; ChaosFeed quote was used and matched the baseline.
- XLM: GREEN, `$0.111682`
- REDTEST: RED, `lastprice = None`, intentionally unavailable second source.
- Pool A, Pool B and Oracle V1 configuration were unchanged.
- Replay result status was `OK`, with no warnings, in the working environment used for that verification.

## 11. Project structure

```text
stellar/
├── app/                         # React + TypeScript + Vite frontend
│   ├── src/
│   │   ├── App.tsx              # Dashboard state, polling, tab orchestration
│   │   ├── oracle.ts            # Soroban RPC reads and Oracle V1/V2 selection
│   │   ├── replay.ts            # Pool, replay and Shield read models
│   │   ├── components/          # Landing, Oracle visuals, Replay, Shield, tour
│   │   └── styles/              # Design tokens and component styles
│   ├── scripts/shots.mjs        # Playwright screenshot/visual QA
│   └── package.json
├── contracts/
│   ├── contracts/
│   │   ├── bulwark_oracle/      # Oracle implementation
│   │   ├── chaos_feed/          # Controlled feed
│   │   ├── shield_account/      # Shield smart account
│   │   └── shield_factory/      # Shield factory and registry
│   └── Cargo.toml
├── deployments/
│   └── testnet.json             # Public network and contract metadata
├── keeper/
│   ├── server.mjs               # Local HTTP server
│   ├── lib.mjs                  # RPC, feed, signing and transaction helpers
│   ├── readBulwark.mjs          # Oracle read CLI
│   ├── chaos.mjs                # ChaosFeed actions
│   └── autodefend.mjs           # Keeper defence runner
├── replay/
│   ├── s1.mjs, s2.mjs, s3.mjs   # Replay scenarios
│   ├── shield.mjs               # S4 Shield scenario
│   ├── blackout.mjs             # Blackout Repay scenario
│   ├── liveOracleCheck.mjs      # BTC/BTCDEMO live oracle check + spike/reset
│   ├── summary.mjs              # HTML/JSON summary
│   └── results/                 # Saved scenario results
├── scripts/
│   ├── deploy.sh                # Initial Oracle/ChaosFeed deployment
│   ├── deploy-step2.mjs         # Blend v2 demo pools
│   ├── deploy-step4.mjs         # ShieldFactory deployment
│   ├── deploy-step5.mjs         # Oracle V2 deployment/configuration
│   └── demo.sh                  # S1–S4 demo runner
├── docs/notes/
│   ├── STATUS.md
│   ├── STEP5_REPORT.md
│   ├── FRONTEND_REPORT.md
│   ├── DESIGN_TOKENS.md
│   └── DESIGN_TOKENS_CRZ.md
├── README.md
└── DEPLOYMENT_GUIDE.md
```

## 12. Install, build and test

### Requirements

- Node.js 24.x (project scripts were run with Node 24).
- Rust toolchain with `wasm32v1-none` target.
- Stellar CLI v30.x for contract build/upload/deploy.
- Testnet identities and test XLM for any transaction-producing command.
- Python 3 is used by `scripts/deploy.sh`.
- The Blend WASM artifacts required by `scripts/deploy-step2.mjs` must be available under the expected `blend-utils/wasm_v1` and `blend-utils/wasm_v2` paths.

### Install dependencies

```bash
npm install
npm --prefix app install
```

### Build contracts

```bash
rustup target add wasm32v1-none
cd contracts
stellar --version
cargo build --release --target wasm32v1-none
cd ..
```

The Step 5 deploy script expects:
`contracts/target/wasm32v1-none/release/bulwark_oracle.wasm`

### Tests

```bash
cd contracts && cargo test && cd ..
node --test replay/*.test.mjs
npm --prefix app run build
```

## 13. Demo and operational commands

Set Node DNS options in WSL/Linux if needed:

```bash
export NODE_OPTIONS="--dns-result-order=ipv4first --no-network-family-autoselection"
```

Read-only:

```bash
node keeper/readBulwark.mjs BTC
node keeper/readBulwark.mjs BTCDEMO
node keeper/readBulwark.mjs XLM
node keeper/readBulwark.mjs REDTEST
```

Transaction-producing — use only on Stellar Testnet and only after
confirming the target:

```bash
node keeper/chaos.mjs spike 100 --asset BTCDEMO
node keeper/readBulwark.mjs BTCDEMO
node keeper/chaos.mjs reset --asset BTCDEMO
node keeper/readBulwark.mjs BTCDEMO
```

The complete replay runner is also transaction-producing:

```bash
bash scripts/demo.sh
```

It runs the configured S1–S4 demo workflow and may submit multiple
testnet transactions. Do not run it merely to check that the frontend
loads.

## 14. Test evidence and known limitations

### Recorded test evidence

- Rust contracts: 57 passed, 0 failed across four contracts.
- Node tests: 39 passed, 0 failed across 11 suites (`node --test replay/*.test.mjs`).
- Frontend TypeScript/Vite build: passed.
- Playwright visual QA: earlier frontend report records 11 screenshots and zero console/page errors.
- Mobile overflow and reduced-motion checks: passed in the earlier frontend report.
- Lighthouse: not verified.
- Mutating UI button clicks: not verified in automated browser QA.
- Oracle V2 live spike/reset: passed in the live testnet verification.

### Known limitations

- Pyth is not integrated.
- No formal third-party security audit has been completed.
- Testnet only; not production-ready.
- Oracle V1 retains its earlier newest-timestamp behaviour; Oracle V2 uses the oldest agreeing timestamp.
- Pool B remains bound to Oracle V1 in the current deployment.
- Public frontend deployment does not automatically deploy the local keeper service. Write controls need a separately hosted, secured backend or should be disabled for a static public demo.

## 15. Security and operational notes

- Never commit Stellar secret seeds, private keys, `.env` files, or signer backups.
- Never paste private keys into chat, issue trackers, or demo notes.
- Keep transaction-producing actions on Stellar Testnet.
- Confirm the asset, contract, identity, and expected state before running a write command.
- Preserve replay result backups before running scripts that overwrite result JSON.
- `FORCE_REDEPLOY=1` can force new contract deployment paths. Do not set it unless a new deployment is explicitly intended.
- Do not treat a successful build or unit test as proof of on-chain deployment or browser correctness.

## 16. Further documentation

- [Deployment Guide](DEPLOYMENT_GUIDE.md)
- [Current status report](docs/notes/STATUS.md)
- [Step 5 technical report](docs/notes/STEP5_REPORT.md)
- [Frontend redesign report](docs/notes/FRONTEND_REPORT.md)
- [MIT License](LICENSE)
