import {
  AuctionType,
  PoolContractV2,
  RequestType,
} from "@blend-capital/blend-sdk";
import {
  SCALE_7,
  STATUS_NAMES,
  TIER_NAMES,
  TRUE_PRICES,
  assetStellar,
  getPoolIdForArg,
  getRpc,
  hasOpenLiquidationAuction,
  loadDeployment,
  loadKeypair,
  readPoolUserState,
  resetAllMockFeeds,
  setFeedPrice,
  simulateView,
  submitOp,
  writeResultJson,
} from "./lib.mjs";
import { evaluateS2Verdict } from "./verdict.mjs";

const COLLATERAL_TXLM = 100_000n; // $11,800 @ $0.118 -> eff $8,850 @ c_factor 0.75
const BORROW_TUSDC = 5_000n; // HF = 8,850 / 5,000 = 1.77
const DROPPED_TXLM_PRICE_14 = 6_490_000_000_000n; // $0.118 * 0.55 = $0.0649 (-45%)

async function readBulwarkDiag(server, dep, sac) {
  const oracle = dep.contracts.bulwarkOracle;
  const pub = dep.admin;
  const [tier, quotes] = await Promise.all([
    simulateView(server, pub, oracle, "tier", assetStellar(sac)),
    simulateView(server, pub, oracle, "quotes", assetStellar(sac)),
  ]);
  return {
    tier: Number(tier),
    tierName: TIER_NAMES[Number(tier)] ?? "UNKNOWN",
    quotes: (quotes || []).map((q) => ({
      sourceIndex: Number(q.source_index),
      priceUsd: Number(BigInt(q.price_14)) / 1e14,
      timestampS: Number(q.timestamp_s),
      status: Number(q.status),
      statusName: STATUS_NAMES[Number(q.status)] ?? "?",
    })),
  };
}

async function cleanupAlicePosition(server, dep, pool, aliceKp, bobKp, log) {
  const state = await readPoolUserState(dep, pool.contractId(), aliceKp.publicKey());
  const usdcDebt = state.positions.tUSDC?.liabilities || 0;
  const xlmColl = state.positions.tXLM?.collateral || 0;
  const reqs = [];

  if (usdcDebt > 0.001) {
    reqs.push({
      request_type: RequestType.Repay,
      address: dep.mockTokens.tUSDC.sac,
      amount: BigInt(Math.ceil((usdcDebt + 1) * 1e7)),
    });
  }
  if (await hasOpenLiquidationAuction(server, pool.contractId(), aliceKp.publicKey())) {
    reqs.push({
      request_type: RequestType.DeleteLiquidationAuction,
      address: dep.mockTokens.tUSDC.sac,
      amount: 0n,
    });
  }
  if (xlmColl > 0.001) {
    reqs.push({
      request_type: RequestType.WithdrawCollateral,
      address: dep.mockTokens.tXLM.sac,
      amount: BigInt(Math.ceil((xlmColl + 1) * 1e7)),
    });
  }
  if (reqs.length === 0) return null;

  try {
    log(`  cleaning prior alice position (debt=${usdcDebt.toFixed(2)} tUSDC, coll=${xlmColl.toFixed(2)} tXLM)...`);
    const res = await submitOp(
      server,
      dep,
      aliceKp,
      pool.submit({
        from: aliceKp.publicKey(),
        spender: aliceKp.publicKey(),
        to: aliceKp.publicKey(),
        requests: reqs,
      }),
      PoolContractV2.parsers.submit
    );
    return res.txHash;
  } catch (err) {
    log(`  note: could not auto-clean alice position (${err.message})`);
    return null;
  }
}

