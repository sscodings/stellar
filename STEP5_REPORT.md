# Step 5 report
## 1. Checklist (pass/fail per item of Section 4, evidence reference)
- **Item 1 (`cargo test` per-crate counts & new tests):** PASS — 44 passed, 0 failed across 4 crates (see Section 2).
- **Item 2 (Live `readBulwark.mjs BTC` on Oracle v2 + 3-source table):** PARTIAL / NOT VERIFIED for deployed Oracle v2 — live reads of all three underlying testnet oracles succeeded directly via RPC simulation (`0.313%` max pairwise deviation, see Section 3); `node keeper/readBulwark.mjs BTC` cannot read Oracle v2 until deployed (`stellar` CLI and `alice` signer key are absent in this environment).
- **Item 3 (Live `BTCDEMO` spike/reset attack & tx hashes):** NOT VERIFIED — blocked by missing `stellar` CLI v30 and missing `alice` signer key; `keeper/chaos.mjs`, `keeper/server.mjs`, and `scripts/deploy-step5.mjs` are implemented and ready.
- **Item 4 (Timestamp rule test + live read):** PARTIAL — unit tests PASS (`oldest_timestamp_among_agreeing_quotes_not_newest` plus 3 intentionally updated tests); live Oracle v2 read NOT VERIFIED (pending deploy).
- **Item 5 (Gas/footprint numbers for `lastprice(BTCDEMO)`):** NOT VERIFIED — `soroban-sdk v30.1.0` requires `stellar-cli v30.0.0+` to build WASM and Oracle v2 is not yet deployed on testnet (see Section 6).
- **Item 6 (`deployments/testnet.json` + `STATUS.md` oracle-per-pool mapping):** PARTIAL — Chainlink proxy, `BTC/USD` `data_id`, and `oracleV2Assets` metadata added to `deployments/testnet.json`; `bulwarkOracleV2` intentionally left unset (no fake address) until `scripts/deploy-step5.mjs` runs. `STATUS.md` documents exact oracle binding for Pools A & B and Oracle v1 vs v2.
- **Item 7 (`bash scripts/demo.sh` × 3 consecutive runs):** NOT VERIFIED — blocked by missing `stellar` CLI and testnet signer keys (`alice`, `bob`, `issuer`). Non-fatal `replay/liveOracleCheck.mjs` and `summary.mjs` live-oracle sections are implemented and ready.
- **Item 8 (`cd app && npm run build` passes + dashboard description + honesty on visual verification):** PASS — `tsc --noEmit && vite build` exited 0 in `2.89s`. Visual browser screenshots NOT VERIFIED (no browser/Playwright session).
- **Item 9 (Secret scan, `git status`, `git log`, README/STATUS headings):** PASS — 0 Stellar secret keys in working tree and full git history, 0 tracked `.env`/key files, MIT `LICENSE` present, `.gitignore` verified, clean commits created (details below after commit).

## 2. Test results (pasted `test result:` lines per crate, totals, new tests)

Rust workspace (`cd contracts && cargo test`):
- `bulwark_oracle`: `test result: ok. 19 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.83s`
- `chaos_feed`: `test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s`
- `shield_account`: `test result: ok. 21 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 5.29s`
- `shield_factory`: `test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.20s`
- **Total Rust:** **44 passed; 0 failed** (up from 36; +8 new tests in `bulwark_oracle`).

Node tests (`node --test replay/*.test.mjs`):
- `tests 34`, `suites 9`, `pass 34`, `fail 0`, `duration_ms 142.187856`.

New tests added in `contracts/contracts/bulwark_oracle/src/test.rs`:
1. `chainlink_normalization_18_to_14_exact`
2. `chainlink_zero_negative_overflow_and_trap_unavailable`
3. `chainlink_stale_quote_and_per_source_max_age`
4. `three_real_sources_agree_green`
5. `btcdemo_outlier_9000pct_excluded_amber`
6. `two_of_three_real_sources_unavailable_red`
7. `chainlink_config_validation_kind2`
8. `oldest_timestamp_among_agreeing_quotes_not_newest` (fails on old newest-timestamp logic)

Existing tests intentionally updated to assert **oldest** agreeing timestamp:
- `green_three_sources_agree` (`NOW - 10` → `NOW - 30`)
- `yieldblox_outlier_attack_excluded` (`NOW - 15` → `NOW - 25`)
- `redstone_normalization_and_overflow_safety` (`NOW - 60` → `NOW - 120`)

