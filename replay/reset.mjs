import { PoolContractV2, RequestType } from "@blend-capital/blend-sdk";
import {
  getRpc,
  hasOpenLiquidationAuction,
  loadDeployment,
  loadKeypair,
  readPoolUserState,
  resetAllMockFeeds,
  submitOp,
} from "./lib.mjs";

async function cleanUserOnPool(server, dep, poolKey, poolId, kp, label) {
  const pool = new PoolContractV2(poolId);
  const state = await readPoolUserState(dep, poolId, kp.publicKey());
  const reqs = [];

  for (const sym of ["tUSDC", "tUSTRY", "tXLM"]) {
    const debt = state.positions[sym]?.liabilities || 0;
    if (debt > 0.001) {
      reqs.push({
        request_type: RequestType.Repay,
        address: dep.mockTokens[sym].sac,
        amount: BigInt(Math.ceil((debt + 2) * 1e7)),
      });
    }
  }
  if (await hasOpenLiquidationAuction(server, poolId, kp.publicKey())) {
    reqs.push({
      request_type: RequestType.DeleteLiquidationAuction,
      address: dep.mockTokens.tUSDC.sac,
      amount: 0n,
    });
  }
  for (const sym of ["tUSDC", "tUSTRY", "tXLM"]) {
    const coll = state.positions[sym]?.collateral || 0;
    if (coll > 0.001) {
      reqs.push({
        request_type: RequestType.WithdrawCollateral,
        address: dep.mockTokens[sym].sac,
        amount: BigInt(Math.ceil((coll + 2) * 1e7)),
      });
    }
  }

  if (reqs.length === 0) {
    console.log(`  Pool ${poolKey} ${label}: already clean`);
    return;
  }

  try {
    const res = await submitOp(
      server,
      dep,
      kp,
      pool.submit({
        from: kp.publicKey(),
        spender: kp.publicKey(),
        to: kp.publicKey(),
        requests: reqs,
      }),
      PoolContractV2.parsers.submit
    );
    console.log(`  Pool ${poolKey} ${label}: cleaned (tx=${res.txHash})`);
  } catch (err) {
    console.log(`  Pool ${poolKey} ${label}: could not clean (${err.message})`);
  }
}

async function main() {
  const dep = loadDeployment();
  const server = getRpc(dep);
  const aliceKp = loadKeypair("alice");
  const bobKp = loadKeypair("bob");

  console.log("=== Resetting all mock feeds to true prices ===");
  await resetAllMockFeeds(server, dep, aliceKp);

  console.log("\n=== Cleaning demo user positions on Pool A & Pool B ===");
  for (const key of ["A", "B"]) {
    const poolId = dep.pools[key].id;
    await cleanUserOnPool(server, dep, key, poolId, aliceKp, "alice");
    await cleanUserOnPool(server, dep, key, poolId, bobKp, "bob");
  }
  console.log("\nDone.");
}

main().catch((err) => {
  console.error("RESET FAILED:", err);
  process.exit(1);
});
