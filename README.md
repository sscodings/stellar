# Bulwark

**Problem:** Lending pools bound to a single thin-market oracle can be drained by a brief price spike (over-borrowing) or trigger wrongful liquidations on a flash crash.
**Solution:** Bulwark combines a multi-source SEP-40 aggregating oracle (`bulwark_oracle`) that filters outliers, reports the conservative **oldest** agreeing timestamp, and fails closed (`None`) when quorum is lost, with a per-user smart account (`shield_account` via `shield_factory`) that lets permissionless keepers repay debt within a 24-hour spend cap during honest crashes.

## Integrated Oracles

- **Reflector** (`CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63`) — SEP-40 CEX/DEX feed (14 decimals, seconds, ~300 s cadence).
- **RedStone Multi-feed** (`CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3`) — 8 decimals, millisecond `package_timestamp` (deviation-triggered; `max_age_s` override `7200 s`).
- **Chainlink Data Feeds Proxy** (`CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4`) — `latest_round(data_id, 18)` returning `Round { answer: i256, round_id: u64, timestamp: u64 }` (seconds, 0.5% deviation / 24h heartbeat; `max_age_s` override `10800 s`). BTC/USD `data_id`: `0x01a0b4d920000332000000000000000000000000000000000000000000000000`.
- **Pyth is NOT integrated.**

### Assets & Stand-in Transparency

| Asset | Oracle | Sources | DEMO stand-in? |
| --- | --- | --- | --- |
| **`BTC`** | Oracle v2 (`deploy-step5.mjs`) | Reflector (`BTC`) + RedStone (`BTC`) + Chainlink (`BTC/USD`) | **No** — 3 real sources only |
| **`BTCDEMO`** | Oracle v2 (`deploy-step5.mjs`) | Same 3 real sources + `chaos_feed` (`BTCDEMO`) | **Yes** — 4th source is a controllable DEMO attacker |
| **`XLM`** | Oracle v2 (`deploy-step5.mjs`) | Reflector (`XLM`) + RedStone (`XLM`) | **No** — may legitimately show `RED`/stale when RedStone is quiet > 2h |
| **`REDTEST`** | Oracle v1 (and v2) | Reflector (`XLM`) + unset `chaos_feed` (`REDTEST`) | **Yes** — demonstrates fail-closed `RED` (`None`) |
| **`tUSTRY` / `tUSDC` / `tXLM`** | Pool A (`chaos_feed`) / Pool B (Oracle v1) | `chaos_feed` + `ref_feed_1` + `ref_feed_2` | **Yes** — mock pool tokens cannot be priced by real feeds |

> **Why two oracle instances?** Blend pools bind to one oracle address at creation, and deployed Oracle v1 (`CB7Z7...GNH4`) has no `update_current_contract_wasm` upgrade method. Oracle v2 adds Chainlink (`kind = 2`), per-source `max_age_s`, and the oldest-timestamp fix without disturbing Pools A and B or their S1–S4 verdicts.

## Architecture

```mermaid
flowchart LR
  R["Reflector (SEP-40)"] --> BO2["bulwark_oracle v2 (Live BTC / BTCDEMO / XLM)"]
  RS["RedStone Multi-feed"] --> BO2
  CL["Chainlink Proxy (BTC/USD)"] --> BO2
  CF["chaos_feed (DEMO attacker)"] --> BO2

  R --> BO1["bulwark_oracle v1 (CB7Z7...GNH4)"]
  RS --> BO1
  CF --> BO1
  RF1["ref_feed_1 (DEMO stand-in)"] --> BO1
  RF2["ref_feed_2 (DEMO stand-in)"] --> BO1

  CF --> PA["Pool A · Stock (CCRE...EIRG)"]
  BO1 --> PB["Pool B · Protected (CCGK...FRO6)"]

  SF["shield_factory (CA3A...WQO6)"] -->|deploys| SA["shield_account (per user/pool)"]
  SA -->|"Repay + DeleteLiquidationAuction"| PB
  K["Keeper (autodefend.mjs)"] -->|"defend(keeper)"| SA
```