## 3. Chainlink findings (interface as verified, decimals, timestamp unit, cadence evidence, chosen max_age, which pair the data_id is, price comparison table)

Verified directly against Stellar Testnet proxy `CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4` (WASM hash `b64a1ccb7b8e7be002a13b698aecfc7632870c9aa888ddefb400ed9f900f4daa`, `11,884 bytes`):
- **`type_and_version()`:** `"DataFeedsProxy 1.0.0"`, `version()` = `1`
- **`description(data_id)`:** `"BTC/USD"` (confirmed pair for `0x01a0b4d920000332000000000000000000000000000000000000000000000000`)
- **`decimals(data_id)`:** `18`; `get_min_decimals(data_id)`: `8`
- **`get_cache()`:** `CAVLZXJDRGOS6UZ7BHYTYW7STQMZIOCUJIVRMT7JE7T5F6JIA3LPAOVW`
- **Signature:** `latest_round(data_id: BytesN<32>, decimals: u32) -> Result<Round, ProxyReadError>`
- **Return struct (exact XDR alphabetical order):** `struct Round { answer: i256, round_id: u64, timestamp: u64 }` (confirmed via `scvMap`: `answer: scvI256`, `round_id: scvU64`, `timestamp: scvU64`).
- **Error enum:** `ProxyReadError { NoDataPresent=50, InvalidDecimals=51, RoundsToZero=52 }`.
  - Unknown or all-zero `data_id` → `HostError: Error(Contract, #50)`.
  - `decimals` = `0` or `20` → `HostError: Error(Contract, #51)`.
  - Passing `8`, `14`, or `18` scales cleanly (`18` used in `bulwark_oracle` and normalized to `14` with checked arithmetic).
- **Timestamp unit:** **seconds** (`1798197224` = `2026-12-25T11:13:44.000Z`, age `703 s` at `1798197927`).
- **Cadence evidence (24 consecutive intervals, rounds `2730..2754`):**
  - Sorted deltas (s): `[90, 422, 525, 555, 615, 660, 765, 855, 1110, 1123, 1125, 1275, 1350, 2940, 3105, 3165, 3270, 3450, 4110, 4770, 5175, 7305, 7575, 8235]`
  - Min `90 s`, median `1,350 s` (~22.5 min), **max `8,235 s` (~2.29 h)**; 16 of 24 gaps exceeded `900 s`.
  - Chainlink docs describe `BTC/USD` as `0.5%` deviation / `86400 s` heartbeat.
  - RedStone BTC last 10 pushes also showed gaps up to `4,940 s` (~1.37 h).
- **Chosen `max_age_s`:** asset default stays `900 s` (Reflector & `chaos_feed`); optional per-source override added to `SourceCfg`: **`7,200 s` (2 h)** for RedStone and **`10,800 s` (3 h)** for Chainlink.
- **Live BTC/USD price comparison at `2026-12-25T11:25:27Z` (`1798197927`):**

| Source | Contract | Normalized Price | Age (s) | Raw Details |
| --- | --- | --- | --- | --- |
| Reflector | `CCYOZJCOPG34…MJRN63` | `$50,262.66` | `27` | `14dp`, `5026266056236381583` |
| RedStone (multi) | `CBIHT4HVRIT5…P6BK3` | `$50,105.74` | `697` | `8dp`, `5010574000000`, `pkg_ts=1798197230000` |
| Chainlink (proxy) | `CBUF6IADAWPW…PKK6O4` | `$50,116.83` | `703` | `18dp`, `50116830775796170000000`, `round=2754` |

  - **Max pairwise deviation:** **`0.313%`** (well within the `±1%` GREEN band).
- **Other feed IDs:** Only `BTC/USD` was publicly confirmed and verified on-chain; no ETH/USD or XLM/USD IDs were invented.

