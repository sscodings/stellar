# Bulwark — Status & Findings

Consolidated project status through **Step 5** (updated `2026-12-25`).

## Current State

- **What exists:**
  - `bulwark_oracle` (v2 code in repo): SEP-40 aggregating oracle supporting Reflector (`kind = 0`), RedStone (`kind = 1`), and Chainlink Data Feeds proxy (`kind = 2`), per-source `max_age_s` override, outlier exclusion, fail-closed `None` on RED, and **oldest agreeing timestamp** in `lastprice`.
  - `chaos_feed`: controllable DEMO stand-in feed (used for mock pool tokens and as the labelled 4th `DEMO attacker` on `BTCDEMO`).
  - `shield_account` + `shield_factory`: single-owner Blend v2 defense smart account with rolling 24-hour spend cap, oracle tier logging, and permissionless `defend(keeper)`.
  - Private Blend v2 testnet stack: Pool A (`BulwarkDemoA`, bound to `chaos_feed`) and Pool B (`BulwarkDemoB`, bound to **Oracle v1**).
  - Replay & keeper suite: S1–S4 scripts, `replay/liveOracleCheck.mjs`, `replay/summary.mjs`, `scripts/demo.sh`, `scripts/deploy-step5.mjs`, `keeper/readBulwark.mjs`, `keeper/chaos.mjs`, `keeper/server.mjs`, `keeper/autodefend.mjs`.
  - Dashboard (`app/`): Oracle tab (`BTC`, `BTCDEMO`, `XLM`, `REDTEST`), Exploit Replay tab (Pool A vs B · v1), Shield tab (Pool B · v1).
- **Verified in this environment (`2026-12-25`):**
  - `cd contracts && cargo test`: **44 passed; 0 failed** (`bulwark_oracle` 19, `chaos_feed` 1, `shield_account` 21, `shield_factory` 3).
  - `node --test replay/*.test.mjs`: **34 passed; 0 failed**.
  - `cd app && npm run build`: **passed** (`tsc --noEmit && vite build`).
  - Live read-only RPC verification of **Chainlink**, **Reflector**, and **RedStone** BTC/USD on testnet (exact XDR spec, decimals, cadence, 0.313% max pairwise deviation).
  - Secret scan across working tree and full git history: **0 Stellar secret keys**, no `.env`/key files tracked, `LICENSE` (MIT) present.
- **NOT verified in this environment (blocked by missing `stellar` CLI v30 and missing testnet signer keys):**
  - `stellar contract build` (`soroban-sdk v30.1.0` build script requires `stellar-cli v30.0.0+`).
  - On-chain deployment of Oracle v2 (`scripts/deploy-step5.mjs`).
  - Live `readBulwark.mjs BTC`, live `BTCDEMO` spike/reset transactions, and live Soroban RPC gas/footprint simulation for `lastprice(BTCDEMO)`.
  - Three consecutive `bash scripts/demo.sh` runs.
  - Visual browser screenshots of the dashboard (`app/`).

## Deployed Testnet Addresses (`deployments/testnet.json`)

