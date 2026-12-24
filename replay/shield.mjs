import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  Address,
  Contract,
  Networks,
  Operation,
  StrKey,
  hash,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import {
  ROOT_DIR,
  SCALE_7,
  getRpc,
  i128ScVal,
  loadDeployment,
  loadKeypair,
  resetAllMockFeeds,
  setFeedPrice,
  simulateView,
  submitContractCall,
  submitOp,
  writeResultJson,
} from "./lib.mjs";

const SHIELD_WASM_PATH = path.join(
  ROOT_DIR,
  "contracts/target/wasm32v1-none/release/shield_account.wasm"
);

const COLLATERAL_TXLM = 100_000n;
const BORROW_TUSDC = 5_000n;
const RESERVE_TUSDC = 1_500n;
const TRIGGER_HF_7 = 13_000_000n; // 1.30
const TARGET_HF_7 = 16_000_000n; // 1.60
const MAX_REPAY_7 = 5_000n * SCALE_7;
const TIP_BPS = 50; // 0.50%
const CRASH_TXLM_PRICE_14 = 8_500_000_000_000n; // $0.085

function computeContractId(deployerPub, saltBuf, passphrase) {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(passphrase || Networks.TESTNET)),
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

async function main() {
  const noDefend = process.argv.includes("--no-defend");
  const dep = loadDeployment();
  const server = getRpc(dep);
  const aliceKp = loadKeypair("alice");
  const bobKp = loadKeypair("bob");

  const poolBId = dep.pools.B.id;
  const oracleId = dep.contracts.bulwarkOracle;
  const tXlmSac = dep.mockTokens.tXLM.sac;
  const tUsdcSac = dep.mockTokens.tUSDC.sac;

  const steps = [];
  const log = (msg) => console.log(msg);
  const recordStep = (label, data = {}) => {
    steps.push({ ts: new Date().toISOString(), label, ...data });
    log(`[${label}]${data.txHash ? ` tx=${data.txHash}` : ""}${data.detail ? ` — ${data.detail}` : ""}`);
  };

  log("\n=== Shield Account Honest Crash Replay — Pool B (Bulwark Oracle) ===");

  // 1. Reset all mock feeds to true prices
  const resetTxs = await resetAllMockFeeds(server, dep, aliceKp, log);
  recordStep("reset_feeds", {
    txCount: resetTxs.length,
    detail: "Reset chaos_feed, ref_feed_1, ref_feed_2 to true prices",
  });

  // 2. Upload and deploy ShieldAccount for Alice on Pool B
  if (!fs.existsSync(SHIELD_WASM_PATH)) {
    throw new Error(`Missing ShieldAccount WASM at ${SHIELD_WASM_PATH}. Run stellar contract build first.`);
  }
  const wasm = fs.readFileSync(SHIELD_WASM_PATH);
  const uploadRes = await submitOp(
    server,
    dep,
    aliceKp,
    Operation.uploadContractWasm({ wasm }).toXDR("base64")
  );
  const wasmHash = hash(wasm);
  recordStep("upload_shield_wasm", {
    txHash: uploadRes.txHash,
    explorerUrl: uploadRes.explorerUrl,
    detail: `Uploaded shield_account.wasm (${wasm.length} bytes)`,
  });

  const salt = crypto.randomBytes(32);
  const shieldId = computeContractId(
    aliceKp.publicKey(),
    salt,
    dep.networkPassphrase
  );

  const deployOp = Operation.createCustomContract({
    address: Address.fromString(aliceKp.publicKey()),
    wasmHash,
    salt,
    constructorArgs: [
      Address.fromString(aliceKp.publicKey()).toScVal(),
      Address.fromString(poolBId).toScVal(),
      Address.fromString(oracleId).toScVal(),
      Address.fromString(tUsdcSac).toScVal(),
      i128ScVal(TRIGGER_HF_7),
      i128ScVal(TARGET_HF_7),
      i128ScVal(MAX_REPAY_7),
      xdr.ScVal.scvU32(TIP_BPS),
    ],
  }).toXDR("base64");

  const deployRes = await submitOp(server, dep, aliceKp, deployOp);
  recordStep("deploy_shield", {
    txHash: deployRes.txHash,
    explorerUrl: deployRes.explorerUrl,
    shieldId,
    detail: `Deployed ShieldAccount ${shieldId}`,
  });

  // 3. Open position via Shield: supply 100,000 tXLM collateral & borrow 5,000 tUSDC
  const supplyRes = await submitContractCall(
    server,
    dep,
    aliceKp,
    shieldId,
    "supply_collateral",
    Address.fromString(tXlmSac).toScVal(),
    i128ScVal(COLLATERAL_TXLM * SCALE_7)
  );
  recordStep("supply_collateral", {
    txHash: supplyRes.txHash,
    explorerUrl: supplyRes.explorerUrl,
    detail: `Supplied ${COLLATERAL_TXLM.toLocaleString()} tXLM collateral into Pool B via Shield`,
  });

  const borrowRes = await submitContractCall(
    server,
    dep,
    aliceKp,
    shieldId,
    "borrow",
    Address.fromString(tUsdcSac).toScVal(),
    i128ScVal(BORROW_TUSDC * SCALE_7)
  );
  recordStep("borrow", {
    txHash: borrowRes.txHash,
    explorerUrl: borrowRes.explorerUrl,
    detail: `Borrowed ${BORROW_TUSDC.toLocaleString()} tUSDC via Shield`,
  });

  // 4. Fund Shield reserve with 1,500 tUSDC
  const reserveRes = await submitContractCall(
    server,
    dep,
    aliceKp,
    shieldId,
    "deposit_reserve",
    i128ScVal(RESERVE_TUSDC * SCALE_7)
  );
  recordStep("deposit_reserve", {
    txHash: reserveRes.txHash,
    explorerUrl: reserveRes.explorerUrl,
    detail: `Deposited ${RESERVE_TUSDC.toLocaleString()} tUSDC into Shield reserve`,
  });

  const hfInitial = await simulateView(server, aliceKp.publicKey(), shieldId, "health");

  // 5. Lower all three tXLM feeds to $0.085 (honest crash: HF 1.77 -> 1.275)
  const feedTxs = {};
  for (const [name, feedId] of [
    ["chaosFeed", dep.contracts.chaosFeed],
    ["refFeed1", dep.contracts.refFeed1],
    ["refFeed2", dep.contracts.refFeed2],
  ]) {
    feedTxs[name] = await setFeedPrice(
      server,
      dep,
      aliceKp,
      feedId,
      "tXLM",
      tXlmSac,
      CRASH_TXLM_PRICE_14
    );
  }
  recordStep("crash_txlm_feeds", {
    txHash: feedTxs.chaosFeed.stellarTx,
    explorerUrl: `${dep.explorerBase}/tx/${feedTxs.chaosFeed.stellarTx}`,
    feedTxs,
    detail: "Lowered chaos_feed, ref_feed_1, ref_feed_2 tXLM price to $0.085",
  });

  const hfBeforeDefend = await simulateView(server, bobKp.publicKey(), shieldId, "health");

  let repaid = 0;
  let tip = 0;
  let hfAfter = null;

  if (noDefend) {
    log("[defend] skipped (--no-defend): leaving rescue to keeper/autodefend.mjs");
  } else {
    // 6. Keeper (Bob) calls defend(bob)
    const defendRes = await submitContractCall(
      server,
      dep,
      bobKp,
      shieldId,
      "defend",
      Address.fromString(bobKp.publicKey()).toScVal()
    );
    const defendOutput = defendRes.rawReturnValue
      ? scValToNative(defendRes.rawReturnValue)
      : null;
    repaid =
      defendOutput?.repaid !== undefined ? Number(defendOutput.repaid) / 1e7 : 0;
    tip =
      defendOutput?.tip !== undefined ? Number(defendOutput.tip) / 1e7 : 0;

    const hfAfterDefend = await simulateView(server, bobKp.publicKey(), shieldId, "health");
    hfAfter = hfAfterDefend !== null ? Number(hfAfterDefend) / 1e7 : null;

    if (!(repaid > 0) || hfAfter === null || hfAfter < 1.59) {
      throw new Error(
        `defend validation failed (repaid=${repaid}, hfAfter=${hfAfter})`
      );
    }

    recordStep("defend", {
      txHash: defendRes.txHash,
      explorerUrl: defendRes.explorerUrl,
      repaid,
      tip,
      detail: `Keeper Bob defended Shield position (repaid=${repaid.toFixed(2)} tUSDC, tip=${tip.toFixed(2)} tUSDC, HF ${Number(hfBeforeDefend) / 1e7} -> ${hfAfter})`,
    });
  }

  const result = {
    scenario: "Shield",
    name: "Shield Account Honest Crash Defense",
    pool: "B",
    poolId: poolBId,
    oracle: oracleId,
    shieldId,
    owner: aliceKp.publicKey(),
    keeper: bobKp.publicKey(),
    ranAt: new Date().toISOString(),
    ...(noDefend ? { verdict: "PENDING KEEPER", noDefend: true } : {}),
    repaid,
    tip,
    hfInitial: hfInitial !== null ? Number(hfInitial) / 1e7 : null,
    hfBeforeDefend: hfBeforeDefend !== null ? Number(hfBeforeDefend) / 1e7 : null,
    hfAfterDefend: hfAfter,
    steps,
  };

  const outPath = writeResultJson("shield.json", result);
  log(`\nSaved: ${outPath}`);
}

main().catch((err) => {
  console.error("FAILED TO RUN:", err);
  process.exit(1);
});