## 4. Oracle deployment design (new instance vs upgrade, why, which pool uses which oracle, configured assets and sources)
- **Design:** Deploy a **new** oracle instance (**Oracle v2**) via `scripts/deploy-step5.mjs` and leave Oracle v1 and Pools A & B completely untouched.
- **Why (verified on-chain):** Extracting Oracle v1's (`CB7Z7HYHDM5XKJXDIGZJENPB5CEUIZ5MM5YAGTAUSVBTA4QQZLKJGNH4`, WASM hash `9b91cd30d19632c8f6a40bf21db5d453f0b4959dd83d5ead40c8fbd3ecc46e3f`) `contractspecv0` confirmed **no upgrade method exists** (`update_current_contract_wasm` absent). Additionally, adding `data_id` and `max_age_s` to `SourceCfg` would break deserialization of already-stored v1 `AssetConfig` records.
- **Oracle-per-pool mapping:**
  - **Pool A (`BulwarkDemoA`, `CCREBMPP…EIRG`):** `chaos_feed` (`CDSOMTCN…EK5SO`)
  - **Pool B (`BulwarkDemoB`, `CCGK53HG…FRO6`):** **Oracle v1** (`CB7Z7HYH…GNH4`)
  - **Live BTC / BTCDEMO / XLM / REDTEST (Step 5):** **Oracle v2** (to be recorded in `deployments/testnet.json` under `contracts.bulwarkOracleV2` after deployment)
- **Assets configured by `scripts/deploy-step5.mjs` on Oracle v2:**
  - `Other("BTC")`: Reflector (`BTC`, 900s) + RedStone (`BTC`, 7200s) + Chainlink (`BTC/USD`, 10800s). **No `chaos_feed`.** `band_ok=100`, `band_warn=300`, `min_agree=2`.
  - `Other("BTCDEMO")`: same 3 real sources + `chaos_feed` (`BTCDEMO`, 900s, labelled `DEMO attacker`).
  - `Other("XLM")` & `Stellar(XLM_SAC)`: Reflector (`XLM`, 900s) + RedStone (`XLM`, 7200s). **`chaos_feed` removed** so `XLM` is real-sources-only (may show `RED`/stale when RedStone is quiet > 2h).
  - `Other("REDTEST")`: Reflector (`XLM`, 900s) + unset `chaos_feed` (`REDTEST`, 900s) — fail-closed `RED` demo.

## 5. Live attack demo (spike/reset outputs and tx hashes)
- **NOT VERIFIED** — blocked because `stellar` CLI v30 and the `alice` signer key are not present in this environment.
- Code is implemented in `keeper/lib.mjs` (`readLiveBtcConsensus`, `runChaosAction(..., "BTCDEMO")`), `keeper/chaos.mjs` (`--asset BTCDEMO|XLM`, default `BTCDEMO`), and `keeper/server.mjs` (`POST /chaos/{spike|drop|stale|reset}` defaulting to `BTCDEMO`).

## 6. Gas/footprint numbers
- **NOT VERIFIED** for `lastprice(BTCDEMO)` on Oracle v2:
  - Building `bulwark_oracle.wasm` failed with `error: soroban-sdk requires stellar-cli v30.0.0+ to build a contract`.
  - Oracle v2 is not deployed on testnet, so `simulateTransaction` resource metrics (CPU instructions, ledger read entries) could not be collected.
- Note: Historical Pool A vs Pool B 3-source comparison from Step 2 (`SupplyCollateral + Borrow`) remains recorded in `STATUS.md`: `4.63M → 10.43M` CPU (`+5.8M`), `14 → 24` read-only entries (`+10`).

## 7. demo.sh x3 (exit codes, elapsed, retries, verdict blocks, live-oracle section)
- **NOT VERIFIED** — blocked because `scripts/demo.sh` requires `stellar` CLI and funded testnet signer keys (`alice`, `bob`, `issuer`).
- `scripts/demo.sh` now includes non-fatal step `9b` running `replay/liveOracleCheck.mjs` (writes `replay/results/live-oracle.json`; stale real sources produce `WARN`, never exit non-zero).
- `replay/summary.mjs` now renders the `liveOracle` block in both `summary.json` and `summary.html` from `replay/results/live-oracle.json` with zero hardcoded values.

