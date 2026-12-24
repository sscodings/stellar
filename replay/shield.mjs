import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  SCALE_7,
  getRpc,
  i128ScVal,
  loadDeployment,
  loadKeypair,
  resetAllMockFeeds,
  setFeedPrice,
  simulateView,
  submitContractCall,
  writeResultJson,
} from "./lib.mjs";
import { evaluateS4Verdict } from "./verdict.mjs";

const COLLATERAL_TXLM = 100_000n;
const BORROW_TUSDC = 5_000n;
const RESERVE_TUSDC = 1_500n;
const TRIGGER_HF_7 = 13_000_000n; // 1.30
const TARGET_HF_7 = 16_000_000n; // 1.60
const MAX_REPAY_7 = 5_000n * SCALE_7;
const TIP_BPS = 50; // 0.50%
const DAILY_CAP_7 = 20_000n * SCALE_7; // 20,000 tUSDC / 24h rolling cap (>= 10 demo runs)
const CRASH_TXLM_PRICE_14 = 8_500_000_000_000n; // $0.085

async function getOrCreateShield(server, dep, aliceKp, recordStep, log) {
  const factoryId = dep.contracts.shieldFactory;
  if (!factoryId) {
    throw new Error(
      "Missing contracts.shieldFactory in deployments/testnet.json. Run scripts/deploy-step4.mjs first."
    );
  }
  const ownerPub = aliceKp.publicKey();
  const poolBId = dep.pools.B.id;
  const oracleId = dep.contracts.bulwarkOracle;
  const tUsdcSac = dep.mockTokens.tUSDC.sac;

  const existing = await simulateView(
    server,
    ownerPub,
    factoryId,
    "shield_of",
    Address.fromString(ownerPub).toScVal(),
    Address.fromString(poolBId).toScVal()
  );

  if (existing) {
    log(`[factory_lookup] reusing existing Shield ${existing} from ShieldFactory`);
    recordStep("factory_lookup", {
      shieldId: existing,
      detail: `Reused factory-registered Shield ${existing} (duplicate per (owner, pool) prevented by factory)`,
    });
    return { shieldId: existing, created: false };
  }

  const createRes = await submitContractCall(
    server,
    dep,
    aliceKp,
    factoryId,
    "create",
    Address.fromString(ownerPub).toScVal(),
    Address.fromString(poolBId).toScVal(),
    Address.fromString(oracleId).toScVal(),
    Address.fromString(tUsdcSac).toScVal(),
    i128ScVal(TRIGGER_HF_7),
    i128ScVal(TARGET_HF_7),
    i128ScVal(MAX_REPAY_7),
    xdr.ScVal.scvU32(TIP_BPS),
    i128ScVal(DAILY_CAP_7)
  );
  const shieldId = createRes.rawReturnValue
    ? scValToNative(createRes.rawReturnValue)
    : await simulateView(
        server,
        ownerPub,
        factoryId,
        "shield_of",
        Address.fromString(ownerPub).toScVal(),
        Address.fromString(poolBId).toScVal()
      );
  recordStep("factory_create_shield", {
    txHash: createRes.txHash,
    explorerUrl: createRes.explorerUrl,
    shieldId,
    detail: `Created ShieldAccount ${shieldId} via ShieldFactory (daily_cap=${(Number(DAILY_CAP_7) / 1e7).toLocaleString()} tUSDC)`,
  });
  return { shieldId, created: true };
}