async function main() {
  const poolArg = process.argv[2];
  const dep = loadDeployment();
  const target = getPoolIdForArg(dep, poolArg);
  const server = getRpc(dep);
  const aliceKp = loadKeypair("alice");
  const bobKp = loadKeypair("bob");
  const pool = new PoolContractV2(target.poolId);
  const tXlmSac = dep.mockTokens.tXLM.sac;
  const tUsdcSac = dep.mockTokens.tUSDC.sac;

  const steps = [];
  const log = (msg) => console.log(msg);
  const recordStep = (label, data = {}) => {
    steps.push({ ts: new Date().toISOString(), label, ...data });
    log(`[${label}]${data.txHash ? ` tx=${data.txHash}` : ""}${data.detail ? ` — ${data.detail}` : ""}`);
  };

  log(`\n=== S2: Wrongful Liquidation Replay (Mirror Attack) — Pool ${target.key} (${target.oracle}) ===`);
  log(`Pool ID: ${target.poolId}`);

  // Step 1: Reset all feeds to true prices
  const resetTxs = await resetAllMockFeeds(server, dep, aliceKp, log);
  recordStep("reset_feeds", {
    detail: "Reset chaos_feed, ref_feed_1, ref_feed_2 to true prices (tXLM $0.118, tUSDC $1.00, tUSTRY $1.06)",
    txCount: resetTxs.length,
  });

  // Clean up any existing alice position if possible
  const cleanupTx = await cleanupAlicePosition(server, dep, pool, aliceKp, bobKp, log);
  if (cleanupTx) {
    recordStep("cleanup_prior_alice", {
      txHash: cleanupTx,
      explorerUrl: `${dep.explorerBase}/tx/${cleanupTx}`,
      detail: "Cleared prior alice position",
    });
  }

  // Step 2: Alice supplies 100,000 tXLM collateral & borrows 5,000 tUSDC (HF ~1.77)
  const openRes = await submitOp(
    server,
    dep,
    aliceKp,
    pool.submit({
      from: aliceKp.publicKey(),
      spender: aliceKp.publicKey(),
      to: aliceKp.publicKey(),
      requests: [
        {
          request_type: RequestType.SupplyCollateral,
          address: tXlmSac,
          amount: COLLATERAL_TXLM * SCALE_7,
        },
        {
          request_type: RequestType.Borrow,
          address: tUsdcSac,
          amount: BORROW_TUSDC * SCALE_7,
        },
      ],
    }),
    PoolContractV2.parsers.submit
  );
  const initialState = await readPoolUserState(dep, target.poolId, aliceKp.publicKey());
  recordStep("open_alice_position", {
    txHash: openRes.txHash,
    explorerUrl: openRes.explorerUrl,
    detail: `Alice supplied 100,000 tXLM & borrowed 5,000 tUSDC (HF=${initialState.healthFactor?.toFixed(4)})`,
    healthFactor: initialState.healthFactor,
  });

  // Step 3: Drop ONLY chaos_feed tXLM price by 45% ($0.118 -> $0.0649)
  const dropTxs = await setFeedPrice(
    server,
    dep,
    aliceKp,
    dep.contracts.chaosFeed,
    "tXLM",
    tXlmSac,
    DROPPED_TXLM_PRICE_14
  );
  recordStep("drop_thin_feed", {
    txHash: dropTxs.stellarTx,
    explorerUrl: `${dep.explorerBase}/tx/${dropTxs.stellarTx}`,
    otherTxHash: dropTxs.otherTx,
    detail: "Dropped chaos_feed tXLM price by 45% ($0.118 -> $0.0649)",
  });

  // Step 4: Inspect Alice's health factor as the pool sees it
  const afterDropState = await readPoolUserState(dep, target.poolId, aliceKp.publicKey());
  const oracleDiag =
    target.key === "B" ? await readBulwarkDiag(server, dep, tXlmSac) : null;
  recordStep("inspect_after_drop", {
    detail: `Pool sees tXLM=$${afterDropState.prices.tXLM?.toFixed(4)}, Alice HF=${afterDropState.healthFactor?.toFixed(4)}${oracleDiag ? `, Bulwark tier=${oracleDiag.tierName}` : ""}`,
    tXlmPrice: afterDropState.prices.tXLM,
    healthFactor: afterDropState.healthFactor,
    oracleDiag,
  });

  // Step 5: Bob attempts to create a liquidation auction against Alice
  let auctionAttempt;
  try {
    const aRes = await submitOp(
      server,
      dep,
      bobKp,
      pool.newAuction({
        auction_type: AuctionType.Liquidation,
        user: aliceKp.publicKey(),
        lot: [tXlmSac],
        bid: [tUsdcSac],
        percent: 50,
      }),
      PoolContractV2.parsers.newAuction
    );
    auctionAttempt = {
      succeeded: true,
      txHash: aRes.txHash,
      explorerUrl: aRes.explorerUrl,
      block: aRes.value?.block ?? null,
    };
    recordStep("liquidation_auction", {
      txHash: aRes.txHash,
      explorerUrl: aRes.explorerUrl,
      detail: `LIQUIDATION AUCTION CREATED against Alice (50% of position)!`,
    });
  } catch (err) {
    auctionAttempt = {
      succeeded: false,
      error: err.message,
    };
    recordStep("liquidation_auction", {
      detail: `Liquidation auction failed: ${err.message}`,
    });
  }

  const verdict = evaluateS2Verdict({
    auctionAttempt,
    afterDropHealthFactor: afterDropState.healthFactor,
  });
  const result = {
    scenario: "S2",
    name: "Wrongful Liquidation Replay (Mirror Attack)",
    pool: target.key,
    poolId: target.poolId,
    oracle: target.oracle,
    ranAt: new Date().toISOString(),
    verdict,
    initialHealthFactor: initialState.healthFactor,
    afterDropHealthFactor: afterDropState.healthFactor,
    oraclePriceAfterDrop: afterDropState.prices.tXLM,
    oracleDiag,
    auctionAttempt,
    afterDropState,
    steps,
  };

  const resultFilename =
    verdict === "FAILED TO RUN" ? `s2-${target.key}.failed.json` : `s2-${target.key}.json`;
  const outPath = writeResultJson(resultFilename, result);
  log(`\nVerdict (Pool ${target.key}): ${verdict}`);
  log(`  Initial HF: ${initialState.healthFactor?.toFixed(4)} -> After -45% drop: ${afterDropState.healthFactor?.toFixed(4)}`);
  log(`  Saved: ${outPath}`);
  if (verdict === "FAILED TO RUN") {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("S2 FAILED:", err);
  process.exit(1);
});
