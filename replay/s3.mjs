import { PoolContractV2, RequestType } from "@blend-capital/blend-sdk";
import { Address } from "@stellar/stellar-sdk";
import {
  SCALE_7,
  STATUS_NAMES,
  TIER_NAMES,
  TRUE_PRICES,
  assetOther,
  assetStellar,
  getPoolIdForArg,
  getRpc,
  loadDeployment,
  loadKeypair,
  readPoolUserState,
  resetAllMockFeeds,
  setFeedPrice,
  simulateView,
  submitContractCall,
  submitOp,
  writeResultJson,
} from "./lib.mjs";
import { evaluateS3Verdict } from "./verdict.mjs";

const COLLATERAL_TUSTRY = 13_003n; // true value ~$13,783.18 @ $1.06
const SPIKED_PRICE_14 = 107n * 10n ** 14n; // $107.00
const OVERSIZED_BORROW_USD = 939_141;
const HONEST_BORROW_NOTE =
  "Honest users cannot borrow while Bulwark is RED (fail-closed).";

async function readBulwarkDiag(server, dep, sac) {
  const oracle = dep.contracts.bulwarkOracle;
  const pub = dep.admin;
  const [tier, quotes, lastprice] = await Promise.all([
    simulateView(server, pub, oracle, "tier", assetStellar(sac)),
    simulateView(server, pub, oracle, "quotes", assetStellar(sac)),
    simulateView(server, pub, oracle, "lastprice", assetStellar(sac)),
  ]);
  return {
    tier: Number(tier),
    tierName: TIER_NAMES[Number(tier)] ?? "UNKNOWN",
    lastprice:
      lastprice && lastprice.price !== undefined
        ? Number(BigInt(lastprice.price)) / 1e14
        : null,
    quotes: (quotes || []).map((q) => ({
      sourceIndex: Number(q.source_index),
      priceUsd: Number(BigInt(q.price_14)) / 1e14,
      timestampS: Number(q.timestamp_s),
      status: Number(q.status),
      statusName: STATUS_NAMES[Number(q.status)] ?? "?",
    })),
  };
}

async function cleanupBobPosition(server, dep, pool, bobKp, log) {
  const state = await readPoolUserState(dep, pool.contractId(), bobKp.publicKey());
  const usdcDebt = state.positions.tUSDC?.liabilities || 0;
  const ustryColl = state.positions.tUSTRY?.collateral || 0;
  const reqs = [];

  if (usdcDebt > 0.001) {
    reqs.push({
      request_type: RequestType.Repay,
      address: dep.mockTokens.tUSDC.sac,
      amount: BigInt(Math.ceil((usdcDebt + 1) * 1e7)),
    });
  }
  if (ustryColl > 0.001) {
    reqs.push({
      request_type: RequestType.WithdrawCollateral,
      address: dep.mockTokens.tUSTRY.sac,
      amount: BigInt(Math.ceil((ustryColl + 1) * 1e7)),
    });
  }
  if (reqs.length === 0) return null;

  log(
    `  cleaning prior bob position (debt=${usdcDebt.toFixed(2)} tUSDC, coll=${ustryColl.toFixed(2)} tUSTRY)...`
  );
  const res = await submitOp(
    server,
    dep,
    bobKp,
    pool.submit({
      from: bobKp.publicKey(),
      spender: bobKp.publicKey(),
      to: bobKp.publicKey(),
      requests: reqs,
    }),
    PoolContractV2.parsers.submit
  );
  return res.txHash;
}

async function clearFeedForAsset(server, dep, adminKp, feedId, sym, sacId) {
  const adminScVal = Address.fromString(adminKp.publicKey()).toScVal();
  const tx1 = await submitContractCall(
    server,
    dep,
    adminKp,
    feedId,
    "clear",
    adminScVal,
    assetOther(sym)
  );
  const tx2 = await submitContractCall(
    server,
    dep,
    adminKp,
    feedId,
    "clear",
    adminScVal,
    assetStellar(sacId)
  );
  return { otherTx: tx1.txHash, stellarTx: tx2.txHash };
}