async function main() {
  const noDefend = process.argv.includes("--no-defend");
  const dep = loadDeployment();
  const server = getRpc(dep);
  const aliceKp = loadKeypair("alice");
  const bobKp = loadKeypair("bob");

  const poolBId = dep.pools.B.id;
  const oracleId = dep.contracts.bulwarkOracle;
  const factoryId = dep.contracts.shieldFactory;
  const tXlmSac = dep.mockTokens.tXLM.sac;
  const tUsdcSac = dep.mockTokens.tUSDC.sac;

  const steps = [];
  const log = (msg) => console.log(msg);
  const recordStep = (label, data = {}) => {
    steps.push({ ts: new Date().toISOString(), label, ...data });
    log(
      `[${label}]${data.txHash ? ` tx=${data.txHash}` : ""}${data.detail ? ` — ${data.detail}` : ""}`
    );
  };

  log("\n=== S4: Honest Crash (Shield Defense via Factory) — Pool B (Bulwark Oracle) ===");

  // 1. Reset all mock feeds to true prices
  const resetTxs = await resetAllMockFeeds(server, dep, aliceKp, log);
  recordStep("reset_feeds", {
    txCount: resetTxs.length,
    detail: "Reset chaos_feed, ref_feed_1, ref_feed_2 to true prices",
  });

  // 2. Look up or create Alice's Shield on Pool B via ShieldFactory
  const { shieldId } = await getOrCreateShield(server, dep, aliceKp, recordStep, log);

  // Ensure Shield is unpaused
  const paused = Boolean(await simulateView(server, aliceKp.publicKey(), shieldId, "is_paused"));
  if (paused) {
    const uRes = await submitContractCall(server, dep, aliceKp, shieldId, "unpause");
    recordStep("unpause", { txHash: uRes.txHash, explorerUrl: uRes.explorerUrl, detail: "Unpaused Shield" });
  }

  // Ensure params match expected S4 config (supports re-runs)
  const cfg = await simulateView(server, aliceKp.publicKey(), shieldId, "get_config");
  if (
    BigInt(cfg.trigger_hf) !== TRIGGER_HF_7 ||
    BigInt(cfg.target_hf) !== TARGET_HF_7 ||
    BigInt(cfg.max_repay) !== MAX_REPAY_7 ||
    Number(cfg.tip_bps) !== TIP_BPS ||
    BigInt(cfg.daily_cap) !== DAILY_CAP_7
  ) {
    const pRes = await submitContractCall(
      server,
      dep,
      aliceKp,
      shieldId,
      "set_params",
      i128ScVal(TRIGGER_HF_7),
      i128ScVal(TARGET_HF_7),
      i128ScVal(MAX_REPAY_7),
      xdr.ScVal.scvU32(TIP_BPS),
      i128ScVal(DAILY_CAP_7)
    );
    recordStep("set_params", {
      txHash: pRes.txHash,
      explorerUrl: pRes.explorerUrl,
      detail: `Reset Shield parameters (trigger=1.30, target=1.60, max_repay=5,000, tip=0.50%, daily_cap=${(Number(DAILY_CAP_7) / 1e7).toLocaleString()})`,
    });
  }

  // 3. Open clean position for S4 (repay/withdraw any prior position on the reused factory Shield)
  const { readPoolUserState } = await import("./lib.mjs");
  const priorState = await readPoolUserState(dep, poolBId, shieldId);
  const priorDebt = priorState.positions.tUSDC?.liabilities || 0;
  const priorColl = priorState.positions.tXLM?.collateral || 0;
  if (priorDebt > 0.001) {
    const repAmt = BigInt(Math.ceil((priorDebt + 2) * 1e7));
    const clRes = await submitContractCall(
      server,
      dep,
      aliceKp,
      shieldId,
      "repay",
      Address.fromString(tUsdcSac).toScVal(),
      i128ScVal(repAmt)
    );
    recordStep("cleanup_prior_debt", {
      txHash: clRes.txHash,
      explorerUrl: clRes.explorerUrl,
      detail: `Owner repaid prior ${priorDebt.toFixed(2)} tUSDC debt (does not consume daily cap)`,
    });
  }
  if (priorColl > 0.001) {
    const wAmt = BigInt(Math.floor(priorColl * 1e7));
    if (wAmt > 0n) {
      const wRes = await submitContractCall(
        server,
        dep,
        aliceKp,
        shieldId,
        "withdraw_collateral",
        Address.fromString(tXlmSac).toScVal(),
        i128ScVal(wAmt)
      );
      recordStep("cleanup_prior_collateral", {
        txHash: wRes.txHash,
        explorerUrl: wRes.explorerUrl,
        detail: `Withdrew prior ${priorColl.toFixed(2)} tXLM collateral`,
      });
    }
  }

  // Supply 100,000 tXLM collateral & borrow 5,000 tUSDC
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
    detail: `Supplied ${COLLATERAL_TXLM.toLocaleString()} tXLM collateral into Pool B via factory Shield`,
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

  // 4. Top up reserve to at least 1,500 tUSDC
  const currentReserve7 = BigInt(
    await simulateView(server, aliceKp.publicKey(), shieldId, "get_reserve")
  );
  const targetReserve7 = RESERVE_TUSDC * SCALE_7;
  if (currentReserve7 < targetReserve7) {
    const topUp = targetReserve7 - currentReserve7;
    const reserveRes = await submitContractCall(
      server,
      dep,
      aliceKp,
      shieldId,
      "deposit_reserve",
      i128ScVal(topUp)
    );
    recordStep("deposit_reserve", {
      txHash: reserveRes.txHash,
      explorerUrl: reserveRes.explorerUrl,
      detail: `Topped up Shield reserve by ${(Number(topUp) / 1e7).toFixed(2)} tUSDC (total=1,500.00 tUSDC)`,
    });
  } else {
    recordStep("deposit_reserve", {
      detail: `Shield reserve already ${(Number(currentReserve7) / 1e7).toFixed(2)} tUSDC (>= 1,500 tUSDC)`,
    });
  }

  const hfInitial = await simulateView(server, aliceKp.publicKey(), shieldId, "health");

  // 5. Honest crash: lower ALL THREE tXLM feeds to $0.085 (HF 1.77 -> 1.275)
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
  let defendTx = null;

  if (noDefend) {
    log("[defend] skipped (--no-defend): leaving rescue to keeper/autodefend.mjs");
  } else {
    const defendRes = await submitContractCall(
      server,
      dep,
      bobKp,
      shieldId,
      "defend",
      Address.fromString(bobKp.publicKey()).toScVal()
    );
    defendTx = defendRes.txHash;
    const defendOutput = defendRes.rawReturnValue
      ? scValToNative(defendRes.rawReturnValue)
      : null;
    repaid = defendOutput?.repaid !== undefined ? Number(defendOutput.repaid) / 1e7 : 0;
    tip = defendOutput?.tip !== undefined ? Number(defendOutput.tip) / 1e7 : 0;

    const hfAfterRaw = await simulateView(server, bobKp.publicKey(), shieldId, "health");
    hfAfter = hfAfterRaw !== null ? Number(hfAfterRaw) / 1e7 : null;

    if (!(repaid > 0) || hfAfter === null || hfAfter < 1.59) {
      throw new Error(`defend validation failed (repaid=${repaid}, hfAfter=${hfAfter})`);
    }

    recordStep("defend", {
      txHash: defendRes.txHash,
      explorerUrl: defendRes.explorerUrl,
      repaid,
      tip,
      detail: `Keeper Bob defended Shield (repaid=${repaid.toFixed(2)} tUSDC, tip=${tip.toFixed(2)} tUSDC, HF ${(Number(hfBeforeDefend) / 1e7).toFixed(4)} -> ${hfAfter.toFixed(4)})`,
    });
  }

  const [spentRaw, remCapRaw, resetsAtRaw, reserveAfterRaw] = await Promise.all([
    simulateView(server, aliceKp.publicKey(), shieldId, "spent_in_window"),
    simulateView(server, aliceKp.publicKey(), shieldId, "remaining_cap"),
    simulateView(server, aliceKp.publicKey(), shieldId, "window_resets_at"),
    simulateView(server, aliceKp.publicKey(), shieldId, "get_reserve"),
  ]);

  const spentInWindow = Number(BigInt(spentRaw)) / 1e7;
  const remainingCap = Number(BigInt(remCapRaw)) / 1e7;
  const dailyCap = Number(DAILY_CAP_7) / 1e7;
  const reserveAfter = Number(BigInt(reserveAfterRaw)) / 1e7;
  const windowResetsAt = Number(resetsAtRaw);

  const verdict = noDefend
    ? "PENDING KEEPER"
    : evaluateS4Verdict({ repaid, hfAfterDefend: hfAfter });

  const result = {
    scenario: "S4",
    name: "Honest Crash (Shield Defense)",
    pool: "B",
    poolId: poolBId,
    oracle: oracleId,
    factoryId,
    shieldId,
    owner: aliceKp.publicKey(),
    keeper: bobKp.publicKey(),
    ranAt: new Date().toISOString(),
    verdict,
    ...(noDefend ? { noDefend: true } : {}),
    repaid,
    tip,
    defendTx,
    hfInitial: hfInitial !== null ? Number(hfInitial) / 1e7 : null,
    hfBeforeDefend: hfBeforeDefend !== null ? Number(hfBeforeDefend) / 1e7 : null,
    hfAfterDefend: hfAfter,
    dailyCap,
    spentInWindow,
    remainingCap,
    windowResetsAt,
    reserveAfter,
    unprotectedComparison: {
      note: "At $0.085 tXLM with no Shield, an identical 100,000 tXLM / 5,000 tUSDC loan sits at HF 1.2750 (exposed to liquidation on any further 21.6% drop).",
      hfWithoutShield: hfBeforeDefend !== null ? Number(hfBeforeDefend) / 1e7 : null,
    },
    steps,
  };

  const outPath = writeResultJson("shield.json", result);
  log(`\nVerdict (S4 Shield): ${verdict}`);
  log(`  repaid=${repaid.toFixed(2)} tUSDC | tip=${tip.toFixed(2)} tUSDC | HF ${result.hfBeforeDefend?.toFixed(4)} -> ${hfAfter?.toFixed(4)}`);
  log(`  daily cap: spent ${spentInWindow.toFixed(2)} / ${dailyCap.toFixed(2)} tUSDC (remaining ${remainingCap.toFixed(2)})`);
  log(`  Saved: ${outPath}`);
}

main().catch((err) => {
  console.error("S4 FAILED:", err);
  process.exit(1);
});
