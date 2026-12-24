# Bulwark

**Problem:** Lending pools bound to a single thin-market oracle can be drained by a brief price spike (over-borrowing) or trigger wrongful liquidations on a flash crash.
**Solution:** Bulwark combines a multi-source SEP-40 aggregating oracle (`bulwark_oracle`) that filters outliers and fails closed (`None`) when quorum is lost, with a per-user smart account (`shield_account` via `shield_factory`) that lets permissionless keepers repay debt within a 24-hour spend cap during honest crashes.

## Architecture

```mermaid
flowchart LR
  R["Reflector (SEP-40)"] --> BO["bulwark_oracle (CB7Z7...GNH4)"]
  RS["RedStone Multi-feed"] --> BO
  CF["chaos_feed (demo stand-in)"] --> BO
  RF1["ref_feed_1 (demo stand-in)"] --> BO
  RF2["ref_feed_2 (demo stand-in)"] --> BO

  CF --> PA["Pool A · Stock (CCRE...EIRG)"]
  BO --> PB["Pool B · Protected (CCGK...FRO6)"]

  SF["shield_factory (CA3A...WQO6)"] -->|deploys| SA["shield_account (per user/pool)"]
  SA -->|"Repay + DeleteLiquidationAuction"| PB
  K["Keeper (autodefend.mjs)"] -->|"defend(keeper)"| SA
```

## Scenarios

| Code | Name | Script | Pool A (stock, single thin feed) | Pool B (Bulwark Oracle + Shield) |
| --- | --- | --- | --- | --- |
| **S1** | Over-borrow (YieldBlox ×100) | `replay/s1.mjs` | `POOL DRAINED` (oversized borrow succeeds) | `ATTACK BLOCKED` (AMBER, `#1205`, normal borrow succeeds) |
| **S2** | Wrongful liquidation (−45% drop) | `replay/s2.mjs` | `ALICE LIQUIDATABLE` (auction opened) | `ALICE SAFE` (AMBER, HF ≥ 1.0, `#1211`) |
| **S3** | Blackout (fail-closed) | `replay/s3.mjs` | N/A | `BLOCKED: NO SECOND SOURCE` (RED, `None`, `InvalidAction`) |
| **S4** | Honest crash (Shield defense) | `replay/shield.mjs` | Unprotected loan drops below 1.30 | `DEFENDED` (factory Shield repays, HF ≥ 1.59, 24h cap tracked) |

## Deployed Testnet Contracts (`deployments/testnet.json`)

- **Network:** Stellar Testnet (`Test SDF Network ; September 2015`)
- **`bulwark_oracle`:** `CB7Z7HYHDM5XKJXDIGZJENPB5CEUIZ5MM5YAGTAUSVBTA4QQZLKJGNH4`
- **`chaos_feed` (demo stand-in):** `CDSOMTCNA5GNJI2AZO7YKBM6QSXDTKVLJBHQUHDXG4CK7KZM52EEK5SO`
- **`ref_feed_1` (demo stand-in):** `CCNK6YW6KGTT5J7T3QJGGV26DXLBOBPZTNB2CH3HBTGREDBJXEX5ESIJ`
- **`ref_feed_2` (demo stand-in):** `CAPHSLDEKFVY2EPFCJI7RD6V2R5AEAYXQNVOARABFA3474JCKJYCWR5P`
- **Reflector external:** `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63`
- **RedStone multi-feed:** `CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3`
- **`shield_factory`:** `CA3AVJBDFR436GNPY54ZJ6CR5X43VFL42APKYMJ2EUMB3XMGFC6RWQO6`
- **Pool A (`BulwarkDemoA`):** `CCREBMPPURXEZYLVUVDOQWRHZ46ZNQGIMGDUO5WJTWPS3DK3VCO3EIRG`
- **Pool B (`BulwarkDemoB`):** `CCGK53HG4B2YO5IOUBWGGAYBGQQLTIURE4IUSB6QH7GDKYVTUUPOFRO6`
- **Mock pool tokens:** `tUSTRY` (`CANLN6...WKIKB`), `tUSDC` (`CCVWJH...ZJULN`), `tXLM` (`CAJQEF...ZTJC`)

## Verified Transactions (from `replay/results/`)

