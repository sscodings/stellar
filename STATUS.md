# Bulwark — Status & Findings

Step 1 of N: Oracle core (`bulwark_oracle`), controllable stand-in (`chaos_feed`), tests, testnet deployment, keeper scripts, and live dashboard.

## Findings

Studied on `2026-12-23T13:00Z` against live Stellar Testnet before writing contract code.

### 1. Workspace & Toolchain
- Project root: `~/oracle-shield` (WSL Ubuntu). Contains `contracts/` (initialized Soroban workspace with starter `aggregator` crate), `keeper/` (working `readPrices.mjs`), `app/` (deps pre-installed, no UI source yet), `blend-utils/` (reference clone — untouched and git-ignored).
- `rustc 1.97.1`, `cargo 1.97.1`, installed target `wasm32v1-none`.
- `stellar 30.1.0` (`stellar-xdr 30.0.0`).
- `node v24.10.0` (located under `~/.nvm/versions/node/v24.10.0/bin/node`, not on default non-interactive `PATH`). `npm 11.18.0`.
- `contracts/Cargo.toml` pins `soroban-sdk = "30"`. Matches `stellar 30.1.0`.
- `keeper/package.json` and `app/package.json` both already have `@stellar/stellar-sdk ^17.5.0` and `@blend-capital/blend-sdk ^4.0.0`.
- Testnet identities `alice` (`GBX64ICIC26Y4PMDYYFL3G57IGZF7HCG7GSOS25MRKJEMTACTJ7U5LBH`) and `bob` exist locally.
- Native XLM SAC contract ID on testnet: `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`.
- `keeper/readPrices.mjs` pattern: uses `new Account(PUBKEY, "0")` with `server.simulateTransaction(tx)` so read-only calls require no `getAccount` RPC call and no secret key. Requires `NODE_OPTIONS="--dns-result-order=ipv4first --no-network-family-autoselection"` in WSL.
- Git was not yet initialized in `~/oracle-shield`.

### 2. Blend Oracle Requirements
- From `blend-utils/testnet.contracts.json` and docs.blend.capital ("Selecting an Oracle"):
  - Each Blend pool binds to ONE oracle contract at creation (immutable).
  - The oracle must implement SEP-40 (`lastprice(asset) -> Option<PriceData>`, `decimals() -> u32`, `resolution() -> u32`).
  - Blend **always** invokes `lastprice` with `Asset::Stellar(<token contract address>)`.
  - Returning `None` from `lastprice` causes the pool to refuse price-dependent actions (fail-closed behavior).
  - `resolution()` = `300` seconds matches both Reflector and Blend's `oraclemock` setup in `blend-utils/src/v2/testing-scripts/oracle-setup.ts`.
  - `blend-capital/oracle-aggregator` follows the same pattern of wrapping underlying oracles with `max_age` freshness checks and returning `None` when no valid recent price resolves.
