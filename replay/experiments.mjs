import {
  AuctionType,
  PoolContractV2,
  RequestType,
} from "@blend-capital/blend-sdk";
import {
  SCALE_7,
  TRUE_PRICES,
  assetStellar,
  getRpc,
  loadDeployment,
  loadKeypair,
  readPoolUserState,
  resetAllMockFeeds,
  setFeedPrice,
  simulateOp,
  simulateView,
  submitOp,
  writeResultJson,
} from "./lib.mjs";
import { rpc, xdr } from "@stellar/stellar-sdk";

function simErrorMessage(sim) {
  if (rpc.Api.isSimulationError(sim)) {
    return sim.error;
  }
  return null;
}

function summarizeResources(sim) {
  if (!sim || rpc.Api.isSimulationError(sim)) return null;
  const txData = sim.transactionData?.build?.();
  if (!txData) return null;
  const res = txData.resources();
  const fp = res.footprint();
  return {
    cpuInsns: Number(res.instructions()),
    readBytes: Number(res.diskReadBytes?.() ?? res.readBytes?.() ?? 0),
    writeBytes: Number(res.writeBytes?.() ?? 0),
    readEntries: fp.readOnly().length,
    writeEntries: fp.readWrite().length,
    minResourceFeeStroops: Number(sim.minResourceFee || 0),
  };
}

function summarizeAuthTree(node, depth = 0) {
  const fn = node.function();
  const tag = fn.switch().name;
  let info = tag;
  if (tag === "sorobanAuthorizedFunctionTypeContractFn") {
    const cf = fn.contractFn();
    info = `${cf.contractAddress().toString?.() ?? "contract"}.${cf.functionName().toString()}`;
  }
  const subs = (node.subInvocations() || []).map((s) => summarizeAuthTree(s, depth + 1));
  return { fn: info, subInvocations: subs };
}

