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
