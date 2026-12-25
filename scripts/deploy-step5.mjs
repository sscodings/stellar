import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  Address,
  Contract,
  Operation,
  StrKey,
  hash,
  xdr,
} from "@stellar/stellar-sdk";
import {
  ROOT_DIR,
  getRpc,
  loadDeployment,
  loadKeypair,
  saveDeployment,
  simulateView,
  submitOp,
} from "../replay/lib.mjs";
import {
  assetOther,
  assetStellar,
  i128ScVal,
  readLiveBtcConsensus,
  submitContractCall,
} from "../keeper/lib.mjs";

const ORACLE_WASM_PATH = path.join(
  ROOT_DIR,
  "contracts/target/wasm32v1-none/release/bulwark_oracle.wasm"
);

const CHAINLINK_PROXY = "CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4";
const CHAINLINK_BTC_DATA_ID =
  "01a0b4d920000332000000000000000000000000000000000000000000000000";

// Cadence-backed per-source freshness overrides (measured on testnet 2026-12-25):
// - Reflector updates ~every 300 s -> uses asset default max_age_s = 900 s
// - RedStone BTC deviation-triggered -> observed gaps up to 4,940 s -> 7,200 s (2 h)
// - Chainlink BTC/USD 0.5% / 24h heartbeat -> 24-interval max gap 8,235 s -> 10,800 s (3 h)
const DEFAULT_MAX_AGE_S = 900n;
const REDSTONE_MAX_AGE_S = 7_200n;
const CHAINLINK_MAX_AGE_S = 10_800n;

function uploadWasmCli(wasmPath, identity = "alice") {
  const out = execFileSync(
    "stellar",
    ["contract", "upload", "--wasm", wasmPath, "--source-account", identity, "--network", "testnet"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }
  ).trim();
  const lines = out.split(/\s+/).filter(Boolean);
  return lines[lines.length - 1];
}

function computeContractId(deployerPub, saltBuf, passphrase) {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(passphrase)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: Address.fromString(deployerPub).toScAddress(),
          salt: saltBuf,
        })
      ),
    })
  );
  return StrKey.encodeContract(hash(preimage.toXDR()));
}

function u64ScVal(n) {
  return xdr.ScVal.scvU64(xdr.Uint64.fromString(BigInt(n).toString()));
}

function optBytes32ScVal(hex) {
  if (!hex) return xdr.ScVal.scvVoid();
  return xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));
}

function optU64ScVal(n) {
  if (n === null || n === undefined) return xdr.ScVal.scvVoid();
  return u64ScVal(n);
}

/** Build Soroban ScVal map for `SourceCfg` (alphabetical field order!). */
function sourceCfgScVal({ kind, contract, key, dataIdHex = null, maxAgeS = null }) {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("contract"),
      val: Address.fromString(contract).toScVal(),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("data_id"),
      val: optBytes32ScVal(dataIdHex),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("key"),
      val: xdr.ScVal.scvSymbol(key),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("kind"),
      val: xdr.ScVal.scvU32(kind),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("max_age_s"),
      val: optU64ScVal(maxAgeS),
    }),
  ]);
}

/** Build Soroban ScVal map for `AssetConfig` (alphabetical field order!). */
function assetCfgScVal({
  sources,
  maxAgeS = DEFAULT_MAX_AGE_S,
  bandOkBps = 100,
  bandWarnBps = 300,
  minAgree = 2,
}) {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("band_ok_bps"),
      val: xdr.ScVal.scvU32(bandOkBps),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("band_warn_bps"),
      val: xdr.ScVal.scvU32(bandWarnBps),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("max_age_s"),
      val: u64ScVal(maxAgeS),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("min_agree"),
      val: xdr.ScVal.scvU32(minAgree),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("sources"),
      val: xdr.ScVal.scvVec(sources.map(sourceCfgScVal)),
    }),
  ]);
}