## Scenarios

| Code | Name | Script | Pool A (stock, single thin feed) | Pool B (Bulwark Oracle v1 + Shield) |
| --- | --- | --- | --- | --- |
| **S1** | Over-borrow (YieldBlox ×100) | `replay/s1.mjs` | `POOL DRAINED` (oversized borrow succeeds) | `ATTACK BLOCKED` (AMBER, `#1205`, normal borrow succeeds) |
| **S2** | Wrongful liquidation (−45% drop) | `replay/s2.mjs` | `ALICE LIQUIDATABLE` (auction opened) | `ALICE SAFE` (AMBER, HF ≥ 1.0, `#1211`) |
| **S3** | Blackout (fail-closed) | `replay/s3.mjs` | N/A | `BLOCKED: NO SECOND SOURCE` (RED, `None`, `InvalidAction`) |
| **S4** | Honest crash (Shield defense) | `replay/shield.mjs` | Unprotected loan drops below 1.30 | `DEFENDED` (factory Shield repays, HF ≥ 1.59, 24h cap tracked) |

## Deployed Testnet Contracts (`deployments/testnet.json`)

- **Network:** Stellar Testnet (`Test SDF Network ; September 2015`)
- **Oracle v1 (`bulwarkOracle`, bound to Pool B):** `CB7Z7HYHDM5XKJXDIGZJENPB5CEUIZ5MM5YAGTAUSVBTA4QQZLKJGNH4`
- **Oracle v2 (`bulwarkOracleV2`, live BTC/BTCDEMO/XLM):** *pending deployment — run `scripts/deploy-step5.mjs` with `stellar` CLI and `alice` key*
- **`chaos_feed` (DEMO stand-in / attacker):** `CDSOMTCNA5GNJI2AZO7YKBM6QSXDTKVLJBHQUHDXG4CK7KZM52EEK5SO`
- **`ref_feed_1` (DEMO stand-in):** `CCNK6YW6KGTT5J7T3QJGGV26DXLBOBPZTNB2CH3HBTGREDBJXEX5ESIJ`
- **`ref_feed_2` (DEMO stand-in):** `CAPHSLDEKFVY2EPFCJI7RD6V2R5AEAYXQNVOARABFA3474JCKJYCWR5P`
- **Reflector external:** `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63`
- **RedStone multi-feed:** `CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3`
- **Chainlink Data Feeds Proxy:** `CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4`
- **`shield_factory`:** `CA3AVJBDFR436GNPY54ZJ6CR5X43VFL42APKYMJ2EUMB3XMGFC6RWQO6`
- **Pool A (`BulwarkDemoA`, oracle = `chaos_feed`):** `CCREBMPPURXEZYLVUVDOQWRHZ46ZNQGIMGDUO5WJTWPS3DK3VCO3EIRG`
- **Pool B (`BulwarkDemoB`, oracle = Oracle v1):** `CCGK53HG4B2YO5IOUBWGGAYBGQQLTIURE4IUSB6QH7GDKYVTUUPOFRO6`
- **Mock pool tokens:** `tUSTRY` (`CANLN6...WKIKB`), `tUSDC` (`CCVWJH...ZJULN`), `tXLM` (`CAJQEF...ZTJC`)

## How to Run the 3-Minute Demo

Requires Rust (`wasm32v1-none`), Stellar CLI `30.x`, Node `24.x`, and funded testnet identities (`alice`, `bob`; `issuer` only if `replay/topup.mjs` needs to mint).

