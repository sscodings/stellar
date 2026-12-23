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