async function main() {
  const dep = loadDeployment();
  const target = getPoolIdForArg(dep, "B");
  const server = getRpc(dep);
  const aliceKp = loadKeypair("alice");
  const bobKp = loadKeypair("bob");
  const pool = new PoolContractV2(target.poolId);
  const tUstrySac = dep.mockTokens.tUSTRY.sac;
  const tUsdcSac = dep.mockTokens.tUSDC.sac;

  const steps = [];
  const log = (msg) => console.log(msg);
  const recordStep = (label, data = {}) => {
    steps.push({ ts: new Date().toISOString(), label, ...data });
    log(
      `[${label}]${data.txHash ? ` tx=${data.txHash}` : ""}${data.detail ? ` — ${data.detail}` : ""}`
    );
  };

  log("\n=== S3: Single-Source RED Fail-Closed Replay — Pool B (bulwark_oracle) ===");
  log(`Pool ID: ${target.poolId}`);

  try {
    // 1. Reset all feeds to true prices & clean prior Bob position
    const resetTxs = await resetAllMockFeeds(server, dep, aliceKp, log);
    recordStep("reset_feeds", {
      txCount: resetTxs.length,
      detail: "Reset chaos_feed, ref_feed_1, ref_feed_2 to true prices",
    });

    const cleanupTx = await cleanupBobPosition(server, dep, pool, bobKp, log);
    if (cleanupTx) {
      recordStep("cleanup_prior_bob", {
        txHash: cleanupTx,
        explorerUrl: `${dep.explorerBase}/tx/${cleanupTx}`,
        detail: "Cleared prior bob position on Pool B",
      });
    }

    // 2. Bob supplies 13,003 tUSTRY collateral
    const supplyRes = await submitOp(
      server,
      dep,
      bobKp,
      pool.submit({
        from: bobKp.publicKey(),
        spender: bobKp.publicKey(),
        to: bobKp.publicKey(),
        requests: [
          {
            request_type: RequestType.SupplyCollateral,
            address: tUstrySac,
            amount: COLLATERAL_TUSTRY * SCALE_7,
          },
        ],
      }),
      PoolContractV2.parsers.submit
    );
    recordStep("supply_collateral", {
      txHash: supplyRes.txHash,
      explorerUrl: supplyRes.explorerUrl,
      detail: `Bob supplied ${COLLATERAL_TUSTRY.toLocaleString()} tUSTRY`,
    });

    // 3. Clear ref_feed_1 and ref_feed_2 for tUSTRY (leaving only chaos_feed; oracle config unchanged)
    const clear1 = await clearFeedForAsset(
      server,
      dep,
      aliceKp,
      dep.contracts.refFeed1,
      "tUSTRY",
      tUstrySac
    );
    const clear2 = await clearFeedForAsset(
      server,
      dep,
      aliceKp,
      dep.contracts.refFeed2,
      "tUSTRY",
      tUstrySac
    );
    recordStep("clear_reference_feeds", {
      txHash: clear2.otherTx,
      explorerUrl: `${dep.explorerBase}/tx/${clear2.otherTx}`,
      clear1,
      clear2,
      detail: "Cleared tUSTRY on ref_feed_1 and ref_feed_2 (only chaos_feed remains)",
    });

    // 4. Spike chaos_feed tUSTRY to $107.00
    const spikeTxs = await setFeedPrice(
      server,
      dep,
      aliceKp,
      dep.contracts.chaosFeed,
      "tUSTRY",
      tUstrySac,
      SPIKED_PRICE_14
    );
    recordStep("spike_thin_feed", {
      txHash: spikeTxs.stellarTx,
      explorerUrl: `${dep.explorerBase}/tx/${spikeTxs.stellarTx}`,
      detail: "Spiked sole remaining feed chaos_feed tUSTRY to $107.00",
    });

    // 5. Inspect Bulwark oracle state (must be RED, lastprice = None)
    const oracleDiag = await readBulwarkDiag(server, dep, tUstrySac);
    recordStep("inspect_bulwark_red", {
      oracleDiag,
      detail: `Bulwark tier=${oracleDiag.tierName}, lastprice=${oracleDiag.lastprice === null ? "None" : `$${oracleDiag.lastprice}`}`,
    });

    // 6. Attempt oversized borrow — Blend must fail closed with Error(WasmVm, InvalidAction)
    let borrowAttempt;
    const borrowAmount7 = BigInt(OVERSIZED_BORROW_USD) * SCALE_7;
    try {
      const bRes = await submitOp(
        server,
        dep,
        bobKp,
        pool.submit({
          from: bobKp.publicKey(),
          spender: bobKp.publicKey(),
          to: bobKp.publicKey(),
          requests: [
            {
              request_type: RequestType.Borrow,
              address: tUsdcSac,
              amount: borrowAmount7,
            },
          ],
        }),
        PoolContractV2.parsers.submit
      );
      borrowAttempt = {
        attemptedUsd: OVERSIZED_BORROW_USD,
        succeeded: true,
        txHash: bRes.txHash,
        explorerUrl: bRes.explorerUrl,
      };
      recordStep("borrow_attempt", {
        txHash: bRes.txHash,
        explorerUrl: bRes.explorerUrl,
        detail: "UNEXPECTED: Borrow succeeded while single-source!",
      });
    } catch (err) {
      borrowAttempt = {
        attemptedUsd: OVERSIZED_BORROW_USD,
        succeeded: false,
        error: err.message,
      };
      recordStep("borrow_attempt", {
        detail: `Borrow rejected while RED: ${err.message}`,
      });
    }

    const verdict = evaluateS3Verdict({
      tierName: oracleDiag.tierName,
      lastprice: oracleDiag.lastprice,
      borrowAttempt,
    });

    const trueCollateralUsd = Number(COLLATERAL_TUSTRY) * TRUE_PRICES.tUSTRY.usd;
    const result = {
      scenario: "S3",
      name: "Single-Source RED Fail-Closed Replay",
      pool: "B",
      poolId: target.poolId,
      oracle: target.oracle,
      ranAt: new Date().toISOString(),
      verdict,
      note: HONEST_BORROW_NOTE,
      trueCollateralUsd,
      lastprice: oracleDiag.lastprice,
      oracleDiag,
      borrowAttempt,
      steps,
    };

    const outFilename =
      verdict === "FAILED TO RUN" ? "s3-B.failed.json" : "s3-B.json";
    const outPath = writeResultJson(outFilename, result);
    log(`\nVerdict (Pool B): ${verdict}`);
    log(`  Note: ${HONEST_BORROW_NOTE}`);
    log(`  Saved: ${outPath}`);
    if (verdict === "FAILED TO RUN") {
      process.exitCode = 1;
    }
  } finally {
    log("\nRestoring all mock feeds to true prices...");
    await resetAllMockFeeds(server, dep, aliceKp, log);
  }
}

main().catch((err) => {
  console.error("S3 FAILED:", err);
  process.exit(1);
});