| Component | Contract / Address | Notes |
| --- | --- | --- |
| Admin (`alice`) | `GBX64ICIC26Y4PMDYYFL3G57IGZF7HCG7GSOS25MRKJEMTACTJ7U5LBH` | Signer required for deploys/replays |
| `bulwarkOracle` (v1) | `CB7Z7HYHDM5XKJXDIGZJENPB5CEUIZ5MM5YAGTAUSVBTA4QQZLKJGNH4` | Immutable binding for **Pool B**; no upgrade method |
| `bulwarkOracleV2` | *not yet deployed* | Run `node scripts/deploy-step5.mjs` |
| `chaosFeed` | `CDSOMTCNA5GNJI2AZO7YKBM6QSXDTKVLJBHQUHDXG4CK7KZM52EEK5SO` | Bound to **Pool A**; DEMO stand-in / attacker |
| `refFeed1` / `refFeed2` | `CCNK6Y…5ESIJ` / `CAPHSL…WR5P` | DEMO stand-ins for mock pool tokens |
| `reflector` | `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63` | Real SEP-40 feed (14dp, s) |
| `redstoneMulti` | `CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3` | Real multi-feed (8dp, ms `package_timestamp`) |
| `chainlinkProxy` | `CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4` | Real Data Feeds proxy (`DataFeedsProxy 1.0.0`) |
| `chainlinkBtcDataId` | `01a0b4d920000332000000000000000000000000000000000000000000000000` | Verified `BTC/USD` on-chain via `description()` |
| `shieldFactory` | `CA3AVJBDFR436GNPY54ZJ6CR5X43VFL42APKYMJ2EUMB3XMGFC6RWQO6` | Deploys per-owner/pool Shields |
| Pool A (`BulwarkDemoA`) | `CCREBMPPURXEZYLVUVDOQWRHZ46ZNQGIMGDUO5WJTWPS3DK3VCO3EIRG` | Uses **`chaos_feed`** |
| Pool B (`BulwarkDemoB`) | `CCGK53HG4B2YO5IOUBWGGAYBGQQLTIURE4IUSB6QH7GDKYVTUUPOFRO6` | Uses **Oracle v1** |
| Mock Tokens | `tUSTRY` (`CANLN6…WKIKB`), `tUSDC` (`CCVWJH…ZJULN`), `tXLM` (`CAJQEF…ZTJC`) | 7-decimal SACs |

## Test Counts

| Suite | Count | Status |
| --- | --- | --- |
| `bulwark_oracle` (Rust) | 19 passed; 0 failed | Passed (2026-12-25) |
| `chaos_feed` (Rust) | 1 passed; 0 failed | Passed (2026-12-25) |
| `shield_account` (Rust) | 21 passed; 0 failed | Passed (2026-12-25) |
| `shield_factory` (Rust) | 3 passed; 0 failed | Passed (2026-12-25) |
| **Total Rust** | **44 passed; 0 failed** | **Passed** |
| `replay/retry.test.mjs` + `verdict.test.mjs` (Node) | **34 passed; 0 failed** | **Passed** |

## Findings by Step (Condensed)

### Step 1 — Oracle Core (`bulwark_oracle` v1, `chaos_feed`, dashboard)
- Reflector external returns `None` for `Asset::Stellar(XLM_SAC)`; adapters map `Asset::Stellar(...)` to `Other("XLM")`.
- RedStone multi-feed exposes no `decimals()` method (defaults to 8dp); timestamps are ms (`package_timestamp / 1000` used instead of `write_timestamp`).
- Kept zero external oracle crate deps (`sep-40-oracle` v1.4.0 targeted `soroban-sdk ^25.0.1` vs workspace `30`).

### Step 2 — Private Blend v2 Stack, Pools A & B, S1–S2 Replays
- Official shared Blend testnet requires `BLND`/`USDC` backstop funding (`>= 100,000 k`); deployed an isolated private Blend v2 stack using official WASMs (`blend-utils/` untouched, git-ignored).
- S1 YieldBlox ×100: Pool A `POOL DRAINED` (`$939,141.68` borrowed); Pool B `ATTACK BLOCKED` (`#1205`).
- S2 Mirror −45%: Pool A `ALICE LIQUIDATABLE` (`HF 1.77 → 0.9735`); Pool B `ALICE SAFE` (`#1211`).
- Resource delta (Pool A vs Pool B 3-source): `+5.8M` CPU (`4.63% → 10.43%` of 100M limit), `+10` read-only entries, `0` write delta.

### Step 3 — `shield_account` + `autodefend` + S3 Blackout
- `Supply`, `Repay`, `SupplyCollateral`, and uncollateralized `Withdraw` succeed even when Bulwark is `RED` (`None`); `Borrow` and `WithdrawCollateral` fail with `Error(WasmVm, InvalidAction)`.
- Bundling `[Repay, DeleteLiquidationAuction]` in one `submit` succeeds when ending `HF >= 1.0`.

### Step 4 — `shield_factory`, 24h Rolling Spend Cap, S4, `demo.sh`
- Deterministic `sha256(owner || pool)` salt, indexed persistent registry, no admin backdoor over deployed Shields.
- `daily_cap` tracks rolling 24h spend (`86_400 s`); owner `repay()` does not consume cap.
- `DefendEvent` logs worst oracle tier observed via fallible `tier()` probe.
- Replaced crowded SVG labels in `PriceBand.tsx` with numbered markers + responsive card grid.