async function main() {
  const dep = loadDeployment();
  const server = getRpc(dep);
  const aliceKp = loadKeypair("alice");
  const alicePub = aliceKp.publicKey();
  const adminScVal = Address.fromString(alicePub).toScVal();
  const forceRedeploy = process.env.FORCE_REDEPLOY === "1";

  if (!fs.existsSync(ORACLE_WASM_PATH)) {
    throw new Error(
      `Missing ${ORACLE_WASM_PATH}. Build first: cd contracts && cargo build --release --target wasm32v1-none -p bulwark_oracle`
    );
  }

  const reflector = dep.contracts.reflector;
  const redstoneMulti = dep.contracts.redstoneMulti;
  const chaosFeed = dep.contracts.chaosFeed;
  const xlmSac = dep.assets.XLM.sac;

  let oracleV2 = dep.contracts.bulwarkOracleV2 || null;

  if (!oracleV2 || forceRedeploy) {
    console.log("=== 1. Upload bulwark_oracle.wasm (v2) ===");
    const wasmHash = uploadWasmCli(ORACLE_WASM_PATH);
    console.log("  oracleV2WasmHash:", wasmHash);

    console.log("=== 2. Deploy Bulwark Oracle v2 (leaves v1 & Pools A/B untouched) ===");
    const salt = crypto.randomBytes(32);
    oracleV2 = computeContractId(alicePub, salt, dep.networkPassphrase);
    const deployOp = Operation.createCustomContract({
      address: Address.fromString(alicePub),
      wasmHash: Buffer.from(wasmHash, "hex"),
      salt,
      constructorArgs: [adminScVal],
    }).toXDR("base64");

    const deployRes = await submitOp(server, dep, aliceKp, deployOp);
    console.log(`  deployed oracleV2: ${oracleV2}`);
    console.log(`  tx: ${deployRes.txHash}`);

    dep.contracts.bulwarkOracleV2 = oracleV2;
    dep.contracts.bulwarkOracleV2WasmHash = wasmHash;
    dep.contracts.chainlinkProxy = CHAINLINK_PROXY;
    dep.contracts.chainlinkBtcDataId = CHAINLINK_BTC_DATA_ID;
    saveDeployment(dep);
  } else {
    console.log(`=== Reusing existing oracleV2: ${oracleV2} ===`);
    dep.contracts.chainlinkProxy = CHAINLINK_PROXY;
    dep.contracts.chainlinkBtcDataId = CHAINLINK_BTC_DATA_ID;
  }

  // Real-only 3-source BTC sources (Reflector + RedStone + Chainlink; NO chaos_feed)
  const btcSources = [
    { kind: 0, contract: reflector, key: "BTC" },
    { kind: 1, contract: redstoneMulti, key: "BTC", maxAgeS: REDSTONE_MAX_AGE_S },
    {
      kind: 2,
      contract: CHAINLINK_PROXY,
      key: "BTC",
      dataIdHex: CHAINLINK_BTC_DATA_ID,
      maxAgeS: CHAINLINK_MAX_AGE_S,
    },
  ];

  // Live attack demo BTCDEMO = same 3 real sources + controllable chaos_feed (DEMO attacker)
  const btcDemoSources = [
    ...btcSources,
    { kind: 0, contract: chaosFeed, key: "BTCDEMO" },
  ];

  // Live XLM on oracle v2 = 2 real sources only (Reflector + RedStone; chaos_feed removed)
  const xlmRealSources = [
    { kind: 0, contract: reflector, key: "XLM" },
    { kind: 1, contract: redstoneMulti, key: "XLM", maxAgeS: REDSTONE_MAX_AGE_S },
  ];

  // REDTEST = Reflector XLM + unset chaos_feed REDTEST (demonstrates RED / fail-closed)
  const redTestSources = [
    { kind: 0, contract: reflector, key: "XLM" },
    { kind: 0, contract: chaosFeed, key: "REDTEST" },
  ];

  console.log("\n=== 3. Seed ChaosFeed BTCDEMO to live BTC consensus ===");
  const btcLive = await readLiveBtcConsensus(server, dep);
  console.log(`  Live BTC consensus: $${(Number(btcLive.price14) / 1e14).toFixed(2)} (${btcLive.sourcesUsed.join(", ")})`);
  const seedTx = await submitContractCall(
    server,
    dep,
    aliceKp,
    chaosFeed,
    "set_price",
    adminScVal,
    assetOther("BTCDEMO"),
    i128ScVal(btcLive.price14)
  );
  console.log(`  ChaosFeed BTCDEMO seeded tx: ${seedTx}`);

  console.log("\n=== 4. Configure assets on Bulwark Oracle v2 ===");
  const configs = [
    { name: "Other(BTC)", asset: assetOther("BTC"), cfg: assetCfgScVal({ sources: btcSources }) },
    { name: "Other(BTCDEMO)", asset: assetOther("BTCDEMO"), cfg: assetCfgScVal({ sources: btcDemoSources }) },
    { name: "Other(XLM)", asset: assetOther("XLM"), cfg: assetCfgScVal({ sources: xlmRealSources }) },
    { name: "Stellar(XLM_SAC)", asset: assetStellar(xlmSac), cfg: assetCfgScVal({ sources: xlmRealSources }) },
    { name: "Other(REDTEST)", asset: assetOther("REDTEST"), cfg: assetCfgScVal({ sources: redTestSources }) },
  ];

  for (const item of configs) {
    const txHash = await submitContractCall(
      server,
      dep,
      aliceKp,
      oracleV2,
      "set_asset",
      adminScVal,
      item.asset,
      item.cfg
    );
    console.log(`  set_asset(${item.name}) tx: ${txHash}`);
  }

  // Persist public metadata for oracleV2 assets
  dep.oracleV2Assets = {
    BTC: {
      symbol: "BTC",
      assetType: "Other",
      decimals: 14,
      maxAgeS: Number(DEFAULT_MAX_AGE_S),
      bandOkBps: 100,
      bandWarnBps: 300,
      minAgree: 2,
      isDemo: false,
      sources: [
        { index: 0, name: "Reflector", kind: 0, contract: reflector, key: "BTC", maxAgeS: Number(DEFAULT_MAX_AGE_S), label: "CEX/DEX SEP-40" },
        { index: 1, name: "RedStone", kind: 1, contract: redstoneMulti, key: "BTC", maxAgeS: Number(REDSTONE_MAX_AGE_S), label: "Multi-feed (8dp, ms)" },
        { index: 2, name: "Chainlink", kind: 2, contract: CHAINLINK_PROXY, key: "BTC", dataId: CHAINLINK_BTC_DATA_ID, maxAgeS: Number(CHAINLINK_MAX_AGE_S), label: "Data Feeds proxy (18dp, s)" },
      ],
    },
    BTCDEMO: {
      symbol: "BTCDEMO",
      assetType: "Other",
      decimals: 14,
      maxAgeS: Number(DEFAULT_MAX_AGE_S),
      bandOkBps: 100,
      bandWarnBps: 300,
      minAgree: 2,
      isDemo: true,
      sources: [
        { index: 0, name: "Reflector", kind: 0, contract: reflector, key: "BTC", maxAgeS: Number(DEFAULT_MAX_AGE_S), label: "CEX/DEX SEP-40" },
        { index: 1, name: "RedStone", kind: 1, contract: redstoneMulti, key: "BTC", maxAgeS: Number(REDSTONE_MAX_AGE_S), label: "Multi-feed (8dp, ms)" },
        { index: 2, name: "Chainlink", kind: 2, contract: CHAINLINK_PROXY, key: "BTC", dataId: CHAINLINK_BTC_DATA_ID, maxAgeS: Number(CHAINLINK_MAX_AGE_S), label: "Data Feeds proxy (18dp, s)" },
        { index: 3, name: "ChaosFeed", kind: 0, contract: chaosFeed, key: "BTCDEMO", maxAgeS: Number(DEFAULT_MAX_AGE_S), label: "DEMO attacker", isDemoAttacker: true },
      ],
    },
    XLM: {
      symbol: "XLM",
      assetType: "Stellar",
      sac: xlmSac,
      decimals: 14,
      maxAgeS: Number(DEFAULT_MAX_AGE_S),
      bandOkBps: 100,
      bandWarnBps: 300,
      minAgree: 2,
      isDemo: false,
      sources: [
        { index: 0, name: "Reflector", kind: 0, contract: reflector, key: "XLM", maxAgeS: Number(DEFAULT_MAX_AGE_S), label: "CEX/DEX SEP-40" },
        { index: 1, name: "RedStone", kind: 1, contract: redstoneMulti, key: "XLM", maxAgeS: Number(REDSTONE_MAX_AGE_S), label: "Multi-feed (8dp, ms)" },
      ],
    },
    REDTEST: {
      symbol: "REDTEST",
      assetType: "Other",
      decimals: 14,
      maxAgeS: Number(DEFAULT_MAX_AGE_S),
      bandOkBps: 100,
      bandWarnBps: 300,
      minAgree: 2,
      isDemo: true,
      sources: [
        { index: 0, name: "Reflector", kind: 0, contract: reflector, key: "XLM", maxAgeS: Number(DEFAULT_MAX_AGE_S), label: "CEX/DEX SEP-40" },
        { index: 1, name: "ChaosFeed", kind: 0, contract: chaosFeed, key: "REDTEST", maxAgeS: Number(DEFAULT_MAX_AGE_S), label: "Unset stand-in (RED demo)", isDemoAttacker: true },
      ],
    },
  };
  saveDeployment(dep);

  console.log("\n=== 5. Verify live reads on oracleV2 ===");
  for (const sym of ["BTC", "BTCDEMO", "XLM", "REDTEST"]) {
    const a = sym === "XLM" ? assetStellar(xlmSac) : assetOther(sym);
    const tier = await simulateView(server, alicePub, oracleV2, "tier", a);
    const lp = await simulateView(server, alicePub, oracleV2, "lastprice", a);
    console.log(`  ${sym}: tier=${tier}, lastprice=${lp ? JSON.stringify(lp, (_, v) => typeof v === "bigint" ? v.toString() : v) : "None"}`);
  }

  console.log("\nStep 5 deployment complete. Updated deployments/testnet.json");
}

main().catch((err) => {
  console.error("DEPLOY STEP 5 FAILED:", err);
  process.exit(1);
});