## 8. Deviations from the prompt and design decisions
1. **Repo path:** Workspace lives at `/home/sachit/Documents/stellar/stellar` (not `~/oracle-shield`).
2. **Environment blockers:** No `stellar` CLI installed (required by `soroban-sdk v30.1.0` for WASM build) and no `~/.config/stellar` keys (`alice`/`bob`/`issuer`) or `*_SECRET` env vars present. Did not bypass `soroban-sdk`'s build check and did not invent any contract IDs or tx hashes.
3. **Per-source `max_age_s` override:** Added `max_age_s: Option<u64>` to `SourceCfg` because measured Chainlink BTC/USD cadence reached `8,235 s` (~2.29 h) and RedStone BTC reached `4,940 s` (~1.37 h).
4. **Live `XLM` removes `chaos_feed` on Oracle v2:** Since `BTCDEMO` now provides the live attack demo, removing `chaos_feed` from live `XLM` keeps `XLM` pure (2 real sources), documented plainly in `README.md` and `STATUS.md`.
5. **Dashboard changes:** `app/src/oracle.ts`, `app/src/App.tsx`, `app/src/components/PriceBand.tsx`, and `app/src/index.css` updated with `BTC` / `BTCDEMO` / `XLM` / `REDTEST` asset selector, Chainlink header chip and labels, `DEMO attacker` badge on `chaos_feed`, `Oracle v1` vs `v2` indicator on every view, and `BTCDEMO` attack panel. `PriceBand` uses numbered markers + responsive CSS grid cards so 2, 3, or 4 sources never overlap. Clean pre-deploy notice shown if `bulwarkOracleV2` is absent.
6. **`STEP4_REPORT.md`:** Replaced with a short pointer to `STATUS.md` and `STEP5_REPORT.md`.

## 9. Risks, NOT VERIFIED items, open questions
- **NOT VERIFIED:** `stellar contract build` WASM output size/hash for Oracle v2.
- **NOT VERIFIED:** On-chain deployment of Oracle v2 (`scripts/deploy-step5.mjs`), `node keeper/readBulwark.mjs BTC`, live `BTCDEMO` spike/reset transactions, and live `lastprice(BTCDEMO)` simulation CPU/ledger footprint.
- **NOT VERIFIED:** Three consecutive `bash scripts/demo.sh` runs.
- **NOT VERIFIED:** Visual browser screenshots of `app/` dashboard (verified via `tsc --noEmit && vite build` only).
- **Risk:** In flat BTC markets, Chainlink (0.5% deviation / 24h heartbeat) or RedStone could exceed `10,800 s` / `7,200 s` and be marked stale. Because `min_agree = 2`, the oracle stays `GREEN`/`AMBER` with 2 fresh sources and safely fails closed to `RED` (`None`) if 2 of 3 go stale.
- **Risk:** Check `readBulwark.mjs` and `scripts/deploy-step5.mjs` on `Asset::Other("BTC")` vs `Asset::Stellar(...)` — `BTC` has no canonical SAC in this repo, so it is registered under `Other("BTC")`; `XLM` is registered under both `Other("XLM")` and `Stellar(XLM_SAC)`.

## 10. Commands for me to reproduce (exact, copy-pasteable)
```bash
export PATH="$HOME/.nvm/versions/node/v24.10.0/bin:$HOME/.cargo/bin:$PATH"
export NODE_OPTIONS="--dns-result-order=ipv4first --no-network-family-autoselection"

cd /home/sachit/Documents/stellar/stellar

# 1. Verify tests & frontend build
cd contracts && cargo test && cd ..
node --test replay/*.test.mjs
npm --prefix app run build

# 2. Build & deploy Oracle v2 (requires stellar CLI 30.x + funded alice key)
cd contracts && stellar contract build && cd ..
node scripts/deploy-step5.mjs

# 3. Live 3-real-source BTC read & BTCDEMO spike/reset attack
node keeper/readBulwark.mjs BTC
node keeper/chaos.mjs spike 100 --asset BTCDEMO
node keeper/readBulwark.mjs BTCDEMO
node keeper/chaos.mjs reset --asset BTCDEMO
node keeper/readBulwark.mjs BTCDEMO

# 4. Measure live gas/footprint of lastprice(BTCDEMO) (direct oracle read, not a pool tx)
ORACLE_V2=$(node -p "require('./deployments/testnet.json').contracts.bulwarkOracleV2")
stellar contract invoke --id "$ORACLE_V2" --source alice --network testnet --send=no -- lastprice '{"Other":"BTCDEMO"}'

# 5. Three consecutive end-to-end demo runs (S1-S4 + non-fatal live oracle check)
bash scripts/demo.sh
bash scripts/demo.sh
bash scripts/demo.sh
```