### S1: Over-borrow (YieldBlox ×100)
- **Pool A (stock `chaos_feed`):** `POOL DRAINED` — oracle saw `tUSTRY = $107.00`, Bob borrowed `$939,141.68 tUSDC` against `$13,783.18` real collateral. Txs: [supply_collateral (`5835834c…65ff89`)](https://stellar.expert/explorer/testnet/tx/5835834c6d63d3c39551f022c042527f41bbe1e85d709c1a24307dd76665ff89), [spike_thin_feed (`5b8fe46d…3ae452`)](https://stellar.expert/explorer/testnet/tx/5b8fe46d9fffd09983d0c1eae14aa7439e3f9e0e80c910821d56eedddf3ae452), [borrow_attempt (`4f4a330f…0211c8`)](https://stellar.expert/explorer/testnet/tx/4f4a330f46c190689239e185a101c518832ce2c2ef98828cc7187f1dff0211c8)
- **Pool B (`bulwark_oracle`):** `ATTACK BLOCKED` — tier `AMBER`, oracle saw `tUSTRY = $1.06`, `borrowCap = $10,337.39`, oversized `$939,141` borrow rejected (`#1205`), normal `$9,000` borrow succeeded (`bobUsdcReceived = $9,000`). Txs: [supply_collateral (`7e6f23c1…4a6362`)](https://stellar.expert/explorer/testnet/tx/7e6f23c1f191708fe2cc7bc83d82b6df361cb0778b64b1499b7adcb9474a6362), [spike_thin_feed (`a1c0e884…928d0a`)](https://stellar.expert/explorer/testnet/tx/a1c0e8844b90efef76cc3ab08d786c701be9ff763c110df4e1ec88637d928d0a), [normal_borrow (`b8222684…eb3de5`)](https://stellar.expert/explorer/testnet/tx/b8222684d13d6941806e4968dbbe474c6887b9379c0fd2bcb3d7c8e6afeb3de5)

### S2: Wrongful Liquidation (−45% Drop)
- **Pool A (stock `chaos_feed`):** `ALICE LIQUIDATABLE` — oracle saw `tXLM = $0.0649`, Alice HF `1.7700 → 0.9735`, 50% liquidation auction opened. Txs: [open_alice_position (`ac348f44…f471d8`)](https://stellar.expert/explorer/testnet/tx/ac348f443b1b77b76587126c97051a1bfd86ec01772f35a6107f85b38ff471d8), [drop_thin_feed (`d5275ccc…81db10`)](https://stellar.expert/explorer/testnet/tx/d5275cccb259395956801f4e3455b9e5aff01b9bb334e3779db0fa046481db10), [liquidation_auction (`07bffd48…4e3228`)](https://stellar.expert/explorer/testnet/tx/07bffd48e1d083153814cac0e99c308af8cb86d0363c180dc8fa3b87524e3228)
- **Pool B (`bulwark_oracle`):** `ALICE SAFE` — tier `AMBER`, oracle saw `tXLM = $0.1180`, Alice HF `1.7700 → 1.7700`, auction rejected (`#1211`). Txs: [open_alice_position (`0b4af3e3…eb75e9`)](https://stellar.expert/explorer/testnet/tx/0b4af3e3f85e9968d9d314b842386684e98f57475613d024efabf7a111eb75e9), [drop_thin_feed (`3a57e6ae…bb9f95`)](https://stellar.expert/explorer/testnet/tx/3a57e6ae050ff1de74e611eac688aa269e5cbc308a965faa8db1f14368bb9f95)

### S3: Blackout (Single-Source Fail-Closed)
- **Pool B (`bulwark_oracle`):** `BLOCKED: NO SECOND SOURCE` — tier `RED`, `lastprice = None`, oversized borrow rejected (`Error(WasmVm, InvalidAction)`). Txs: [supply_collateral (`374c0807…2f5db8`)](https://stellar.expert/explorer/testnet/tx/374c0807742342326b95174bc02ba6f7fb8865059317c178eed25dbe692f5db8), [clear_reference_feeds (`d4978f58…beff18`)](https://stellar.expert/explorer/testnet/tx/d4978f582d6ca9ec88f2626a8bdd049abbecac199a0932eabbe58a102abeff18), [spike_thin_feed (`511a6b83…34d524`)](https://stellar.expert/explorer/testnet/tx/511a6b83b9cef0c447ca69d4997e375e254bd7615b8ed515cd830506e034d524)

### S4: Honest Crash (Shield Defense via `ShieldFactory`)
- **Pool B (`bulwark_oracle` + Shield [`CA3ESY…4QIY3`](https://stellar.expert/explorer/testnet/contract/CA3ESYRGOH7LT7B5Z6V5A4I4Z6QDQG7F4XDZCYQMQRH7IQZS3B64QIY3)):** `DEFENDED` — HF `1.7700 → 1.2750 → 1.6000` (unprotected loan without Shield sits at `1.2750`), repaid `$1,015.63 tUSDC`, keeper tip `$5.08 tUSDC`, `dailyCap = $20,000` (`spentInWindow = $7,082.81`, `remainingCap = $12,917.19`, `reserveAfter = $479.30`). Txs: [supply_collateral (`88ad250a…1b057d`)](https://stellar.expert/explorer/testnet/tx/88ad250a6ff16c7a69bbca882207684886ac194bbba6acccc884fb85481b057d), [borrow (`1062f60d…facec0`)](https://stellar.expert/explorer/testnet/tx/1062f60df3ec8dc03a3ef1fc2925628462d2d99a565554b9f48e9dcd8efacec0), [deposit_reserve (`b1c0bc85…d939ba`)](https://stellar.expert/explorer/testnet/tx/b1c0bc85288a5df7a1f92a2219f410a03393464b1374c5e047a8d37fedd939ba), [crash_txlm_feeds (`1d1a4e97…18f73f`)](https://stellar.expert/explorer/testnet/tx/1d1a4e97e8c74687ed36f50783d7a9c598909d916490de8d9fcb153f0618f73f), [defend (`f5e7f1a0…a0d940`)](https://stellar.expert/explorer/testnet/tx/f5e7f1a0572dc1f37ac2358d319a25d7c2b4887aa6c24dacb85919d9f8a0d940)

- **Experiments (`replay/results/experiments.json`):** Bundled `Repay` + `DeleteLiquidationAuction` [liveCancelTx (`ce761516…3baeca`)](https://stellar.expert/explorer/testnet/tx/ce76151626194433e9ceba37cff2e82a24b0bbdbe5c17f93049c1c69393baeca).

## Setup from a Clean Clone

Prerequisites: Rust with `wasm32v1-none`, Stellar CLI `30.x`, and Node `24.x`.

```bash
git clone https://github.com/sscodings/stellar.git
cd stellar

# Install JS dependencies (root for replay/keeper scripts, app/ for dashboard)
npm install
npm --prefix app install

# If using WSL Ubuntu / nvm:
export NODE_OPTIONS="--dns-result-order=ipv4first --no-network-family-autoselection"
```

## Build & Test

```bash
# Rust contracts (run from repo root)
cd contracts
cargo test
stellar contract build
cd ..

# Node unit tests (verdict + retry)
node --test replay/*.test.mjs

# Dashboard production build (also used for Vercel static deployment)
npm --prefix app run build
```

## Running the Demo & Keeper

Requires funded testnet identities (`alice`, `bob`; `issuer` only if `replay/topup.mjs` needs to mint) via `stellar keys` or `ALICE_SECRET` / `BOB_SECRET` / `ISSUER_SECRET`:

```bash
# One-command end-to-end demo (S1-S4 + summary.html)
bash scripts/demo.sh

# Or run individual steps from the repo root:
node replay/refresh.mjs
node replay/reset.mjs
node replay/s1.mjs A && node replay/s1.mjs B
node replay/s2.mjs A && node replay/s2.mjs B
node replay/s3.mjs
node replay/shield.mjs           # or --no-defend to leave rescue to autodefend.mjs
node keeper/autodefend.mjs       # keeper bot watching Factory Shields every 15s
```

## Dashboard (Local Interactive vs Static Vercel)

- **Static / Vercel:** deploy `app/` (`npm run build` -> `dist/`). Any `replay/results/*.json` present at build time are bundled; when `127.0.0.1:8787` is unreachable, Run/attack buttons are hidden while live on-chain RPC reads and saved results remain active.
- **Local interactive mode:**

```bash
# Terminal 1 (local signing & replay server, 127.0.0.1:8787)
node keeper/server.mjs

# Terminal 2 (Vite dev server, http://127.0.0.1:5173)
npm --prefix app run dev -- --host 127.0.0.1 --port 5173
```

## Limitations

- **Mock feeds for mock tokens:** `chaos_feed`, `ref_feed_1`, and `ref_feed_2` are controllable demo stand-ins used for mock pool tokens (`tUSTRY`, `tUSDC`, `tXLM`) in Pools A & B and Shield replays.
- **`ChaosFeed` counts as a source in the live XLM config:** On live testnet `XLM`, `ChaosFeed` is configured alongside Reflector and RedStone (`min_agree = 2`) so live outlier/stale demos can be triggered.
- **Oracle timestamp reporting:** `bulwark_oracle` reports the newest agreeing source timestamp in `lastprice` rather than the oldest agreeing timestamp.
- **Unaudited:** `bulwark_oracle`, `chaos_feed`, `shield_account`, and `shield_factory` have not undergone a formal security audit.
- **Testnet only:** All deployments, scripts, and dashboard configurations target Stellar Testnet.