async function main() {
  const dep = loadDeployment();
  const server = getRpc(dep);
  const aliceKp = loadKeypair("alice");
  const bobKp = loadKeypair("bob");
  const poolA = new PoolContractV2(dep.pools.A.id);
  const poolB = new PoolContractV2(dep.pools.B.id);
  const tUstrySac = dep.mockTokens.tUSTRY.sac;
  const tUsdcSac = dep.mockTokens.tUSDC.sac;
  const tXlmSac = dep.mockTokens.tXLM.sac;

  const out = { ranAt: new Date().toISOString() };

  // Ensure true prices first
  console.log("=== Preparing clean state & feeds ===");
  await resetAllMockFeeds(server, dep, aliceKp);

  // Ensure Alice has a small collateral+debt position on Pool B for Exp 1
  const aliceB = await readPoolUserState(dep, dep.pools.B.id, aliceKp.publicKey());
  if ((aliceB.positions.tXLM?.collateral || 0) < 10_000 || (aliceB.positions.tUSDC?.liabilities || 0) < 100) {
    console.log("  opening small Alice position on Pool B (20,000 tXLM coll, 500 tUSDC debt)...");
    await submitOp(
      server,
      dep,
      aliceKp,
      poolB.submit({
        from: aliceKp.publicKey(),
        spender: aliceKp.publicKey(),
        to: aliceKp.publicKey(),
        requests: [
          { request_type: RequestType.SupplyCollateral, address: tXlmSac, amount: 20_000n * SCALE_7 },
          { request_type: RequestType.Borrow, address: tUsdcSac, amount: 500n * SCALE_7 },
        ],
      }),
      PoolContractV2.parsers.submit
    );
  }

  // ---- EXPERIMENT 1: Pool B behavior when Bulwark tier is RED (lastprice -> None) ----
  console.log("\n=== Experiment 1: Request types when Bulwark is RED (oracle returns None) ===");
  const staleTs = Math.floor(Date.now() / 1000) - 3600;
  for (const sym of ["tUSTRY", "tUSDC", "tXLM"]) {
    const sac = dep.mockTokens[sym].sac;
    await setFeedPrice(server, dep, aliceKp, dep.contracts.refFeed1, sym, sac, TRUE_PRICES[sym].price14, staleTs);
    await setFeedPrice(server, dep, aliceKp, dep.contracts.refFeed2, sym, sac, TRUE_PRICES[sym].price14, staleTs);
  }
  const tierDuringRed = Number(
    await simulateView(server, aliceKp.publicKey(), dep.contracts.bulwarkOracle, "tier", assetStellar(tXlmSac))
  );
  const priceDuringRed = await simulateView(
    server,
    aliceKp.publicKey(),
    dep.contracts.bulwarkOracle,
    "lastprice",
    assetStellar(tXlmSac)
  );
  console.log(`  Bulwark tXLM during Exp 1: tier=${tierDuringRed} (2=RED), lastprice=${priceDuringRed}`);

  const exp1Requests = [
    { name: "Supply", request_type: RequestType.Supply, address: tUsdcSac, amount: 10n * SCALE_7 },
    { name: "Repay", request_type: RequestType.Repay, address: tUsdcSac, amount: 10n * SCALE_7 },
    { name: "SupplyCollateral", request_type: RequestType.SupplyCollateral, address: tXlmSac, amount: 100n * SCALE_7 },
    { name: "WithdrawCollateral", request_type: RequestType.WithdrawCollateral, address: tXlmSac, amount: 100n * SCALE_7 },
    { name: "Borrow", request_type: RequestType.Borrow, address: tUsdcSac, amount: 10n * SCALE_7 },
    { name: "Withdraw", request_type: RequestType.Withdraw, address: tUsdcSac, amount: 10n * SCALE_7 },
  ];

  // Note: for Withdraw test, use `lp` who has Supply balance on Pool B!
  const exp1Results = [];
  for (const r of exp1Requests) {
    const caller = r.name === "Withdraw" ? dep.identities.lp : aliceKp.publicKey();
    const op = poolB.submit({
      from: caller,
      spender: caller,
      to: caller,
      requests: [{ request_type: r.request_type, address: r.address, amount: r.amount }],
    });
    const sim = await simulateOp(server, caller, op);
    const err = simErrorMessage(sim);
    exp1Results.push({
      requestType: r.name,
      caller: r.name === "Withdraw" ? "lp" : "alice",
      succeeded: !err,
      error: err,
    });
    console.log(`  ${r.name.padEnd(20)} -> ${!err ? "SUCCEEDED" : `FAILED: ${err}`}`);
  }
  out.experiment1_redTierMatrix = {
    bulwarkTier: tierDuringRed,
    bulwarkLastprice: priceDuringRed ?? null,
    results: exp1Results,
  };

  // Restore reference feeds to fresh immediately!
  await resetAllMockFeeds(server, dep, aliceKp);

  // ---- EXPERIMENT 2: Bundle Repay + DeleteLiquidationAuction in one submit ----
  console.log("\n=== Experiment 2: Bundling Repay + DeleteLiquidationAuction (order check) ===");
  // Test against Pool B using a fresh auction created by temporarily dropping all 3 feeds?
  // Better: test against an existing/fresh auction on Pool A (identical pool.wasm!) without disrupting Pool B's reference feeds.
  // First ensure Alice has an active liquidation auction on Pool A:
  let hasAuctionA = false;
  try {
    const aData = await simulateView(
      server,
      aliceKp.publicKey(),
      dep.pools.A.id,
      "get_auction",
      xdr.ScVal.scvU32(0),
      xdr.ScVal.scvAddress(xdr.ScAddress.scAddressTypeAccount(xdr.PublicKey.publicKeyTypeEd25519(aliceKp.rawPublicKey())))
    );
    hasAuctionA = Boolean(aData);
  } catch {
    hasAuctionA = false;
  }

  let exp2SetupTx = null;
  if (!hasAuctionA) {
    console.log("  creating temporary liquidation auction on Pool A (identical pool.wasm) for Exp 2...");
    const aliceA = await readPoolUserState(dep, dep.pools.A.id, aliceKp.publicKey());
    if ((aliceA.positions.tXLM?.collateral || 0) < 50_000) {
      await submitOp(
        server,
        dep,
        aliceKp,
        poolA.submit({
          from: aliceKp.publicKey(),
          spender: aliceKp.publicKey(),
          to: aliceKp.publicKey(),
          requests: [
            { request_type: RequestType.SupplyCollateral, address: tXlmSac, amount: 100_000n * SCALE_7 },
            { request_type: RequestType.Borrow, address: tUsdcSac, amount: 5_000n * SCALE_7 },
          ],
        }),
        PoolContractV2.parsers.submit
      );
    }
    await setFeedPrice(server, dep, aliceKp, dep.contracts.chaosFeed, "tXLM", tXlmSac, 6_490_000_000_000n);
    const aucRes = await submitOp(
      server,
      dep,
      bobKp,
      poolA.newAuction({
        auction_type: AuctionType.Liquidation,
        user: aliceKp.publicKey(),
        lot: [tXlmSac],
        bid: [tUsdcSac],
        percent: 50,
      }),
      PoolContractV2.parsers.newAuction
    );
    exp2SetupTx = aucRes.txHash;
  }

  // Now restore chaos_feed tXLM to $0.118 so Alice is healthy once debt is repaid (HF > 1)!
  await setFeedPrice(server, dep, aliceKp, dep.contracts.chaosFeed, "tXLM", tXlmSac, TRUE_PRICES.tXLM.price14);

  const repayReq = { request_type: RequestType.Repay, address: tUsdcSac, amount: 2_000n * SCALE_7 };
  const delAuctionReq = { request_type: RequestType.DeleteLiquidationAuction, address: tUsdcSac, amount: 0n };

  const simOrder1 = await simulateOp(
    server,
    aliceKp.publicKey(),
    poolA.submit({
      from: aliceKp.publicKey(),
      spender: aliceKp.publicKey(),
      to: aliceKp.publicKey(),
      requests: [repayReq, delAuctionReq],
    })
  );
  const simOrder2 = await simulateOp(
    server,
    aliceKp.publicKey(),
    poolA.submit({
      from: aliceKp.publicKey(),
      spender: aliceKp.publicKey(),
      to: aliceKp.publicKey(),
      requests: [delAuctionReq, repayReq],
    })
  );
  const simDeleteOnly = await simulateOp(
    server,
    aliceKp.publicKey(),
    poolA.submit({
      from: aliceKp.publicKey(),
      spender: aliceKp.publicKey(),
      to: aliceKp.publicKey(),
      requests: [delAuctionReq],
    })
  );
  const order1Err = simErrorMessage(simOrder1);
  const order2Err = simErrorMessage(simOrder2);
  const delOnlyErr = simErrorMessage(simDeleteOnly);

  console.log(`  [Repay, DeleteLiquidationAuction] -> ${!order1Err ? "SUCCEEDED" : `FAILED: ${order1Err}`}`);
  console.log(`  [DeleteLiquidationAuction, Repay] -> ${!order2Err ? "SUCCEEDED" : `FAILED: ${order2Err}`}`);
  console.log(`  [DeleteLiquidationAuction only]   -> ${!delOnlyErr ? "SUCCEEDED" : `FAILED: ${delOnlyErr}`}`);

  // Also test with tXLM still dropped (Alice stays unhealthy after partial repay of 500 tUSDC)
  await setFeedPrice(server, dep, aliceKp, dep.contracts.chaosFeed, "tXLM", tXlmSac, 6_490_000_000_000n);
  const simOrder1Unhealthy = await simulateOp(
    server,
    aliceKp.publicKey(),
    poolA.submit({
      from: aliceKp.publicKey(),
      spender: aliceKp.publicKey(),
      to: aliceKp.publicKey(),
      requests: [
        { request_type: RequestType.Repay, address: tUsdcSac, amount: 1_500n * SCALE_7 },
        delAuctionReq,
      ],
    })
  );
  const simOrder2Unhealthy = await simulateOp(
    server,
    aliceKp.publicKey(),
    poolA.submit({
      from: aliceKp.publicKey(),
      spender: aliceKp.publicKey(),
      to: aliceKp.publicKey(),
      requests: [
        delAuctionReq,
        { request_type: RequestType.Repay, address: tUsdcSac, amount: 1_500n * SCALE_7 },
      ],
    })
  );
  const o1uErr = simErrorMessage(simOrder1Unhealthy);
  const o2uErr = simErrorMessage(simOrder2Unhealthy);
  console.log(`  [Repay 1500, Delete] (dropped)    -> ${!o1uErr ? "SUCCEEDED" : `FAILED: ${o1uErr}`}`);
  console.log(`  [Delete, Repay 1500] (dropped)    -> ${!o2uErr ? "SUCCEEDED" : `FAILED: ${o2uErr}`}`);

  // Execute the winning order live on Pool A to prove on-chain and clean up the auction!
  let exp2LiveTx = null;
  await setFeedPrice(server, dep, aliceKp, dep.contracts.chaosFeed, "tXLM", tXlmSac, TRUE_PRICES.tXLM.price14);
  if (!order1Err) {
    try {
      const liveRes = await submitOp(
        server,
        dep,
        aliceKp,
        poolA.submit({
          from: aliceKp.publicKey(),
          spender: aliceKp.publicKey(),
          to: aliceKp.publicKey(),
          requests: [repayReq, delAuctionReq],
        }),
        PoolContractV2.parsers.submit
      );
      exp2LiveTx = liveRes.txHash;
      console.log(`  Executed [Repay, DeleteLiquidationAuction] live: tx=${exp2LiveTx}`);
    } catch (e) {
      console.log(`  Live execution note: ${e.message}`);
    }
  }

  out.experiment2_bundleRepayAndDeleteAuction = {
    note: "Tested on Pool A (identical pool.wasm as Pool B) with an active liquidation auction",
    setupAuctionTx: exp2SetupTx,
    liveCancelTx: exp2LiveTx,
    atTruePrice: {
      repayThenDelete: { succeeded: !order1Err, error: order1Err },
      deleteThenRepay: { succeeded: !order2Err, error: order2Err },
      deleteOnly: { succeeded: !delOnlyErr, error: delOnlyErr },
    },
    atDroppedPriceRestoringHealth: {
      repay1500ThenDelete: { succeeded: !o1uErr, error: o1uErr },
      deleteThenRepay1500: { succeeded: !o2uErr, error: o2uErr },
    },
  };

  // ---- EXPERIMENT 3: Auth entries when `from` is a contract account ----
  console.log("\n=== Experiment 3: Auth entries when `from` is a contract account ===");
  const contractFrom = dep.contracts.chaosFeed; // arbitrary existing contract ID to inspect auth tree
  const simContractFrom = await simulateOp(
    server,
    aliceKp.publicKey(),
    poolB.submit({
      from: contractFrom,
      spender: aliceKp.publicKey(),
      to: aliceKp.publicKey(),
      requests: [{ request_type: RequestType.Repay, address: tUsdcSac, amount: 1n * SCALE_7 }],
    })
  );
  const authEntries =
    !rpc.Api.isSimulationError(simContractFrom) && simContractFrom.result?.auth
      ? simContractFrom.result.auth.map((entry) => ({
          credentialsType: entry.credentials().switch().name,
          address:
            entry.credentials().switch().name === "sorobanCredentialsAddress"
              ? entry.credentials().address().address().switch().name === "scAddressTypeContract"
                ? "CONTRACT(from)"
                : "ACCOUNT(spender)"
              : "SOURCE_ACCOUNT",
          rootInvocation: summarizeAuthTree(entry.rootInvocation()),
        }))
      : [];
  console.log(`  sim error: ${simErrorMessage(simContractFrom) || "none"}`);
  console.log(`  auth entries:`, JSON.stringify(authEntries, null, 2));
  out.experiment3_contractFromAuth = {
    error: simErrorMessage(simContractFrom),
    authEntries,
  };

  // ---- EXPERIMENT 4: Resource cost Pool A (1-source) vs Pool B (3-source Bulwark) ----
  console.log("\n=== Experiment 4: Resource cost — Pool A vs Pool B ===");
  const costReq = [
    { request_type: RequestType.SupplyCollateral, address: tXlmSac, amount: 1_000n * SCALE_7 },
    { request_type: RequestType.Borrow, address: tUsdcSac, amount: 10n * SCALE_7 },
  ];
  const simCostA = await simulateOp(
    server,
    aliceKp.publicKey(),
    poolA.submit({
      from: aliceKp.publicKey(),
      spender: aliceKp.publicKey(),
      to: aliceKp.publicKey(),
      requests: costReq,
    })
  );
  const simCostB = await simulateOp(
    server,
    aliceKp.publicKey(),
    poolB.submit({
      from: aliceKp.publicKey(),
      spender: aliceKp.publicKey(),
      to: aliceKp.publicKey(),
      requests: costReq,
    })
  );
  const resA = summarizeResources(simCostA);
  const resB = summarizeResources(simCostB);
  console.log("  Pool A (chaos_feed, 1 source):", JSON.stringify(resA));
  console.log("  Pool B (bulwark_oracle, 3 sources):", JSON.stringify(resB));
  out.experiment4_resourceCost = {
    poolA_stockOracle: resA,
    poolB_bulwark3Sources: resB,
    poolA_error: simErrorMessage(simCostA),
    poolB_error: simErrorMessage(simCostB),
    sorobanMainnetTxLimitsRef: {
      maxCpuInsns: 100_000_000,
      maxReadBytes: 200_000,
      maxWriteBytes: 132_096,
      maxReadEntries: 40,
      maxWriteEntries: 25,
    },
  };

  const outPath = writeResultJson("experiments.json", out);
  console.log(`\n✅ Saved all 4 experiment results to ${outPath}`);
}

main().catch((err) => {
  console.error("EXPERIMENTS FAILED:", err);
  process.exit(1);
});
