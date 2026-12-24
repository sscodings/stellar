# Step 4 report

## 1. Checklist

1. `cargo test` per-crate lines, totals, and cap-test explanation — **PASS** (36 passed; 0 failed; see Sections 2 and 3).
2. `shield_factory` live check (`count`, `shields`, `wasm_hash`, `deployments/testnet.json`) — **PASS** (`count() = 1`, `shields() = ["CA3ESYRGOH7LT7B5Z6V5A4I4Z6QDQG7F4XDZCYQMQRH7IQZS3B64QIY3"]`, local WASM sha256 matches on-chain `wasm_hash()`; see Section 4).
3. S4 `replay/shield.mjs` result (`replay/results/shield.json`) — **PASS** (`verdict = "DEFENDED"`, `hfInitial = 1.7699999`, `hfBeforeDefend = 1.2749999`, `hfAfterDefend = 1.5999999`, `repaid = 1015.6250073`, `tip = 5.078125`, `dailyCap = 3000`, `spentInWindow = 2041.4062645`, `remainingCap = 958.5937355`, `defendTx = 50bfe56866a7b025cd1fea715fba4b1dc0fd2008991cdc64049282500d1c7636`).
4. Daily cap behaviour evidence — **PASS** (both unit tests and live testnet: Run 2's third `defend()` in the same 24 h window was capped to `repaid = 953.8246124`, leaving `spent_in_window = 29999999999` and `remaining_cap = 1` stroop).
5. `keeper/autodefend.mjs` real run log lines — **PASS** (discovered `CA3ESYRGOH7LT7B5Z6V5A4I4Z6QDQG7F4XDZCYQMQRH7IQZS3B64QIY3` via `factory.shields()`; printed `skipped (healthy, HF=1.6000 >= trigger=1.30)` after Run 1 and `skipped (healthy, HF=1.5756 >= trigger=1.30)` after Run 2).
6. `bash scripts/demo.sh` two consecutive exit-0 runs — **FAIL (partial: Run 1 exited 0 in 418 s; Run 2 exited 1 in 405 s)** because the live `3,000 tUSDC` 24-hour `daily_cap` on the reused factory Shield was reached on the third defend in the same window (see Sections 6 and 8). `summary.html` and `summary.json` were generated (see Section 6).
7. Dashboard build and visual check — **PASS for build / NOT VERIFIED visually** (`cd app && npm run build` passed in 4.31 s; screenshots at 1280 px and 400 px were not captured because Chrome remote debugging `DevToolsActivePort` is not enabled on this host).
8. `README.md` and `STATUS.md` updated — **PASS** (`README.md` headings: `Architecture`, `Scenarios`, `Repo Layout`, `Prerequisites (WSL Ubuntu)`, `Build & Test`, `One-Command End-to-End Demo`, `Individual Commands`, `Dashboard`, `Honest Limitations`; `STATUS.md` added `## Step 4 Findings` and `## Step 4 resume, state at start`).

## 2. Test results

Command: `cd contracts && cargo test 2>&1 | tee /tmp/cargo_test_clean.log` (0 compiler warnings).

```text
     Running unittests src/lib.rs (target/debug/deps/bulwark_oracle-fabfa257e3528ba3)
test result: ok. 11 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.96s
     Running unittests src/lib.rs (target/debug/deps/chaos_feed-92c93cdc5f4d8f60)
test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
     Running unittests src/lib.rs (target/debug/deps/shield_account-8df06bb90d8428b6)
test result: ok. 21 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 8.08s
     Running unittests src/lib.rs (target/debug/deps/shield_factory-f7a369d581e8fc0e)
test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.25s
```

Total Rust tests: **36 passed; 0 failed** (up from 33 at resume start).
Node verdict tests (`node --test replay/verdict.test.mjs`): **25 passed; 0 failed**.

New/tightened tests added in this resume run:
- `shield_account::test::test_daily_cap_accumulates_across_multiple_defends_in_same_window` (verifies `max_repay = 20`, `daily_cap = 35`: call 1 spends `20.10`, call 2 fits remaining `14.90`, call 3 returns `Error::CapReached`).
- `shield_account::test::test_defend_tiny_remaining_cap_returns_cap_reached` (verifies `daily_cap = 1` stroop returns `Error::CapReached` without touching reserve).
- `shield_account::test::test_defend_records_oracle_tier_when_present` (tightened to inspect XDR `ContractEventBody::V0` map entries and assert `oracle_tier == U32(1)`).
- `shield_account::test::test_property_defend_invariants` (raised from 24 to 40 deterministic cases; added assertions `remaining_cap == daily_cap - spent_in_window` and `token.balance(shield) >= get_reserve`).
- `shield_factory::test::test_factory_multiple_owners_and_pools_and_wasm_hash_auth` (verifies 3 distinct Shields across 2 owners × 2 pools, `count() == 3`, `shields().len() == 3`, non-admin rejected from `set_wasm_hash`, admin rotation leaves existing Shield unchanged).

All Step 4 required test categories are covered: property test (`test_property_defend_invariants`), negative auth/param/keeper-redirect tests (`test_non_owner_calls_rejected`, `test_keeper_cannot_extract_more_than_tip_bps`, `test_tip_hard_cap_rejected`, `test_trigger_hf_below_min_rejected_at_construction`, `test_zero_daily_cap_rejected_at_construction`, `test_set_params_rejects_invalid_values`, `test_healthy_position_defend_does_nothing`, `test_paused_fails_safely`, `test_red_oracle_fails_safely`), cap tests (`test_daily_cap_partial_repay_cap_reached_and_rollover`, `test_daily_cap_accumulates_across_multiple_defends_in_same_window`, `test_defend_tiny_remaining_cap_returns_cap_reached`, `test_owner_repay_does_not_consume_daily_cap`), factory tests (`test_factory_creates_working_shield_and_registry`, `test_factory_validation_owner_auth_and_no_admin_backdoor`, `test_factory_multiple_owners_and_pools_and_wasm_hash_auth`), and reserve divergence (`test_direct_token_donation_cannot_be_extracted_or_corrupt_defend`).

## 3. The cap test failure

- **What failed:** Earlier in Step 4, `test_daily_cap_partial_repay_cap_reached_and_rollover` panicked at `assert!(h.shield().health().unwrap() < 13_000_000);`.
- **Root cause:** The test originally set `cap = 500 * ONE_TOKEN` against a `5,000 USDC` debt and `$6,375` effective collateral at `$0.085` tXLM (`HF = 1.2750`). The first capped `defend()` repaid `~497.51 USDC`, lowering debt to `~4,502.49 USDC`, which raised HF to `6,375 / 4,502.49 = 1.4159 >= trigger_hf (1.30)`. Because HF was already above `trigger_hf`, the test's own premise that a second `defend()` would still be unhealthy and hit `CapReached` was mathematically false.
- **Contract vs test change:** **Test only.** `shield_account/src/lib.rs` was not changed for this failure; `cap` in the test was changed from `500 * ONE_TOKEN` to `50 * ONE_TOKEN` (and the stale comment on line 755 was updated to match in this resume run).
- **Proof the assertion is still strict:** With `cap = 50 * ONE_TOKEN`, the first `defend()` repays `~49.75 USDC` (+`~0.25` tip), raising HF from `1.2750` to `6,375 / 4,950.25 = 1.2878 < 1.30`. The test still asserts:
  1. `res1.repaid > 0`, `spend1 <= cap`, `cap - spend1 <= 10` (rounding dust only), `res1.hf_after > res1.hf_before`, `spent_in_window() == spend1`, `remaining_cap() == cap - spend1`.
  2. `h.shield().health().unwrap() < 13_000_000` and `try_defend(&h.keeper) == Err(Ok(Error::CapReached))` immediately and again at `START_TS + WINDOW_DURATION_S - 1`.
  3. At `START_TS + WINDOW_DURATION_S` (24 h), `spent_in_window() == 0`, `remaining_cap() == cap`, `window_resets_at() == START_TS + 2 * WINDOW_DURATION_S`, and a second `defend()` succeeds with `res2.repaid > 0` and `res2.repaid + res2.tip <= cap`.

## 4. Deployed addresses

From `deployments/testnet.json` and live `stellar contract invoke`:
- `shieldFactory`: `CA3AVJBDFR436GNPY54ZJ6CR5X43VFL42APKYMJ2EUMB3XMGFC6RWQO6` (`tx: 2aad6c5531c145051d37f546ba0be0f85f6a21f26975939aa1c7606c95213ea7`)
- `shieldWasmHash` (matches local `sha256sum` and on-chain `factory.wasm_hash()`): `f18b744bf67366fc01d32c35b08192bc5877162421030d0631d8f54543c18c87`
- `shieldFactoryWasmHash`: `20c9b84a7bfd60b798295024090b70f0ecc3f2df4f08432f535ea298b64c3576`
- `factory.count()`: `1`
- `factory.shields()`: `["CA3ESYRGOH7LT7B5Z6V5A4I4Z6QDQG7F4XDZCYQMQRH7IQZS3B64QIY3"]` (created `tx: 096c5beabe5af5d36d8679034eacb7a5462232250618fceaa9290a0e43cb3ece`)
- `bulwarkOracle`: `CB7Z7HYHDM5XKJXDIGZJENPB5CEUIZ5MM5YAGTAUSVBTA4QQZLKJGNH4`
- `chaosFeed` (demo stand-in): `CDSOMTCNA5GNJI2AZO7YKBM6QSXDTKVLJBHQUHDXG4CK7KZM52EEK5SO`
- `refFeed1` (demo stand-in): `CCNK6YW6KGTT5J7T3QJGGV26DXLBOBPZTNB2CH3HBTGREDBJXEX5ESIJ`
- `refFeed2` (demo stand-in): `CAPHSLDEKFVY2EPFCJI7RD6V2R5AEAYXQNVOARABFA3474JCKJYCWR5P`
- `poolA`: `CCREBMPPURXEZYLVUVDOQWRHZ46ZNQGIMGDUO5WJTWPS3DK3VCO3EIRG`
- `poolB`: `CCGK53HG4B2YO5IOUBWGGAYBGQQLTIURE4IUSB6QH7GDKYVTUUPOFRO6`

Live `CA3ESYRGOH7LT7B5Z6V5A4I4Z6QDQG7F4XDZCYQMQRH7IQZS3B64QIY3` state after Run 2:
`health: "15755619"`, `get_reserve: "5414062646"`, `spent_in_window: "29999999999"`, `remaining_cap: "1"`, `window_resets_at: 1798190494`.

## 5. Scenario results table

Read from `replay/results/*.json` (Run 2 for S1–S3; Run 1 for `shield.json` because Run 2 exited before overwriting it):

| Scenario | Pool | Verdict | Key numbers | Sample tx hash |
| --- | --- | --- | --- | --- |
| S1 Over-borrow | A | `POOL DRAINED` | `tUSTRY $107.00`, borrowed `$939,141.68` on `$13,783.18` true collateral | `04b30963766b29b02cf9602a837710ca0fc583bebc4c2ff5c314accbb4374fa8` |
| S1 Over-borrow | B | `ATTACK BLOCKED` | `tUSTRY $1.06 (AMBER)`, cap `$10,337.39`, borrowed `$9,000.00` | `99056d814e9ecf230e59649d21b605c73f15d3d1146277ac23b3640e7c77711f` |
| S2 Wrongful liquidation | A | `ALICE LIQUIDATABLE` | `tXLM $0.0649`, HF `1.7700 → 0.9735`, 50% auction created | `e48ffc9eb4bbc14efada7c6e532d775e4d9d2141558a44bedd7f53abc07bf9aa` |
| S2 Wrongful liquidation | B | `ALICE SAFE` | `tXLM $0.1180 (AMBER)`, HF `1.7700 → 1.7700`, auction rejected `#1211` | `7a177d7c80b8e8cd3c9bcd00f908f19d53b4688f223c80a3adc1cf066f416286` |
| S3 Blackout (fail-closed) | B | `BLOCKED: NO SECOND SOURCE` | `tier = RED`, `lastprice = None`, borrow rejected `InvalidAction` | `c6b9d2040b2eb533e135531072afe4eadd49c87db16f8f2ee8f6ba2f0e12fd3d` |
| S4 Honest crash (Shield) | B | `DEFENDED` | HF `1.7700 → 1.2750 → 1.6000`, repaid `$1,015.63`, tip `$5.08`, spent `$2,041.41 / $3,000.00` | `50bfe56866a7b025cd1fea715fba4b1dc0fd2008991cdc64049282500d1c7636` |

## 6. demo.sh runs

- **Run 1:** exit code **`0`**, elapsed **`418s`** (6m 58s).
- **Run 2:** exit code **`1`**, elapsed **`405s`** (6m 45s). S1 A/B, S2 A/B, and S3 B passed; S4 failed its `hfAfter >= 1.59` assertion with `defend validation failed (repaid=953.8246124, hfAfter=1.5755619)` because the third `defend()` in the same 24 h window hit the live `3,000 tUSDC` `daily_cap` (`spent_in_window = 29999999999`, `remaining_cap = 1` stroop). `summary.mjs` then read Run 1's `shield.json` because Run 2 exited before rewriting `shield.json`.

Final verdict block from Run 1 (`/tmp/demo_run1.log`, verbatim):

```text
=== BULWARK DEMO SUMMARY ===
  S1 Over-borrow (YieldBlox ×100)         | A: POOL DRAINED       | B: ATTACK BLOCKED
  S2 Wrongful liquidation (−45% drop)     | A: ALICE LIQUIDATABLE | B: ALICE SAFE
  S3 Blackout (fail-closed, single source) | A: N/A                | B: BLOCKED: NO SECOND SOURCE
  S4 Honest crash (Shield defense)        | A: UNPROTECTED        | B: DEFENDED

JSON: /home/acer/oracle-shield/replay/results/summary.json
HTML: /home/acer/oracle-shield/replay/results/summary.html
OK: 10. Generate summary.json & summary.html

Total demo elapsed time: 418s
Demo completed cleanly!
```

`replay/results/summary.html` path: `/home/acer/oracle-shield/replay/results/summary.html`.
First 35 lines of `replay/results/summary.json`:

```json
{
  "generatedAt": "2026-12-24T09:43:11.030Z",
  "network": "testnet",
  "allPassed": true,
  "contracts": {
    "bulwarkOracle": "CB7Z7HYHDM5XKJXDIGZJENPB5CEUIZ5MM5YAGTAUSVBTA4QQZLKJGNH4",
    "chaosFeed": "CDSOMTCNA5GNJI2AZO7YKBM6QSXDTKVLJBHQUHDXG4CK7KZM52EEK5SO",
    "refFeed1": "CCNK6YW6KGTT5J7T3QJGGV26DXLBOBPZTNB2CH3HBTGREDBJXEX5ESIJ",
    "refFeed2": "CAPHSLDEKFVY2EPFCJI7RD6V2R5AEAYXQNVOARABFA3474JCKJYCWR5P",
    "shieldFactory": "CA3AVJBDFR436GNPY54ZJ6CR5X43VFL42APKYMJ2EUMB3XMGFC6RWQO6",
    "poolA": "CCREBMPPURXEZYLVUVDOQWRHZ46ZNQGIMGDUO5WJTWPS3DK3VCO3EIRG",
    "poolB": "CCGK53HG4B2YO5IOUBWGGAYBGQQLTIURE4IUSB6QH7GDKYVTUUPOFRO6"
  },
  "scenarios": [
    {
      "code": "S1",
      "title": "Over-borrow (YieldBlox ×100)",
      "poolA": {
        "verdict": "POOL DRAINED",
        "expected": "POOL DRAINED",
        "metrics": "tUSTRY $107.00 · Borrowed $939,141.68 (true coll. $13,783.18)",
        "txCount": 3
      },
      "poolB": {
        "verdict": "ATTACK BLOCKED",
        "expected": "ATTACK BLOCKED",
        "metrics": "tUSTRY $1.06 (AMBER) · Cap $10,337.39 · Borrowed $9,000.00",
        "txCount": 3
      }
    },
    {
      "code": "S2",
      "title": "Wrongful liquidation (−45% drop)",
      "poolA": {
        "verdict": "ALICE LIQUIDATABLE",
```

`keeper/autodefend.mjs --once` outputs:

```text
# After Run 1
[autodefend] watching 1 Shield(s) every 15s as keeper GAT657HMHVQM4LP26H2SGBSVQ2REKXYZ7UH7WXG5HOL6CORNJV3CVQ7A
[autodefend] CA3ESYRGOH7LT7B5Z6V5A4I4Z6QDQG7F4XDZCYQMQRH7IQZS3B64QIY3: skipped (healthy, HF=1.6000 >= trigger=1.30)

# After Run 2
[autodefend] watching 1 Shield(s) every 15s as keeper GAT657HMHVQM4LP26H2SGBSVQ2REKXYZ7UH7WXG5HOL6CORNJV3CVQ7A
[autodefend] CA3ESYRGOH7LT7B5Z6V5A4I4Z6QDQG7F4XDZCYQMQRH7IQZS3B64QIY3: skipped (healthy, HF=1.5756 >= trigger=1.30)
```

`cd app && npm run build` tail:

```text
dist/assets/index-A4r0vfIq.js     1,525.20 kB │ gzip: 334.77 kB
✓ built in 4.31s
```

## 7. Deviations from the prompt and design decisions

- **No `replay/demo.mjs`:** Demo orchestration lives in `scripts/demo.sh` + `replay/summary.mjs`.
- **Feed reset optimization (`replay/lib.mjs`):** `resetAllMockFeeds` reads each `(feed, token, key)` via free RPC simulation and skips writes when `price === truePrice14` and age `< 300 s` (leaving `>= 600 s` freshness headroom vs `max_age_s = 900`). Cut `demo.sh` from 906 s to 405–418 s.
- **24 h cap window design:** Fixed 24 h window (`WINDOW_DURATION_S = 86_400`) stored in instance storage (`WindowStart`, `WindowSpent`), resetting lazily on read/defend when `now >= window_start + 86_400`. `defend()` enforces `repay + tip <= min(reserve, remaining_cap)` and returns `Error::CapReached` when nothing fits. Owner `repay()` does not count against the cap.
- **Factory salt & registry:** Deterministic `sha256(owner || pool)` salt (XDR bytes) via `env.deployer().with_current_contract(salt).deploy_contract(ContractExecutable::Wasm(wasm_hash), constructor_args)`. Indexed persistent registry (`DataKey::Count`, `DataKey::ShieldAt(i)`) plus `DataKey::Shield(owner, pool)` avoids growing a single instance entry. `set_wasm_hash` only affects future deployments; deployed Shields carry no reference to the factory.
- **Reserve accounting:** `DataKey::Reserve` tracks only owner deposits via `deposit_reserve`. `defend()` checks both `total_spend <= reserve` and `token.balance(shield) >= total_spend`. Unsolicited direct transfers stay locked safely in the contract and cannot be extracted by keepers or withdrawn via `withdraw_reserve`.
- **Oracle tier visibility:** `defend()` probes `tier(Asset::Stellar(asset))` fallibly and emits the worst tier (`Some(0|1|2)` or `None`) in `DefendEvent` without adding failure modes.
- **Bundled `shield_factory/testdata/shield_account.wasm`:** Committed so `cargo test` passes on a fresh clone without a prior `stellar contract build`.

## 8. Risks, unverified items, and open questions

- **Second consecutive `demo.sh` exit-0 NOT achieved within 24 h:** Run 2 failed at S4 because the factory Shield's `3,000 tUSDC` daily cap only had `958.59 tUSDC` left after two earlier defends (`1,020.70 × 2`), so Run 2 legitimately capped repay at `953.82 tUSDC` (`HF 1.5756 < 1.59`, `remaining_cap = 1` stroop). The Shield cannot defend another `1,020.70 tUSDC` until `window_resets_at = 1798190494` (or `owner` raises `daily_cap` via `set_params`). Also, `summary.mjs` reused Run 1's `shield.json` on Run 2; consider writing a `.failed.json` or clearing stale `shield.json` at the start of `shield.mjs` in a follow-up.
- **Dashboard visual verification NOT VERIFIED:** Chrome remote debugging (`DevToolsActivePort`) is unavailable on this host, so 1280 px and 400 px screenshots of `PriceBand` (GREEN/AMBER/RED) and `ShieldTab` were not captured. Layout logic avoids overlap by moving source text labels out of the SVG into responsive `.band-cards` below it.
- **Direct unsolicited token transfers:** Safe (no theft or accounting corruption), but locked with no owner sweep method yet.
- **Testnet only, demo stand-in feeds, unaudited:** `chaos_feed`, `ref_feed_1`, `ref_feed_2` are controllable stand-ins for mock pool tokens; `XLM` on the Oracle tab uses real Reflector and RedStone testnet feeds.
- **Git push:** Local commits are ahead of `origin/main` (WSL has no GitHub credentials configured).
- **Open questions for Step 5:** Chainlink and Pyth testnet/mainnet contract IDs and interfaces, whether to raise `daily_cap` or reset `WindowStart` only on fresh demo Shields, demo video recording, and final submission packaging.

## 9. Commands for me to reproduce

```bash
export PATH="$HOME/.nvm/versions/node/v24.10.0/bin:$HOME/.cargo/bin:$PATH"
export NODE_OPTIONS="--dns-result-order=ipv4first --no-network-family-autoselection"

# 1. All Rust contract tests & WASM build
cd ~/oracle-shield/contracts
cargo test
stellar contract build

# 2. Verdict tests & dashboard build
cd ~/oracle-shield
node --test replay/verdict.test.mjs
(cd app && npm run build)

# 3. Inspect live ShieldFactory and factory Shield cap state
stellar contract invoke --id CA3AVJBDFR436GNPY54ZJ6CR5X43VFL42APKYMJ2EUMB3XMGFC6RWQO6 --source alice --network testnet --send=no -- count
stellar contract invoke --id CA3AVJBDFR436GNPY54ZJ6CR5X43VFL42APKYMJ2EUMB3XMGFC6RWQO6 --source alice --network testnet --send=no -- shields
stellar contract invoke --id CA3ESYRGOH7LT7B5Z6V5A4I4Z6QDQG7F4XDZCYQMQRH7IQZS3B64QIY3 --source alice --network testnet --send=no -- remaining_cap
stellar contract invoke --id CA3ESYRGOH7LT7B5Z6V5A4I4Z6QDQG7F4XDZCYQMQRH7IQZS3B64QIY3 --source alice --network testnet --send=no -- spent_in_window

# 4. Daily cap unit tests
(cd contracts && cargo test -p shield_account cap)

# 5. Factory Shield S4 demo (requires remaining_cap >= 1,021 tUSDC or window reset)
node replay/shield.mjs

# 6. Auto-defend keeper (single pass, discovers from ShieldFactory)
node keeper/autodefend.mjs --once

# 7. One-command demo (~7 min) + offline summary HTML
bash scripts/demo.sh
# open replay/results/summary.html
```