### Step 5 Findings (`2026-12-25`)
- **Workspace path discrepancy:** repo is at `/home/sachit/Documents/stellar/stellar` (not `~/oracle-shield`).
- **Missing deploy toolchain in this environment:** `stellar` CLI is not installed (required by `soroban-sdk v30.1.0` to build WASM) and no testnet signer keys (`alice`/`bob`/`issuer`) are present; live read-only RPC works with `NODE_OPTIONS="--dns-result-order=ipv4first --no-network-family-autoselection"`.
- **Chainlink Proxy (`CBUF6I…K6O4`) verified live via XDR spec & simulation:**
  - `type_and_version()` = `"DataFeedsProxy 1.0.0"`, `version()` = `1`.
  - `description(BTC_DATA_ID)` = **`"BTC/USD"`**, `decimals(BTC_DATA_ID)` = `18`, `get_min_decimals(BTC_DATA_ID)` = `8`.
  - `latest_round(data_id: BytesN<32>, decimals: u32) -> Result<Round, ProxyReadError>`.
  - `struct Round { answer: i256, round_id: u64, timestamp: u64 }` (alphabetical XDR field order; timestamp in **seconds**).
  - Bad/zero `data_id` → `HostError: Error(Contract, #50)` (`NoDataPresent`); `decimals` `< 8` or `> 18` → `#51` (`InvalidDecimals`).
  - **Cadence (24 consecutive rounds `2730..2754`):** min `90 s`, median `1,350 s`, **max `8,235 s` (~2.29 h)**; 16 of 24 gaps exceeded `900 s`. Docs confirm `0.5%` deviation / `86400 s` heartbeat.
  - **RedStone BTC history (10 pushes):** gaps up to `4,940 s` (~1.37 h).
  - **Live BTC price comparison (`2026-12-25T11:25:27Z`):**
    - Reflector BTC: `$50,262.66` (age `27 s`)
    - RedStone BTC: `$50,105.74` (age `697 s`)
    - Chainlink BTC: `$50,116.83` (age `703 s`)
    - **Max pairwise deviation: `0.313%`** (well inside 1% GREEN band).
- **Per-source `max_age_s` decision:** justified by the cadence evidence above — asset default stays `900 s` (Reflector & `chaos_feed`), RedStone override `7,200 s` (2 h), Chainlink override `10,800 s` (3 h).
- **Deployment design decision:** extracted deployed Oracle v1's WASM spec via RPC; confirmed **no upgrade method exists** (`update_current_contract_wasm` absent) and adding fields to `SourceCfg` would break decoding of stored v1 configs. Therefore **Oracle v2 must be deployed as a new instance**, leaving Pools A & B and Oracle v1 untouched.
- **Live `XLM` source list decision:** removed `chaos_feed` from Oracle v2's `XLM` config (`Reflector + RedStone` only) because `BTCDEMO` now serves as the dedicated live attack demo asset. `XLM` may legitimately show `RED`/stale when RedStone is quiet > 2h.
- **Public Chainlink feed IDs:** only `BTC/USD` was verified and configured; no ETH/USD or XLM/USD IDs were invented.

## Known Limitations

- **Pyth is not integrated.**
- **Oracle v1 stays on newest agreeing timestamp** (bound immutably to Pool B); Oracle v2 implements the oldest-timestamp fix.
- **Direct token donations to `shield_account`** stay safely locked (cannot be extracted by keepers or withdrawn via `withdraw_reserve`).
- **No automated browser screenshots** captured for `app/` dashboard.
- **No formal security audit; testnet only.**

## Open Questions

1. Complete Oracle v2 build, deployment, live `BTCDEMO` spike/reset, gas footprint simulation, and 3× `demo.sh` runs on the machine with `stellar` CLI v30 and funded testnet keys (exact commands in `STEP5_REPORT.md` §10).
2. Decide whether to capture manual dashboard screenshots before final submission.