```bash
# If using WSL Ubuntu / nvm:
export PATH="$HOME/.nvm/versions/node/v24.10.0/bin:$HOME/.cargo/bin:$PATH"
export NODE_OPTIONS="--dns-result-order=ipv4first --no-network-family-autoselection"

# 1. Build & deploy Oracle v2 (one-time, leaves Pools A/B untouched)
cd contracts && stellar contract build && cd ..
node scripts/deploy-step5.mjs

# 2. Read live 3-real-source BTC & run a live attack on BTCDEMO
node keeper/readBulwark.mjs BTC
node keeper/chaos.mjs spike 100 --asset BTCDEMO
node keeper/readBulwark.mjs BTCDEMO      # AMBER, ChaosFeed outlier excluded, price unchanged
node keeper/chaos.mjs reset --asset BTCDEMO

# 3. One-command end-to-end demo (S1-S4 + non-fatal live oracle check + summary.html)
bash scripts/demo.sh

# 4. Launch dashboard (local interactive mode)
node keeper/server.mjs &                 # localhost signing server (127.0.0.1:8787)
npm --prefix app run dev -- --host 127.0.0.1 --port 5173
```

Open `http://127.0.0.1:5173`:
- **Oracle** tab: view `BTC` (3 real sources), `BTCDEMO` (click **Spike ×100** / **Drop −45%** / **Make stale** / **Reset to live**), `XLM`, and `REDTEST`.
- **Exploit Replay (Pool A vs B · v1)** tab: side-by-side S1/S2/S3 results against real Blend v2 testnet pools.
- **S4 · Shield (Pool B · v1)** tab: live `ShieldFactory` registry, 24h spend cap, and honest-crash defense.

## Build & Test

```bash
npm install
npm --prefix app install

cd contracts && cargo test && cd ..   # 44 Rust unit & property tests
node --test replay/*.test.mjs         # 34 Node verdict & retry tests
npm --prefix app run build            # TypeScript check + Vite production bundle
```

## Verified S1–S4 Testnet Transactions (from `replay/results/`)

- **S1 Pool A (`POOL DRAINED`):** `supply_collateral` `5835834c…65ff89`, `spike` `5b8fe46d…3ae452`, `borrow` `4f4a330f…0211c8` (`$939,141.68 tUSDC` borrowed on `$13,783.18` real collateral).
- **S1 Pool B (`ATTACK BLOCKED`):** `supply_collateral` `7e6f23c1…4a6362`, `spike` `a1c0e884…928d0a`, oversized borrow rejected `#1205`, normal `$9,000` borrow `b8222684…eb3de5`.
- **S2 Pool A (`ALICE LIQUIDATABLE`):** `open` `ac348f44…f471d8`, `drop` `d5275ccc…81db10`, `auction` `07bffd48…4e3228` (`HF 1.7700 → 0.9735`).
- **S2 Pool B (`ALICE SAFE`):** `open` `0b4af3e3…eb75e9`, `drop` `3a57e6ae…bb9f95`, auction rejected `#1211` (`HF 1.7700 → 1.7700`).
- **S3 Pool B (`BLOCKED: NO SECOND SOURCE`):** `supply` `374c0807…2f5db8`, `clear` `d4978f58…beff18`, `spike` `511a6b83…34d524` (RED, `None`, `InvalidAction`).
- **S4 Pool B (`DEFENDED`, Shield `CA3ESY…4QIY3`):** `supply` `88ad250a…1b057d`, `borrow` `1062f60d…facec0`, `reserve` `b1c0bc85…d939ba`, `crash` `1d1a4e97…18f73f`, `defend` `f5e7f1a0…a0d940` (`HF 1.2750 → 1.6000`).

## Limitations

- **Pyth is not integrated** (Reflector, RedStone, and Chainlink only).
- **Oracle v1 vs v2:** Oracle v1 (bound to Pool B) still reports the *newest* agreeing timestamp; Oracle v2 fixes this to report the **oldest** agreeing timestamp, adds Chainlink (`kind = 2`), and adds per-source `max_age_s`.
- **Deviation-triggered testnet cadence:** Chainlink BTC/USD (0.5% / 24h heartbeat) and RedStone BTC show multi-hour quiet gaps on testnet; per-source overrides (`10800 s` / `7200 s`) reduce false staleness while remaining conservative.
- **No formal audit & testnet only.**

## License

[MIT](LICENSE)
