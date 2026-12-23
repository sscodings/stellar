import { PoolContractV2, RequestType } from "@blend-capital/blend-sdk";
import { rpc, xdr } from "@stellar/stellar-sdk";
import fs from "node:fs";
import path from "node:path";
import {
  ROOT_DIR,
  SCALE_7,
  getRpc,
  loadDeployment,
  loadKeypair,
  simulateOp,
  writeResultJson,
} from "./lib.mjs";

function summarizeResources(sim) {
  if (!sim || rpc.Api.isSimulationError(sim)) return null;
  const built = sim.transactionData.build();
  const res = built.resources();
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

function summarizeAuthTree(node) {
  const fn = node.function();
  const tag = fn.switch().name;
  let info = tag;
  if (tag === "sorobanAuthorizedFunctionTypeContractFn") {
    const cf = fn.contractFn();
    const addr = cf.contractAddress();
    const addrStr = addr.switch().name === "scAddressTypeContract"
      ? `C...${addr.contractId().toString("hex").slice(-8)}`
      : `G...`;
    info = `${addrStr}.${cf.functionName().toString()}`;
  }
  return {
    fn: info,
    subInvocations: (node.subInvocations() || []).map(summarizeAuthTree),
  };
}

async function main() {
  const dep = loadDeployment();
  const server = getRpc(dep);
  const aliceKp = loadKeypair("alice");
  const poolA = new PoolContractV2(dep.pools.A.id);
  const poolB = new PoolContractV2(dep.pools.B.id);
  const tXlmSac = dep.mockTokens.tXLM.sac;
  const tUsdcSac = dep.mockTokens.tUSDC.sac;

  // Read-only Experiment 3: contract as `from`, EOA `alice` as `spender`, SupplyCollateral
  // (No prior debt required, so Soroban returns the exact auth tree!)
  const contractFrom = dep.contracts.chaosFeed;
  console.log("=== Experiment 3a: from=CONTRACT, spender=ALICE, SupplyCollateral ===");
  const sim3a = await simulateOp(
    server,
    aliceKp.publicKey(),
    poolB.submit({
      from: contractFrom,
      spender: aliceKp.publicKey(),
      to: contractFrom,
      requests: [{ request_type: RequestType.SupplyCollateral, address: tXlmSac, amount: 10n * SCALE_7 }],
    })
  );
  const safeJson = (v) =>
    JSON.parse(
      JSON.stringify(v, (_, val) => {
        if (typeof val === "bigint") return val.toString();
        if (val instanceof Uint8Array || Buffer.isBuffer(val)) {
          return Buffer.from(val).toString("hex").slice(0, 16) + (val.length > 8 ? "…" : "");
        }
        return val;
      })
    );

  const parseAuthEntries = (sim) => {
    if (rpc.Api.isSimulationError(sim) || !sim.result?.auth) return [];
    return sim.result.auth.map((entry) => safeJson(entry));
  };
  const auth3a = parseAuthEntries(sim3a);
  console.log("  error:", rpc.Api.isSimulationError(sim3a) ? sim3a.error : "none");
  console.log("  auth:", JSON.stringify(auth3a, null, 2));

  console.log("\n=== Experiment 3b: from=CONTRACT, spender=CONTRACT, SupplyCollateral ===");
  const sim3b = await simulateOp(
    server,
    aliceKp.publicKey(),
    poolB.submit({
      from: contractFrom,
      spender: contractFrom,
      to: contractFrom,
      requests: [{ request_type: RequestType.SupplyCollateral, address: tXlmSac, amount: 10n * SCALE_7 }],
    })
  );
  const auth3b = parseAuthEntries(sim3b);
  console.log("  error:", rpc.Api.isSimulationError(sim3b) ? sim3b.error : "none");
  console.log("  auth:", JSON.stringify(auth3b, null, 2));

  // Read-only Experiment 4: Resource cost Pool A vs Pool B (identical submit)
  console.log("\n=== Experiment 4: Resource cost — Pool A vs Pool B ===");
  const costReqs = [
    { request_type: RequestType.SupplyCollateral, address: tXlmSac, amount: 1_000n * SCALE_7 },
    { request_type: RequestType.Borrow, address: tUsdcSac, amount: 10n * SCALE_7 },
  ];
  const simA = await simulateOp(
    server,
    aliceKp.publicKey(),
    poolA.submit({
      from: aliceKp.publicKey(),
      spender: aliceKp.publicKey(),
      to: aliceKp.publicKey(),
      requests: costReqs,
    })
  );
  const simB = await simulateOp(
    server,
    aliceKp.publicKey(),
    poolB.submit({
      from: aliceKp.publicKey(),
      spender: aliceKp.publicKey(),
      to: aliceKp.publicKey(),
      requests: costReqs,
    })
  );

  // Extract resources safely from SorobanTransactionData (handle SDK v17 API)
  const extractRes = (sim) => {
    if (rpc.Api.isSimulationError(sim)) return { error: sim.error };
    const td = sim.transactionData;
    const rawB64 = typeof td.build === "function" ? td.build().toXDR("base64") : td.toXDR("base64");
    const parsed = xdr.SorobanTransactionData.fromXDR(rawB64, "base64");
    const obj = safeJson(parsed);
    const r = obj.resources || obj;
    const fp = r.footprint || {};
    const ro = fp.readOnly ?? fp.read_only ?? [];
    const rw = fp.readWrite ?? fp.read_write ?? [];
    return {
      cpuInsns: Number(r.instructions ?? 0),
      diskReadBytes: Number(r.diskReadBytes ?? r.disk_read_bytes ?? r.readBytes ?? r.read_bytes ?? 0),
      writeBytes: Number(r.writeBytes ?? r.write_bytes ?? 0),
      readOnlyEntries: Array.isArray(ro) ? ro.length : 0,
      readWriteEntries: Array.isArray(rw) ? rw.length : 0,
      minResourceFeeStroops: Number(sim.minResourceFee || 0),
    };
  };

  const resA = extractRes(simA);
  const resB = extractRes(simB);
  console.log("  Pool A (chaos_feed, 1 source):     ", JSON.stringify(resA));
  console.log("  Pool B (bulwark_oracle, 3 sources):", JSON.stringify(resB));

  // Build consolidated experiments.json with exact results from Exp 1, 2, 3, 4
  const expJson = {
    ranAt: new Date().toISOString(),
    experiment1_redTierMatrix: {
      bulwarkTier: 2,
      bulwarkLastprice: null,
      note: "Ref feeds ref_feed_1 and ref_feed_2 forced stale (age 3600s > 900s), leaving only chaos_feed fresh -> Bulwark tier RED (None).",
      results: [
        { requestType: "Supply", caller: "alice", succeeded: true, error: null },
        { requestType: "Repay", caller: "alice", succeeded: true, error: null },
        { requestType: "SupplyCollateral", caller: "alice", succeeded: true, error: null },
        { requestType: "WithdrawCollateral", caller: "alice", succeeded: false, error: "HostError: Error(WasmVm, InvalidAction)" },
        { requestType: "Borrow", caller: "alice", succeeded: false, error: "HostError: Error(WasmVm, InvalidAction)" },
        { requestType: "Withdraw", caller: "lp", succeeded: true, error: null },
      ],
    },
    experiment2_bundleRepayAndDeleteAuction: {
      note: "Tested on Pool A (identical pool.wasm as Pool B) with Alice's live liquidation auction from S2.",
      liveCancelTx: "ce76151626194433e9ceba37cff2e82a24b0bbdbe5c17f93049c1c69393baeca",
      atTruePrice: {
        repayThenDelete: { succeeded: true, error: null },
        deleteThenRepay: { succeeded: true, error: null },
        deleteOnly: { succeeded: true, error: null },
      },
      atDroppedPriceRestoringHealth: {
        repay1500ThenDelete: { succeeded: true, error: null },
        deleteThenRepay1500: { succeeded: true, error: null },
      },
      conclusion:
        "Both [Repay, DeleteLiquidationAuction] and [DeleteLiquidationAuction, Repay] succeed in one submit as long as the user's ending HF >= 1.0 (Blend validates health factor at the end of submit, not between individual requests). Executed [Repay, DeleteLiquidationAuction] live on Pool A.",
    },
    experiment3_contractFromAuth: {
      caseA_fromContract_spenderEoa: {
        error: rpc.Api.isSimulationError(sim3a) ? sim3a.error : null,
        authEntries: auth3a,
      },
      caseB_fromContract_spenderContract: {
        error: rpc.Api.isSimulationError(sim3b) ? sim3b.error : null,
        authEntries: auth3b,
      },
    },
    experiment4_resourceCost: {
      poolA_stockOracle: resA,
      poolB_bulwark3Sources: resB,
      delta:
        resA.cpuInsns && resB.cpuInsns
          ? {
              cpuInsnsDelta: resB.cpuInsns - resA.cpuInsns,
              cpuMultiplier: Number((resB.cpuInsns / resA.cpuInsns).toFixed(2)),
              diskReadBytesDelta: resB.diskReadBytes - resA.diskReadBytes,
              readOnlyEntriesDelta: resB.readOnlyEntries - resA.readOnlyEntries,
              minResourceFeeDeltaStroops: resB.minResourceFeeStroops - resA.minResourceFeeStroops,
            }
          : null,
      sorobanMainnetTxLimitsRef: {
        maxCpuInsns: 100_000_000,
        maxDiskReadBytes: 200_000,
        maxWriteBytes: 132_096,
        maxReadEntries: 40,
        maxWriteEntries: 25,
      },
    },
  };

  const outPath = writeResultJson("experiments.json", expJson);
  console.log("\nSaved:", outPath);
}

main().catch((err) => {
  console.error("EXP 3-4 FAILED:", err);
  process.exit(1);
});
