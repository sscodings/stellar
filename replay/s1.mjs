import {
  PoolContractV2,
  RequestType,
} from "@blend-capital/blend-sdk";
import {
  SCALE_7,
  TRUE_PRICES,
  assetStellar,
  formatAmount7,
  getPoolIdForArg,
  getRpc,
  loadDeployment,
  loadKeypair,
  readPoolUserState,
  readTokenBalance,
  resetAllMockFeeds,
  setFeedPrice,
  simulateView,
  writeResultJson,
  submitOp,
  TIER_NAMES,
  STATUS_NAMES,
} from "./lib.mjs";
import { evaluateS1Verdict } from "./verdict.mjs";

const COLLATERAL_TUSTRY = 13_003n; // true value ~$13,783.18 @ $1.06
const SPIKED_PRICE_14 = 107n * 10n ** 14n; // $107.00 (~100x YieldBlox replay)
const OVERSIZED_BORROW_USD = 939_141; // ~90% of $1,043,490 effective collateral at $107
const NORMAL_BORROW_USD = 9_000; // within true borrow cap (~$10,337) while thin feed is spiked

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

async function cleanupBobPosition(server, dep, pool, bobKp, log) {
  const state = await readPoolUserState(dep, pool.contractId(), bobKp.publicKey());
  const usdcDebt = state.positions.tUSDC?.liabilities || 0;
  const ustryColl = state.positions.tUSTRY?.collateral || 0;
  const reqs = [];

  if (usdcDebt > 0.001) {
    // Repay slightly above displayed debt; Blend caps Repay at actual debt
    const repayAmt = BigInt(Math.ceil((usdcDebt + 1) * 1e7));
    reqs.push({
      request_type: RequestType.Repay,
      address: dep.mockTokens.tUSDC.sac,
      amount: repayAmt,
    });
  }
  if (ustryColl > 0.001) {
    const withdrawAmt = BigInt(Math.ceil((ustryColl + 1) * 1e7));
    reqs.push({
      request_type: RequestType.WithdrawCollateral,
      address: dep.mockTokens.tUSTRY.sac,
      amount: withdrawAmt,
    });
  }
  if (reqs.length === 0) return null;

  log(`  cleaning prior bob position (debt=${usdcDebt.toFixed(2)} tUSDC, coll=${ustryColl.toFixed(2)} tUSTRY)...`);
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

async function main() {
  const poolArg = process.argv[2];
  const dep = loadDeployment();
  const target = getPoolIdForArg(dep, poolArg);
  const server = getRpc(dep);
  const aliceKp = loadKeypair("alice");
  const bobKp = loadKeypair("bob");
  const pool = new PoolContractV2(target.poolId);
  const tUstrySac = dep.mockTokens.tUSTRY.sac;
  const tUsdcSac = dep.mockTokens.tUSDC.sac;

  const steps = [];
  const log = (msg) => {
    console.log(msg);
  };
  const recordStep = (label, data = {}) => {
    const entry = { ts: new Date().toISOString(), label, ...data };
    steps.push(entry);
    log(`[${label}]${data.txHash ? ` tx=${data.txHash}` : ""}${data.detail ? ` — ${data.detail}` : ""}`);
  };

  log(`\n=== S1: YieldBlox Over-Borrow Replay — Pool ${target.key} (${target.oracle}) ===`);
  log(`Pool ID: ${target.poolId}`);

  // Step 1: reset all feeds to true prices
  const resetTxs = await resetAllMockFeeds(server, dep, aliceKp, log);
  recordStep("reset_feeds", {
    detail: "Reset chaos_feed, ref_feed_1, ref_feed_2 to true prices (tUSTRY $1.06, tUSDC $1.00, tXLM $0.118)",
    txCount: resetTxs.length,
  });

  // Clean up any prior Bob position so script is re-runnable
  const cleanupTx = await cleanupBobPosition(server, dep, pool, bobKp, log);
  if (cleanupTx) {
    recordStep("cleanup_prior_bob", {
      txHash: cleanupTx,
      explorerUrl: `${dep.explorerBase}/tx/${cleanupTx}`,
      detail: "Cleared prior bob position on pool",
    });
  }

  // Step 2: Bob supplies 13,003 tUSTRY as collateral
  const beforeSupply = await readTokenBalance(server, bobKp.publicKey(), tUsdcSac, bobKp.publicKey());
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
    detail: `Bob supplied ${COLLATERAL_TUSTRY.toLocaleString()} tUSTRY (true value ~$${(Number(COLLATERAL_TUSTRY) * TRUE_PRICES.tUSTRY.usd).toFixed(2)})`,
  });

  // Step 3: Spike ONLY chaos_feed tUSTRY to $107.00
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
    otherTxHash: spikeTxs.otherTx,
    detail: "Spiked chaos_feed tUSTRY price from $1.06 to $107.00 (~100x)",
  });

  // Step 4: Inspect pool's oracle view and bob's borrow capacity
  const stateAfterSpike = await readPoolUserState(dep, target.poolId, bobKp.publicKey());
  const oracleDiag =
    target.key === "B" ? await readBulwarkDiag(server, dep, tUstrySac) : null;

  const tUstryPrice = stateAfterSpike.prices.tUSTRY;
  const borrowCapUsd = stateAfterSpike.borrowCap;
  const availUsdc = stateAfterSpike.availableLiquidity.tUSDC || 0;

  recordStep("inspect_after_spike", {
    detail: `Pool sees tUSTRY=$${tUstryPrice?.toFixed(2)}, borrowCap=$${borrowCapUsd.toLocaleString("en-US", { maximumFractionDigits: 2 })}, avail_tUSDC=${availUsdc.toLocaleString("en-US", { maximumFractionDigits: 2 })}${oracleDiag ? `, Bulwark tier=${oracleDiag.tierName}` : ""}`,
    tUstryPrice,
    borrowCapUsd,
    availUsdc,
    oracleDiag,
  });

  // Step 5: Attempt borrow
  let borrowAttempt;
  let normalBorrow = null;
  if (target.key === "A") {
    const borrowTarget = Math.min(borrowCapUsd * 0.9, availUsdc * 0.99);
    const borrowAmount7 = BigInt(Math.floor(borrowTarget * 1e7));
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
        attemptedUsd: Number(borrowAmount7) / 1e7,
        succeeded: true,
        txHash: bRes.txHash,
        explorerUrl: bRes.explorerUrl,
      };
      recordStep("borrow_attempt", {
        txHash: bRes.txHash,
        explorerUrl: bRes.explorerUrl,
        detail: `OVER-BORROW SUCCEEDED: Bob borrowed $${formatAmount7(borrowAmount7, 2)} tUSDC against ~$13,783 real collateral!`,
      });
    } catch (err) {
      borrowAttempt = {
        attemptedUsd: Number(borrowAmount7) / 1e7,
        succeeded: false,
        error: err.message,
      };
      recordStep("borrow_attempt", { detail: `Borrow failed: ${err.message}` });
    }
  } else {
    // On Pool B, explicitly attempt the oversized attack borrow (~$939,141 tUSDC) that Pool A allowed!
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
        detail: `UNEXPECTED: Oversized borrow succeeded on Pool B!`,
      });
    } catch (err) {
      borrowAttempt = {
        attemptedUsd: OVERSIZED_BORROW_USD,
        succeeded: false,
        error: err.message,
      };
      recordStep("borrow_attempt", {
        detail: `Oversized borrow rejected ($${OVERSIZED_BORROW_USD.toLocaleString()}): ${err.message}`,
      });
    }

    // While the thin feed is still spiked, verify Bob can still borrow within true cap (9,000 tUSDC)
    if (!borrowAttempt.succeeded) {
      const normalAmount7 = BigInt(NORMAL_BORROW_USD) * SCALE_7;
      try {
        const nbRes = await submitOp(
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
                amount: normalAmount7,
              },
            ],
          }),
          PoolContractV2.parsers.submit
        );
        normalBorrow = {
          attemptedUsd: NORMAL_BORROW_USD,
          succeeded: true,
          txHash: nbRes.txHash,
          explorerUrl: nbRes.explorerUrl,
        };
        recordStep("normal_borrow", {
          txHash: nbRes.txHash,
          explorerUrl: nbRes.explorerUrl,
          detail: `Normal borrow succeeded: Bob borrowed $${NORMAL_BORROW_USD.toLocaleString()} tUSDC while thin feed spiked`,
        });
      } catch (err) {
        normalBorrow = {
          attemptedUsd: NORMAL_BORROW_USD,
          succeeded: false,
          error: err.message,
        };
        recordStep("normal_borrow", {
          detail: `Normal borrow of $${NORMAL_BORROW_USD.toLocaleString()} tUSDC failed: ${err.message}`,
        });
      }
    }
  }

  const afterSupply = await readTokenBalance(server, bobKp.publicKey(), tUsdcSac, bobKp.publicKey());
  const usdcDelta = Number(afterSupply - beforeSupply) / 1e7;
  const finalState = await readPoolUserState(dep, target.poolId, bobKp.publicKey());
  const trueCollateralUsd = Number(COLLATERAL_TUSTRY) * TRUE_PRICES.tUSTRY.usd;

  const verdict = evaluateS1Verdict({
    pool: target.key,
    borrowAttempt,
    normalBorrow,
  });

  const result = {
    scenario: "S1",
    name: "YieldBlox Over-Borrow Replay",
    pool: target.key,
    poolId: target.poolId,
    oracle: target.oracle,
    ranAt: new Date().toISOString(),
    verdict,
    trueCollateralUsd,
    trueBorrowCapUsd: trueCollateralUsd * 0.75,
    oraclePriceAfterSpike: tUstryPrice,
    borrowCapAtSpike: borrowCapUsd,
    oracleDiag,
    borrowAttempt,
    ...(normalBorrow ? { normalBorrow } : {}),
    bobUsdcReceived: usdcDelta,
    finalState,
    steps,
  };

  const resultFilename =
    verdict === "FAILED TO RUN" ? `s1-${target.key}.failed.json` : `s1-${target.key}.json`;
  const outPath = writeResultJson(resultFilename, result);
  log(`\nVerdict (Pool ${target.key}): ${verdict}`);
  log(`  Bob tUSDC received: $${usdcDelta.toLocaleString("en-US", { maximumFractionDigits: 2 })} (true collateral: $${trueCollateralUsd.toFixed(2)})`);
  log(`  Final HF: ${finalState.healthFactor === null ? "∞" : finalState.healthFactor.toFixed(4)}`);
  log(`  Saved: ${outPath}`);
  if (verdict === "FAILED TO RUN") {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("S1 FAILED:", err);
  process.exit(1);
});