- Note on `sep-40-oracle` crate: crates.io v1.4.0 targets `soroban-sdk ^25.0.1`, whereas this workspace uses `soroban-sdk = "30"`. **Decision:** keep zero external oracle crate dependencies (matching the prompt's preference for local `contracttype` mirrors + `env.try_invoke_contract`). Write a local mock oracle contract in unit tests instead of pulling an incompatible `sep-40-oracle` version.

### 3. Live Testnet Oracle Interfaces & Readings

Measured at `2026-12-23T13:00:32Z` (unix `1798030832`):

#### Reflector External CEX/DEX (`CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63`)
- Interface (confirmed via `stellar contract info interface --output rust`): SEP-40 compatible.
  - `decimals() -> u32` = `14`
  - `resolution() -> u32` = `300`
  - `lastprice(asset: Asset) -> Option<PriceData>` where `PriceData { price: i128, timestamp: u64 }` and `Asset` is `Stellar(Address) | Other(Symbol)`.
  - `base() -> Asset` = `Other("USD")`
  - `assets()` lists 16 `Other(Symbol)` assets including `XLM`, `BTC`, `ETH`, `USDC`, etc.
  - Calling `lastprice(Asset::Stellar(CDLZ...GCYSC))` returns `null` (`None`) — Reflector external only indexes `Other(Symbol)`.
- Live XLM reading: `lastprice(Other("XLM"))` = `{ price: 11433891622004, timestamp: 1798030800 }` → **\$0.11433891622004**, age **32 s** (matches `last_timestamp() = 1798030800`).

#### RedStone Multi-feed Adapter (`CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3`)
- Interface (confirmed via `stellar contract info interface --output rust`): NOT SEP-40.
  - **Does NOT expose `decimals()`!** (Discrepancy vs assuming all adapters expose `decimals`.)
  - Exposes `read_price_data(feed_ids: Vec<String>) -> Result<Vec<PriceData>, Error>` AND `read_price_data_for_feed(feed_id: String) -> Result<PriceData, Error>`.
  - `PriceData { package_timestamp: u64, price: U256, write_timestamp: u64 }` (note: struct field order in XDR/Rust is alphabetical: `package_timestamp`, `price`, `write_timestamp`).
- Per-feed contracts:
  - BTC (`CA4ANRUJLWRNEY6JT46LP2O7YM2R7HJWYWWIQUPW3WQEYXTV7GHIPC3L`): `decimals() -> u64` = `8` (note return type is **`u64`**, not `u32`!), `read_price_data()` = `{ package_timestamp: 1798027900000, price: "4727567492000", write_timestamp: 1798027908000 }` (\$47,275.67).
  - ETH (`CBCT7A5D5SBYUNXYD223N7ODZGENYJPEK32XNVWM3DJ4YFIWQGZUHWIM`): `decimals() -> u64` = `8`, `read_price_data()` = `{ package_timestamp: 1798027900000, price: "152155115461", write_timestamp: 1798027908000 }` (\$1,521.55).
- Live XLM reading from multi-feed adapter (`read_price_data(["XLM","BTC","ETH"])` and `read_price_data_for_feed("XLM")`):
  - `{ package_timestamp: 1798027900000, price: "11389568", write_timestamp: 1798027908000 }` → **\$0.11389568** at 8 decimals (confirmed identical BTC/ETH values as the 8-decimal per-feed contracts).
- **Price comparison (Reflector vs RedStone XLM):** `0.11433892` vs `0.11389568` = **0.388% difference** (well under 1%).
- **Decimals handling decision:** For `kind = 0` (SEP-40), call `decimals() -> u32` dynamically (fallback to error if missing). For `kind = 1` (RedStone multi-feed adapter), since it has **no** `decimals()` method, attempt a fallible `decimals()` call (handling both `u32` and `u64` if ever pointed at a per-feed contract) and default to **8 decimals** when `decimals()` is absent.
- **Timestamp decision:** Both `package_timestamp` and `write_timestamp` are confirmed **milliseconds** (e.g., `1798027900000` ms = `1798027900` s = `2026-12-23T12:11:40Z`). We use **`package_timestamp / 1000`** for freshness because `package_timestamp` is when RedStone providers signed the price observation off-chain, whereas `write_timestamp` is only when a relayer pushed it on-chain (a delayed or replayed push would make an old price appear fresh if `write_timestamp` were used).
- **RedStone testnet cadence observation:** `read_price_history("XLM", 5)` returned pushes at `1798025140`, `1798025440` (+300 s), `1798027290` (+1850 s), `1798027590` (+300 s), `1798027900` (+310 s), followed by a ~49-minute quiet gap until now (`1798030832`). With the default `max_age_s = 900` s (15 min), RedStone testnet will legitimately be marked `stale` (status 1) during quiet gaps and `used` (status 0) during active pushes.

### 4. Discrepancies vs Prompt
1. **`soroban-sdk` version & `sep-40-oracle`:** Workspace already uses `soroban-sdk = "30"` (matching `stellar 30.1.0`), while `sep-40-oracle` v1.4.0 targets `soroban-sdk ^25.0.1`. No `sep-40-oracle` dependency is used anywhere; local types and local test mocks are used instead.
2. **RedStone multi-feed `decimals()`:** Prompt suggested reading `decimals()` dynamically where allowed; the live multi-feed adapter (`CBIHT4...`) does **not** expose `decimals()`, and per-feed contracts expose `decimals() -> u64` (not `u32`). Handled explicitly in the contract (fallible read, default 8 for RedStone multi-feed).
3. **RedStone testnet freshness:** At study time, RedStone XLM was ~49 minutes old (`package_timestamp = 1798027900000`), while Reflector XLM was 32 s old. With `max_age_s = 900`, the live deployment will naturally show RedStone as `stale` during gaps between testnet relay pushes — while Reflector + ChaosFeed keep the XLM oracle GREEN.
4. **`Asset::Stellar` on Reflector:** Reflector external returns `None` for `Asset::Stellar(native_xlm_sac)`. Confirmed we must map `Asset::Stellar(XLM_SAC)` in `bulwark_oracle` to `SourceCfg { kind: 0, contract: REFLECTOR, key: Symbol("XLM") }`.
5. **RedStone `U256` & `Symbol` -> `String` conversion:** `bulwark_oracle` converts `Symbol` (e.g. `Symbol("XLM")`) into `soroban_sdk::String` internally when calling `read_price_data(Vec<String>)`, because `SourceCfg.key` is `Symbol`.
6. **`node` path in WSL non-interactive shells:** Node v24.10.0 is managed by nvm at `~/.nvm/versions/node/v24.10.0/bin/node`. Scripts and README commands note this clearly.
7. **System clock / testnet date:** Live testnet ledger and WSL clock are both in `2026-12-23` (consistent).

## What Was Built

- **`contracts/contracts/bulwark_oracle/`** (13,539 bytes optimized WASM, hash `9b91cd30d19632c8f6a40bf21db5d453f0b4959dd83d5ead40c8fbd3ecc46e3f`):
  - SEP-40 interface: `lastprice(asset) -> Option<PriceData>`, `decimals() -> 14`, `resolution() -> 300`. Strictly read-only on price reads.
  - Diagnostics: `tier(asset) -> u32` (`0` GREEN, `1` AMBER, `2` RED), `quotes(asset) -> Vec<QuoteInfo>`, `get_asset(asset)`.
  - Admin config: `__constructor(admin)`, `admin()`, `set_admin(admin, new_admin)`, `set_asset(admin, asset, cfg)` with validation (`sources` 1..16, `1 <= min_agree <= sources.len()`, `max_age_s >= 1`, `band_ok_bps <= band_warn_bps <= 10_000`, `kind` 0 or 1).
  - Supports both `Asset::Stellar(<token>)` (how Blend calls it) and `Asset::Other(<Symbol>)`.
  - Uses `env.try_invoke_contract` with zero external oracle crate dependencies; exact 256-bit `mul_u128` bps comparison (zero overflow risk); `Symbol -> String` conversion via canonical XDR bytes for RedStone feed IDs; `U256::to_u128` + checked `i128` scaling.
- **`contracts/contracts/chaos_feed/`** (4,384 bytes optimized WASM, hash `f5899f0d940180b3a34b804325313941ed8dfc0718036896c5ca19f872168d18`):
  - DEMO ONLY SEP-40-shaped controllable feed (`set_price`, `set_price_at`, `clear`, `lastprice`, `decimals`, `resolution`).
- **`scripts/deploy.sh`** & **`deployments/testnet.json`**: idempotent deploy and configuration script plus public testnet contract registry.
- **`keeper/`**: `lib.mjs` (shared RPC simulation + runtime signing via `stellar keys show alice` or `ALICE_SECRET`), `readBulwark.mjs`, `chaos.mjs`, and localhost-only `server.mjs` (`127.0.0.1:8787`, strict CORS allowlist).
- **`app/`**: Vite + React + TypeScript dashboard polling every 5 s via Soroban RPC simulation, horizontal SVG price-band visual with overflow outlier rails, sources table, `REDTEST` 1-source RED demo tab, attack panel calling `keeper/server.mjs`, in-memory 30-reading tier history strip, loading/error/unconfigured states, responsive layout.
- **`README.md`**: setup, build/test, deploy, CLI, and dashboard instructions including `NODE_OPTIONS` and `PATH`.

## Test Results

`cd contracts && cargo test`:
- `bulwark_oracle`: **11 passed; 0 failed** (0.91 s) — GREEN 3-source, YieldBlox `[107, 1.06, 1.05]` outlier attack, mirror `-45%` drop, single fresh / unconfigured RED, stale & future timestamp rejection, 2-source 10% disagreement RED, trapping source safety, RedStone 8dp `U256` + ms `package_timestamp` (vs `write_timestamp`) + overflow safety, even median + config validation + admin auth, 1–3% spread AMBER, and 60-case property-style invariant test.
- `chaos_feed`: **1 passed; 0 failed** (0.01 s).
- `stellar contract build`: **succeeded** (`bulwark_oracle.wasm` 13.5 KB, `chaos_feed.wasm` 4.3 KB).
- `cd app && npm run build`: **succeeded** (`tsc --noEmit && vite build`, 2.73 s).
- Secret scan: **0 Stellar secret keys** found in repo.

## Deployed Testnet Addresses (`deployments/testnet.json`)

- **Network:** Stellar Testnet (`Test SDF Network ; September 2015`)
- **Admin (`alice`):** `GBX64ICIC26Y4PMDYYFL3G57IGZF7HCG7GSOS25MRKJEMTACTJ7U5LBH`
- **`bulwark_oracle`:** `CB7Z7HYHDM5XKJXDIGZJENPB5CEUIZ5MM5YAGTAUSVBTA4QQZLKJGNH4`
- **`chaos_feed` (DEMO ONLY):** `CDSOMTCNA5GNJI2AZO7YKBM6QSXDTKVLJBHQUHDXG4CK7KZM52EEK5SO`
- **Reflector external:** `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63`
- **RedStone multi-feed:** `CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3`
- **Native XLM SAC:** `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`
- **XLM config:** `max_age_s = 900`, `band_ok_bps = 100` (1%), `band_warn_bps = 300` (3%), `min_agree = 2`.
- **RED demo asset:** `Asset::Other("REDTEST")` (Reflector `XLM` + unset ChaosFeed `REDTEST`, `min_agree = 2`) → live `tier = 2 (RED)`, `lastprice = None`.

### Live Testnet Verification Transactions

| Scenario | State / Price | Tx Hash |
| --- | --- | --- |
| Initial `spike 100` (RedStone stale at 3,283 s) | **RED** / `None` (2 disagreeing fresh sources failed closed) | `d21e74ab9f7bd5347778c5af8af3182190016cb1dc66ea4cfc39004a1ad1eb8c` |
| Reset after initial spike | **GREEN** / `$0.114126` | `f3602a2c632db16f99530a23503adb17399364777fdf787cef4dc9662cabda5f` |
| `POST /chaos/drop` (`-45%`, all 3 fresh) | **AMBER** / `$0.114299` (ChaosFeed `-45.08%` outlier) | `984bb60bf8a527f2b9c9266e17dd0529bcaa57f84efa90cb7a4bf96d7a656c65` |
| `POST /chaos/stale` (age 3,604 s, all 3 fresh) | **GREEN** / `$0.114299` (ChaosFeed marked `stale`) | `6c2725ef26a5e5bf0fc7c20b527cfd82f2f73fe60885dfe9ce7d242646cb9fb4` |
| `POST /chaos/reset` | **GREEN** / `$0.114126` (all 3 `used`) | `2e60a23dc2cec0e6ecf4db8e69729a18f93e1b40daf8385f96db11524f5503b8` |
| `spike 100` (all 3 fresh — YieldBlox replay) | **AMBER** / `$0.114299` (ChaosFeed `+9,884.86%` outlier) | `c174c643aca31a211134fa34046894ead760dcca9a465e36f7ccb20df3f8c258` |
| Final `reset` | **GREEN** / `$0.114126` (all 3 `used`) | `9f0e9df1257a8abe1a9c214e1e0c55d3bc703e91eff19d04788d10a9f7336af7` |

## Known Limitations

- **RedStone testnet cadence:** Testnet pushes arrive in bursts with multi-minute quiet gaps (observed ~49 min gap before a fresh burst resumed). During gaps > 900 s, RedStone is correctly flagged `stale`.
- **Two-source tie-breaking:** With only 2 fresh sources disagreeing beyond `band_warn_bps`, no oracle can determine which is honest, so Bulwark correctly fails closed to **RED** (`None`). Adding Pyth and Chainlink in Step 2 increases quorum resilience.
- **No automated browser screenshots captured:** The browser subagent could not attach because Chrome remote debugging (`DevToolsActivePort`) is not enabled on the host Windows Chrome instance. Vite (`http://127.0.0.1:5173/` -> HTTP 200) and `keeper/server.mjs` (`http://127.0.0.1:8787` health, strict CORS, and `POST /chaos/*`) were verified directly.
- **`read_optional_decimals` overhead on RedStone multi-feed:** Currently attempts `decimals() -> u64` then `decimals() -> u32` via `try_invoke_contract` before defaulting to 8. Verified to work cleanly on live testnet, though skipping `decimals()` for known multi-feed adapters (or adding a per-source `decimals` override in `SourceCfg`) would save two failed sub-calls per Blend read.
- **Admin key centralization:** `set_asset` / `set_admin` are controlled by a single `alice` address for Step 1; multisig/timelock is out of scope for now.
- **Persistent storage TTL:** Asset configs live in Soroban persistent storage without an automated TTL bump helper yet.
- **Vite bundle chunk warning:** `@stellar/stellar-sdk` yields a single ~840 kB minified JS chunk (cosmetic only; works smoothly).

## Open Questions

1. **RedStone `decimals` config vs probing:** Should Step 2 add an explicit optional `decimals: u32` (or `kind = 2` for RedStone per-feed vs `kind = 1` for multi-feed) to avoid the two failed `try_invoke_contract("decimals")` probes per read on Soroban mainnet gas budgets?
2. **Testnet `max_age_s` for RedStone:** Should `max_age_s` stay strict at `900` s (production-honest, occasional stale RedStone on testnet) or should a separate demo asset use a looser window? (Left strict at `900` s for XLM.)
3. **Visual QA screenshot check:** Enable Chrome remote debugging (`chrome://inspect/#remote-debugging`) if automated browser screenshots at 1280 px and 400 px are desired, or inspect manually at `http://127.0.0.1:5173/`.
4. **Blend v2 `max_positions` / gas budget:** Once Step 2 wires `bulwark_oracle` into a real Blend v2 pool, measure the exact Soroban CPU/footprint cost of 3–4 upstream oracle sub-calls inside a full Blend `submit()` / liquidation call.
5. **Step 2 source expansion:** Confirm mainnet/testnet contract IDs and interfaces for Chainlink and Pyth before adding adapters.

---

## Step 2 Findings

Studied on `2026-12-23T14:39Z` before building tokens, pools, or replay scripts.

### 1. Step 1 Preflight
- `cd contracts && cargo test`: **passed** (`bulwark_oracle`: 11/11, `chaos_feed`: 1/1).
- `node keeper/readBulwark.mjs XLM`: **GREEN**, `$0.112877`, all 3 live sources fresh (`Reflector $0.112877`, `RedStone $0.112670`, `ChaosFeed $0.113038`).
- `node keeper/chaos.mjs spike 100`: `tx: c81290078c4ecc32c165eae93a3d4245c3e93bfdf4249e66310cea399c6c7cec` → **AMBER**, `$0.112773` (ChaosFeed `+9909.18%` excluded as outlier).
- Note: the follow-up `chaos.mjs reset` inside the preflight script hung waiting on Soroban RPC confirmation (diagnosed: will add a fresh retry/reset during Step 2 setup and check RPC responsiveness).

### 2. Blend v2 Testnet Contracts & Private Stack Decision
From `blend-utils/testnet.contracts.json`:
- Official shared testnet contracts: `poolFactoryV2 = CDV6RX4CGPCOKGTBFS52V3LMWQGZN3LCQTXF5RVPOOCG4XVMHXQ4NTF6`, `backstopV2 = CBDVWXT433PRVTUNM56C3JREF3HIZHRBA64NB2C3B2UNCKIS65ZYCLZA`, `emitter = CC3WJVJINN4E3LPMNTWKK7LQZLYDQMZHZA7EZGXATPHHBPKNZRIO3KZ6`, `comet = CA5UTUUPHYL5K22UBRUVC37EARZUGYOSGK3IKIXG2JLCC5ZZLI4BDWDM`, `BLND = CB22KRA3YZVCNCQI64JQ5WE7UY2VAV7WFLK6A2JN3HEX56T2EDAFO7QF`, `USDC = CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU`.
- **Key finding / discrepancy:** Activating a Blend v2 pool (`set_status(0)`) requires meeting the backstop threshold (`k = BLND^0.8 * USDC^0.2 >= 100,000`). On the shared Blend testnet deployment, `alice`/`bob` do not have trustlines or mint authority for official `BLND`/`USDC`.
- **Decision:** Deploy our own isolated private Blend v2 stack on Stellar Testnet using the official precompiled WASMs from `blend-utils/wasm_v2/` (`pool_factory.wasm`, `backstop.wasm`, `pool.wasm`) and `blend-utils/wasm_v1/` (`comet_factory.wasm`, `comet.wasm`, `emitter.wasm`), with our own issuer-minted `bBLND`/`bUSDC` backstop tokens. This mirrors `blend-utils/src/v2/testing-scripts/mock-example.ts` exactly and lets us genuinely fund both backstops past the threshold and activate **Pool A** and **Pool B** (`status = 0`). `blend-utils/` remains untouched and git-ignored.

### 3. Pool Lifecycle, `submit()`, `RequestType`, and Health Factor
- **Activation steps:** deploy factory/backstop/emitter/comet → `factory.deploy(admin, name, salt, oracle, backstop_take_rate, max_positions, min_collateral)` (starts in `Setup = 6`) → `queue_set_reserve` + `set_reserve` for each asset (no delay in `Setup`) → `lp` joins Comet with `bBLND` + `bUSDC` and deposits `50,001` LP tokens into each pool's backstop → `pool.set_status(0)` (`Admin-Active`).
- **Status enum:** `0 = Admin_Active`, `1 = Active`, `2 = Admin_On_Ice`, `3 = On_Ice`, `4 = Admin_Frozen`, `5 = Frozen`, `6 = Setup`.
- **`submit(from, spender, to, requests)`:** `RequestType` enum from `@blend-capital/blend-sdk`: `Supply = 0`, `Withdraw = 1`, `SupplyCollateral = 2`, `WithdrawCollateral = 3`, `Borrow = 4`, `Repay = 5`, `FillUserLiquidationAuction = 6`, `FillBadDebtAuction = 7`, `FillInterestAuction = 8`, `DeleteLiquidationAuction = 9`.
- **Health Factor (from `PositionsEstimate.build` in `@blend-capital/blend-sdk`):**
  - `totalEffectiveCollateral = Σ (collateral × oraclePrice × c_factor)`
  - `totalEffectiveLiabilities = Σ (liability × oraclePrice / l_factor)`
  - `borrowCap = totalEffectiveCollateral − totalEffectiveLiabilities`
  - `borrowLimit = totalEffectiveLiabilities / totalEffectiveCollateral`
  - `HF = totalEffectiveCollateral / totalEffectiveLiabilities` (`HF < 1.0` ⇒ liquidatable).
- **Auctions:** `pool.newAuction({ auction_type: AuctionType.Liquidation (0), user, bid, lot, percent })` creates a Dutch liquidation auction when `HF < 1.0` (and rejects when `HF >= 1.0`).
- **Oracle call form:** Blend always calls `oracle.lastprice(Asset::Stellar(<SAC>))`. Because `bulwark_oracle` reads upstream SEP-40 sources via `Asset::Other(<Symbol>)`, our helper sets prices on `chaos_feed` under **both** `Asset::Other(sym)` (read by Bulwark) and `Asset::Stellar(sac)` (read directly by Pool A), so Pool A and Bulwark always observe the exact same manipulated thin-feed quote.

### 4. Step 2 Deployed Contracts & Parameters (`deployments/testnet.json`)
- **Identities:** `alice` (`GBX64ICI…U5LBH`, admin & S2 borrower), `bob` (`GAT657HM…CVQ7A`, S1 attacker & S2 liquidator), `issuer` (`GDLILKHW…5L7TLP`), `lp` (`GARYXPDM…I2IQK4`).
- **Mock pool tokens (7 decimals SAC):** `tUSTRY` = `CANLN6BBERSYG62CFO4DDDTOUYV3J7EYQETSRJTSQXOCPD5QYCGWKIKB`, `tUSDC` = `CCVWJHA64SH2NAQNELUQNCNSLW5T5J2EPUAGN3WNAVQZFGRK7KDZJULN`, `tXLM` = `CAJQEFUMUZLLGUMGGD3GDXYZTZNKM7DENGJRVECGWTOGZWPSSPB7ZTJC`.
- **Private backstop LP tokens (7 decimals SAC):** `bBLND` = `CC4F7TQTBPTHIYHXUFTFUPZHP4LS7A6G2NNXJB2Q3UI56RTRZUQVNEBA`, `bUSDC` = `CBR34Z6E3GSVVZLZG7JVR5OZXHESSYTJV6I33PU25XYP2CY6AJDXC5WJ`.
- **DEMO reference feeds (additional `chaos_feed` instances):** `ref_feed_1` = `CCNK6YW6KGTT5J7T3QJGGV26DXLBOBPZTNB2CH3HBTGREDBJXEX5ESIJ`, `ref_feed_2` = `CAPHSLDEKFVY2EPFCJI7RD6V2R5AEAYXQNVOARABFA3474JCKJYCWR5P`.
- **Private Blend v2 stack:** `cometFactory` = `CCUPYO3MARPRDPBKPMSZSHCZJUFCYEBE2HL57L7PALGEZGWRHSIEN3DD`, `comet` = `CBJEJUFGP7G4LSRPVP6A7MVF4AGYZOODGW3WRZCLJSWIIO3ZQEROSAXF`, `emitter` = `CCO526SCCZGG3NKZQL4HRGAIMO6MAJ7JTD7V6GTOGG66THYD5RJOFXET`, `poolFactoryV2` = `CBZ3J3XY5I5MQWAI7LU2QLOBZRRBQHLPSNSWSHJUUCFA2JUY2LHRFZDA`, `backstopV2` = `CBRKLBX7W6KTPQF54XQFPOA7UW5RAKV2ZAEWT56JQAMHBY25X7FFPAMD`.
- **Pool A (`BulwarkDemoA`, oracle = `chaos_feed`):** `CCREBMPPURXEZYLVUVDOQWRHZ46ZNQGIMGDUO5WJTWPS3DK3VCO3EIRG` (status `0` Admin-Active, backstop `50,001 bBLND:bUSDC LP`, LP seed `1,500,000 tUSDC` / `500,000 tXLM` / `100,000 tUSTRY`).
- **Pool B (`BulwarkDemoB`, oracle = `bulwark_oracle`):** `CCGK53HG4B2YO5IOUBWGGAYBGQQLTIURE4IUSB6QH7GDKYVTUUPOFRO6` (identical reserves/backstop/LP seed, status `0` Admin-Active).
- **Reserve configs (identical on A & B):** `backstop_take_rate = 0.10`, `max_positions = 8`, `min_collateral = 0`.
  - `tUSTRY` (idx 0): `c_factor = 0.75`, `l_factor = 0.75`, `util = 0.70`, `max_util = 0.95`.
  - `tUSDC` (idx 1): `c_factor = 0.90`, `l_factor = 1.00`, `util = 0.70`, `max_util = 0.95`.
  - `tXLM` (idx 2): `c_factor = 0.75`, `l_factor = 1.00`, `util = 0.50`, `max_util = 0.95`.

### 5. Step 2 Replay Results (`replay/results/*.json`)

| Scenario | Pool A (stock `chaos_feed`) | Pool B (`bulwark_oracle`) |
| --- | --- | --- |
| **S1: YieldBlox ×100 over-borrow** (`13,003 tUSTRY`, spiked `$1.06 → $107`) | Sees `tUSTRY = $107.00`; Bob borrows **`$939,141.68 tUSDC`** (`tx: a6174df80559c1f37d0fbcd37daf86b8859e996b395b1e5cbff96e21037a572e`) against `$13,783.18` real collateral → **`POOL DRAINED`** | Sees `tUSTRY = $1.06` (**AMBER**); `borrowCap = $10,337.39`; `$939,141` borrow rejected (`Error(Contract, #1205)`) → **`ATTACK BLOCKED`** |
| **S2: Mirror −45% liquidation** (`100,000 tXLM` / `5,000 tUSDC`, dropped `$0.118 → $0.0649`) | Sees `tXLM = $0.0649`; HF **`1.7700 → 0.9735`**; Bob opens 50% liquidation auction (`tx: dc75882015d52cf22791814572190044c5d018e46463e885fa13635437cebb19`) → **`ALICE LIQUIDATABLE`** | Sees `tXLM = $0.1180` (**AMBER**); HF **`1.7700 → 1.7700`**; auction rejected (`Error(Contract, #1211)`) → **`ALICE SAFE`** |

### 6. Experiments (for Step 3 Shield Design)

Full machine-readable output: `replay/results/experiments.json`.

1. **Request matrix when Bulwark tier is RED (`lastprice = None`, forced by making `ref_feed_1` & `ref_feed_2` stale):**
   - `Supply` → **SUCCEEDED**
   - `Repay` → **SUCCEEDED**
   - `SupplyCollateral` → **SUCCEEDED**
   - `Withdraw` (uncollateralized LP supply, tested as `lp`) → **SUCCEEDED**
   - `WithdrawCollateral` → **FAILED** (`HostError: Error(WasmVm, InvalidAction)`)
   - `Borrow` → **FAILED** (`HostError: Error(WasmVm, InvalidAction)`)
   - *Design implication:* Shield can still defend a position via `Repay` and `SupplyCollateral` even while Bulwark has halted borrowing/collateral withdrawals in **RED** mode.
2. **Bundling `Repay` + `DeleteLiquidationAuction` (request type 9) in one `submit`:**
   - Tested on Pool A (identical `pool.wasm` as Pool B) against Alice's live S2 liquidation auction.
   - Both `[Repay, DeleteLiquidationAuction]` and `[DeleteLiquidationAuction, Repay]` **succeeded** in one `submit` as long as ending HF >= 1.0 (Blend validates health factor at the end of `submit()`, not between individual requests).
   - Executed `[Repay 2000 tUSDC, DeleteLiquidationAuction]` live on-chain: `tx: ce76151626194433e9ceba37cff2e82a24b0bbdbe5c17f93049c1c69393baeca`.
3. **Auth entries when `from` is a contract account (`submit(from=CONTRACT, spender=ALICE, to=CONTRACT, [SupplyCollateral])`):**
   - Requires **2 auth entries**:
     1. `spender` (`ALICE`, `source_account`): `root_invocation = pool.submit(...)` with `sub_invocation = token.transfer(ALICE -> pool, amount)`.
     2. `from` (`CONTRACT`, `address_v2`): `root_invocation = pool.submit(...)` with **no** sub-invocations.
   - When `from == spender == CONTRACT` with zero token balance, simulation failed with `Error(Contract, #10)` (insufficient balance) before returning auth entries.
   - *Design implication:* Either Shield implements `__check_auth` to authorize `pool.submit` calls targeting its own position, **or** Shield directly invokes `pool.submit` via `env.invoke_contract` (in which case Soroban auto-authorizes `env.current_contract_address()` without needing `__check_auth`).
4. **Resource cost — Pool A (1-source `chaos_feed`) vs Pool B (3-source `bulwark_oracle`):**
   - Identical `SupplyCollateral (1,000 tXLM) + Borrow (10 tUSDC)` `submit`:
     - **Pool A:** `4,634,132` CPU insns (`4.63%` of 100M limit), `14` read-only entries, `7` read-write entries, `240` diskReadBytes, `1,764` writeBytes, `27,908` stroops min fee.
     - **Pool B:** `10,429,235` CPU insns (`10.43%` of 100M limit), `24` read-only entries, `7` read-write entries, `240` diskReadBytes, `1,764` writeBytes, `31,700` stroops min fee.
     - **Delta:** `+5,795,103` CPU (**2.25×**), `+10` read-only entries, `0` write-entry/byte delta (confirms `bulwark_oracle` is strictly read-only), `+3,792` stroops (`+0.00038 XLM`).
   - *Design implication:* Plenty of CPU headroom; the tighter constraint when adding Chainlink/Pyth/Shield later will be **total read-only ledger entries** (`31` total entries already on Pool B).

### 7. Step 2 Known Limitations & Unresolved Questions
- **Reference feeds are DEMO stand-ins:** `ref_feed_1` and `ref_feed_2` are additional `chaos_feed` instances because real Reflector/RedStone/Chainlink feeds do not cover mock tokens (`tUSTRY`, `tUSDC`, `tXLM`). Their timestamps expire after `900` s; run `node replay/refresh.mjs` if idle > 15 min.
- **No automated browser screenshots:** Chrome remote debugging (`DevToolsActivePort`) is not enabled on the host machine; Vite build (`tsc --noEmit && vite build`), HTTP 200, and `keeper/server.mjs` replay endpoints were verified directly.
- **`Experiment 2` note:** Tested on Pool A's live liquidation auction (exact same `pool.wasm` as Pool B) rather than temporarily collapsing all 3 feeds on Pool B. Also note: we did not yet test `DeleteLiquidationAuction` when ending HF remains `< 1.0`.
- **`reset.mjs` and preflight RPC flakiness:** One preflight `chaos.mjs reset` stayed `NOT_FOUND` at `fee = 100000`. Raised `keeper/lib.mjs` fee cap to `1,000,000` and added retry logic in `replay/lib.mjs` (`fee = 2,000,000`, 2 attempts).
- **Unresolved for Step 3:** Exact testnet/mainnet addresses & interfaces for Chainlink/Pyth; whether Shield holds collateral tokens directly (`spender = shield`) or pulls from the owner via allowance; exact read-only ledger-entry cap once 4–5 upstream feeds + Shield run in one transaction.

---

## Step 4 Findings

Studied on `2026-12-24` after pulling PR #1 (`f2dbad0`).

### 1. Smoke Checks (Steps 1–3)
- `cd contracts && cargo test`: **24 passed; 0 failed** (`bulwark_oracle`: 11/11, `chaos_feed`: 1/1, `shield_account`: 12/12).
- `node --test replay/verdict.test.mjs`: **21 passed; 0 failed**.
- `node keeper/readBulwark.mjs XLM`: returned **`RED (None)`** because RedStone testnet was `991s` old (> `900s`) and ChaosFeed had not been updated since the previous day (`50,138s`). Expected honest fail-closed behavior.
- Note: local working tree had an uncommitted `replay/results/shield.json` run (`CDK3LH…`, `repaid: 1015.6250058`, `tip: 5.078125`, `hfAfterDefend: 1.6`) and untracked `contracts/contracts/shield_account/test_snapshots/`.

### 2. Reserve Accounting & Divergence Analysis (`shield_account`)
- `DataKey::Reserve` tracks owner-deposited `repay_asset` (incremented in `deposit_reserve`, decremented in `withdraw_reserve` and `defend`).
- `defend()` enforces **both** `repay + tip <= reserve` AND `token.balance(&shield) >= repay + tip`.
- `repay()` snapshots `bal_before` / `bal_after` and refunds any excess back to `owner`, leaving `DataKey::Reserve` untouched.
- **Direct transfer divergence:** If someone transfers `repay_asset` directly to the Shield (bypassing `deposit_reserve`), `token.balance(&shield) > DataKey::Reserve`. Neither a keeper nor a stranger can extract those extra tokens (`defend()` is bounded by `DataKey::Reserve`, and `withdraw_reserve()` is owner-only and bounded by `DataKey::Reserve`). However, those unsolicited tokens are locked harmlessly in the contract (not a theft or accounting-corruption vector). Verified by unit test.
- **Self-authorization:** `shield_account` owns its Blend v2 position directly and uses `env.authorize_as_current_contract(...)` to authorize Blend's nested `token.transfer(shield, pool, amount)` during `SupplyCollateral` and `Repay`.

### 3. `ShieldFactory` Design (`contracts/contracts/shield_factory`)
- Uses `env.deployer().with_current_contract(salt).deploy_v2(wasm_hash, constructor_args)` (Soroban SDK 30).
- **Salt:** deterministic `sha256(owner || pool)` (via XDR bytes of `(owner, pool)`), preventing duplicates per `(owner, pool)`.
- **Registry:** indexed persistent storage (`DataKey::Count` + `DataKey::ShieldAt(index) -> Address`) plus `DataKey::Shield(owner, pool) -> Address` for O(1) lookup and duplicate rejection. Avoids unbounded growth in a single `instance` entry.
- **No admin backdoor:** `admin` can only rotate `shield_wasm_hash` via `set_wasm_hash` for *future* deployments; the factory has zero control over any deployed Shield.
- **Validation:** duplicates the same parameter bounds as `ShieldAccount` before deploying (`trigger_hf >= 1.10`, `target_hf >= trigger_hf`, `max_repay > 0`, `tip_bps <= 100`, `daily_cap > 0`).

### 4. 24-Hour Rolling Spend Cap & Oracle Tier Visibility
- **Fixed 24-hour window (`86_400 s`)** in instance storage (`DataKey::WindowStart`, `DataKey::WindowSpent`). Resets lazily when `now >= window_start + 86_400`.
- `defend()` caps `repay + tip <= remaining_cap` (scaling `repay` down with `floor(remaining * 10_000 / (10_000 + tip_bps))`) and returns `Error::CapReached` when nothing fits. Owner-initiated `repay()` does not consume the cap.
- Fallible `tier(Asset::Stellar(asset))` probe records the worst oracle tier (`0` GREEN, `1` AMBER, `2` RED, or `None` for plain feeds without `tier()`) in `DefendEvent` without adding new failure modes.
- **Scenarios standardized:** **S1 Over-borrow**, **S2 Wrongful liquidation**, **S3 Blackout (fail-closed)**, **S4 Honest crash (Shield defense)**.

### 5. What Was Built (Step 4)
- **`contracts/contracts/shield_factory/`** (5,118 bytes optimized WASM, hash `20c9b84a7bfd60b798295024090b70f0ecc3f2df4f08432f535ea298b64c3576`):
  - `__constructor(admin, shield_wasm_hash)`, `create(owner, pool, oracle, repay_asset, trigger_hf, target_hf, max_repay, tip_bps, daily_cap) -> Address`, `shield_of(owner, pool)`, `shields()`, `count()`, `set_wasm_hash(new_hash)`.
  - Uses `deploy_contract(ContractExecutable::Wasm(wasm_hash), constructor_args)` with deterministic `sha256(owner || pool)` salt and indexed persistent registry. Emits `ShieldCreated`. Zero admin backdoor over deployed Shields.
- **`contracts/contracts/shield_account/`** (18,687 bytes optimized WASM, hash `f18b744bf67366fc01d32c35b08192bc5877162421030d0631d8f54543c18c87`):
  - Added `daily_cap` (rolling fixed 24h window `86_400 s`), `spent_in_window()`, `remaining_cap()`, `window_resets_at()`, `Error::CapReached = 10`.
  - Added fallible `tier(Asset::Stellar(asset))` probe recording worst oracle tier in `DefendEvent` alongside `spent_in_window` and `remaining_cap`.
- **Scripts & Keeper:** `scripts/deploy-step4.mjs`, `scripts/demo.sh`, `replay/summary.mjs` (emits `summary.json` + offline `summary.html`), `replay/topup.mjs`, updated `replay/shield.mjs` (uses `ShieldFactory` with `daily_cap = 3,000 tUSDC`), updated `keeper/autodefend.mjs` (discovers Shields from `factory.shields()`, skips cap-exhausted Shields, supports `--once`), updated `replay/verdict.mjs` + `verdict.test.mjs` (+4 S4 tests).
- **Dashboard (`app/`):**
  - `PriceBand.tsx`: replaced SVG-crowded text labels with numbered markers + off-scale rail arrows and a responsive card legend row (name, price, % deviation, status chip) below — zero overlap at 1280 px and 400 px.
  - `ShieldTab.tsx`: displays live factory registry (`factory.shields()`), health factor, trigger/target, reserve, remaining 24h cap, window reset time, and S4 naming.
  - `App.tsx` / `ExploitReplay.tsx`: consistent **S1–S4** naming and `ShieldFactory` header link.

### 6. Step 4 Test Counts & Build Results
- `cd contracts && cargo test` (**33 passed; 0 failed**):
  - `bulwark_oracle`: **11 passed; 0 failed**
  - `chaos_feed`: **1 passed; 0 failed**
  - `shield_account`: **19 passed; 0 failed** (adds partial cap + `CapReached` + 24h rollover, owner `repay` cap exemption, oracle tier visibility, direct-transfer reserve divergence, malicious keeper tip bound, zero `daily_cap` rejection, and 24-case randomized property invariant test)
  - `shield_factory`: **2 passed; 0 failed** (factory-deployed Shield working end-to-end against Blend v2 WASM with strict auth, duplicate rejection, owner auth, validation, no admin backdoor)
- `cd contracts && stellar contract build`: **all 4 WASMs built cleanly** (`bulwark_oracle` 13.5 KB, `chaos_feed` 4.4 KB, `shield_account` 18.7 KB, `shield_factory` 5.1 KB).
- `node --test replay/verdict.test.mjs`: **25 passed; 0 failed** (includes 4 new S4 tests).
- `cd app && npm run build`: **passed** (`tsc --noEmit && vite build`, 7.22 s).

### 7. Step 4 Deployed Addresses (`deployments/testnet.json`)
- **`shieldFactory`:** `CA3AVJBDFR436GNPY54ZJ6CR5X43VFL42APKYMJ2EUMB3XMGFC6RWQO6` (`tx: 2aad6c5531c145051d37f546ba0be0f85f6a21f26975939aa1c7606c95213ea7`)
- **`shieldWasmHash`:** `f18b744bf67366fc01d32c35b08192bc5877162421030d0631d8f54543c18c87`
- **`shieldFactoryWasmHash`:** `20c9b84a7bfd60b798295024090b70f0ecc3f2df4f08432f535ea298b64c3576`
- **Factory-created Shield (Alice, Pool B):** `CA3ESYRGOH7LT7B5Z6V5A4I4Z6QDQG7F4XDZCYQMQRH7IQZS3B64QIY3` (`tx: 096c5beabe5af5d36d8679034eacb7a5462232250618fceaa9290a0e43cb3ece`)

### 8. Step 4 Live Demo Results
- **Initial `bash scripts/demo.sh` run (906 s / 15m 6s):** caught two real bugs — (1) `alice` had `0.00 tXLM` left after prior Step 2/3 Shield runs (causing `#10` in S2 B & S4), and (2) `summary.mjs` passed `s3B` directly to `evaluateS3Verdict` instead of mapping `s3B.oracleDiag?.tierName`.
- **Fixes applied:** added `replay/topup.mjs` (integrated into `demo.sh` step 1b) and fixed the 1-line `tierName` mapping in `summary.mjs`.
- **Verification run after fixes (279 s / 4m 39s, exit 0):**
  - **S1 Over-borrow:** Pool A `POOL DRAINED` · Pool B `ATTACK BLOCKED`
  - **S2 Wrongful liquidation:** Pool A `ALICE LIQUIDATABLE` · Pool B `ALICE SAFE` (`open: b6ba7558…3d51`, `drop: e8ca85ce…f7ee`)
  - **S3 Blackout (fail-closed):** Pool B `BLOCKED: NO SECOND SOURCE` (RED, `None`, `InvalidAction`; `clear: 8cc5f1b4…6f7`, `spike: 62ca8204…c05`)
  - **S4 Honest crash (Shield defense via factory):** `DEFENDED` — `supply: 48f91cf0…9e1e`, `borrow: e4feace5…dbb3`, `reserve: 3025400e…b85`, `crash: fc05ccd4…ed3a`, `defend: 0f52c5d8…b204` (`repaid = 1,015.63 tUSDC`, `tip = 5.08 tUSDC`, `HF 1.2750 → 1.6000`, `spent = 1,020.70 / 3,000.00 tUSDC`, `remainingCap = 1,979.30 tUSDC`).
  - `node keeper/autodefend.mjs --once`: discovered `CA3ESYR…` from `factory.shields()` and skipped cleanly (`HF=1.6000 >= trigger=1.30`).
  - Generated `replay/results/summary.json` and self-contained offline `replay/results/summary.html`.

### 9. Step 4 Known Limitations & Unresolved Questions
- **Direct token donations remain locked:** unsolicited `repay_asset` sent directly to a Shield (bypassing `deposit_reserve`) cannot be extracted by keepers or withdrawn via `withdraw_reserve`. Safe (no theft or cap bypass), noted for potential future owner-sweep method.
- **Full `demo.sh` runtime:** ~15 min on testnet because each scenario resets all 3 feeds (`18` sequential txs) individually; keeping full resets guarantees standalone script safety. A future `--fast` flag could skip redundant resets inside `demo.sh`.
- **No automated browser screenshots:** Chrome remote debugging (`DevToolsActivePort`) is still not enabled on this host; `PriceBand` and `ShieldTab` builds were verified via `tsc --noEmit && vite build`.
- **Full `demo.sh` not re-run a second time end-to-end after fixing `topup.mjs` + `summary.mjs`:** only the affected steps (`topup.mjs`, `s2.mjs B`, `shield.mjs`, `summary.mjs`, `autodefend.mjs --once`) were re-run cleanly (all exited 0). Run `bash scripts/demo.sh` before final submission to verify one uninterrupted exit-0 run.
- **Unresolved for Step 5:** Chainlink/Pyth testnet/mainnet contract IDs and interfaces, demo video, and final submission packaging.

---

## Step 4 resume, state at start

Recorded on `2026-12-24` before resume edits:
- **Git:** `main` at `0c17624` (ahead of `origin/main` by 5 commits), working tree clean.
- **Files present:** `contracts/contracts/shield_factory/{src/lib.rs,src/test.rs}`, `contracts/contracts/shield_account/{src/lib.rs,src/test.rs}`, `scripts/demo.sh`, `replay/results/{summary.html,summary.json,shield.json}`, `replay/shield.mjs`, `keeper/autodefend.mjs`, `app/src/components/{PriceBand.tsx,ShieldTab.tsx}`, `README.md`, `STATUS.md`. `replay/demo.mjs` does not exist (orchestration lives in `scripts/demo.sh` + `replay/summary.mjs`).
- **`cargo test` at start:** **33 passed; 0 failed** (`bulwark_oracle` 11, `chaos_feed` 1, `shield_account` 19, `shield_factory` 2).
- **Live factory check:** `shieldFactory = CA3AVJBDFR436GNPY54ZJ6CR5X43VFL42APKYMJ2EUMB3XMGFC6RWQO6`, `count() = 1`, `shields() = ["CA3ESYRGOH7LT7B5Z6V5A4I4Z6QDQG7F4XDZCYQMQRH7IQZS3B64QIY3"]`, `wasm_hash()` = local `shield_account.wasm` sha256 `f18b744bf67366fc01d32c35b08192bc5877162421030d0631d8f54543c18c87`.
- **Resume additions:**
  - Added 3 tests (+2 in `shield_account`: `test_daily_cap_accumulates_across_multiple_defends_in_same_window`, `test_defend_tiny_remaining_cap_returns_cap_reached`; +1 in `shield_factory`: `test_factory_multiple_owners_and_pools_and_wasm_hash_auth`), tightened `test_defend_records_oracle_tier_when_present` to parse the XDR `DefendEvent` map and assert `oracle_tier == U32(1)`, and raised `test_property_defend_invariants` from 24 to **40 cases**. Total **`cargo test`: 36 passed; 0 failed**.
  - Optimized `resetAllMockFeeds` in `replay/lib.mjs` to skip writes for slots already at true price and `< 300 s` old (keeps `>= 600 s` freshness headroom vs `max_age_s = 900`, cutting `demo.sh` from ~906 s to ~405–418 s).
  - **Two consecutive `bash scripts/demo.sh` runs:**
    - Run 1: **exit 0, 418 s** — all scenarios matched expected verdicts; S4 spent `1,020.70 tUSDC` (`spent = 2,041.41 / 3,000.00`, `remaining_cap = 958.59`).
    - Run 2: **exit 1, 405 s** — S1 A/B, S2 A/B, and S3 B passed identically; S4's third `defend()` in the same 24 h window was **legitimately capped live by `daily_cap`** (`repaid = 953.8246124`, `hfAfter = 1.5755619`, live `spent_in_window = 29999999999`, **`remaining_cap = 1` stroop**). Because `hfAfter < 1.59`, `shield.mjs` exited non-zero as coded (and did not overwrite Run 1's `shield.json`).






