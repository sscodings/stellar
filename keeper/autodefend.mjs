import fs from "node:fs";
import path from "node:path";
import { Address, scValToNative } from "@stellar/stellar-sdk";
import {
  RESULTS_DIR,
  getRpc,
  loadDeployment,
  loadKeypair,
  readPoolUserState,
  simulateView,
  submitContractCall,
} from "../replay/lib.mjs";

const POLL_INTERVAL_MS = 15_000;

async function loadTargetShields(server, dep, bobPub) {
  const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  if (args.length > 0) return args;

  // Prefer discovering registered Shields directly from ShieldFactory.
  if (dep.contracts?.shieldFactory) {
    try {
      const list = await simulateView(
        server,
        bobPub,
        dep.contracts.shieldFactory,
        "shields"
      );
      if (Array.isArray(list) && list.length > 0) {
        return list.map(String);
      }
    } catch (err) {
      console.warn(
        `[autodefend] factory.shields() lookup failed (${err.message}); falling back to shield.json`
      );
    }
  }

  const shieldJsonPath = path.join(RESULTS_DIR, "shield.json");
  if (!fs.existsSync(shieldJsonPath)) {
    throw new Error(
      `No Shield IDs passed, factory returned none, and ${shieldJsonPath} does not exist.`
    );
  }
  const data = JSON.parse(fs.readFileSync(shieldJsonPath, "utf8"));
  if (!data.shieldId) {
    throw new Error(`Missing shieldId in ${shieldJsonPath}`);
  }
  return [data.shieldId];
}

async function checkReserveSafety(dep, poolId, shieldId, reserve7, tipBps) {
  const state = await readPoolUserState(dep, poolId, shieldId);
  const effColl = state.totalEffectiveCollateral || 0;
  const effLiab = state.totalEffectiveLiabilities || 0;
  if (effLiab <= 0) return;

  const effCollAfter30Drop = effColl * 0.7;
  const repayNeededFor100 = Math.max(0, effLiab - effCollAfter30Drop);
  const reserveUsd = Number(reserve7) / 1e7;
  const maxRepayFromReserve = reserveUsd * (10_000 / (10_000 + Number(tipBps)));

  if (maxRepayFromReserve < repayNeededFor100) {
    console.warn(
      `[autodefend] WARNING ${shieldId}: reserve ($${reserveUsd.toFixed(2)}, max repay $${maxRepayFromReserve.toFixed(2)} after tip) could NOT restore HF to 1.0 after a further 30% collateral drop (needs $${repayNeededFor100.toFixed(2)}).`
    );
  }
}

async function inspectAndDefend(server, dep, bobKp, shieldId) {
  const bobPub = bobKp.publicKey();
  const cfg = await simulateView(server, bobPub, shieldId, "get_config");
  const paused = Boolean(await simulateView(server, bobPub, shieldId, "is_paused"));
  const reserve7 = BigInt(await simulateView(server, bobPub, shieldId, "get_reserve"));

  if (paused) {
    console.log(`[autodefend] ${shieldId}: skipped (Shield is paused)`);
    return;
  }

  if (reserve7 <= 0n) {
    console.log(`[autodefend] ${shieldId}: skipped (reserve is empty)`);
    return;
  }

  // Check rolling 24h cap if exposed by the Shield (Step 4+).
  let remainingCap7 = null;
  try {
    remainingCap7 = BigInt(
      await simulateView(server, bobPub, shieldId, "remaining_cap")
    );
  } catch {
    remainingCap7 = null;
  }
  if (remainingCap7 !== null && remainingCap7 <= 0n) {
    console.log(`[autodefend] ${shieldId}: skipped (24h spend cap reached)`);
    return;
  }

  let healthVal;
  try {
    healthVal = await simulateView(server, bobPub, shieldId, "health");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/Error\(Contract,\s*#5\)/.test(msg)) {
      console.log(`[autodefend] ${shieldId}: skipped (oracle RED / unavailable)`);
    } else {
      console.log(`[autodefend] ${shieldId}: skipped (health() failed: ${msg})`);
    }
    return;
  }

  try {
    await checkReserveSafety(dep, cfg.pool, shieldId, reserve7, cfg.tip_bps);
  } catch (err) {
    console.warn(
      `[autodefend] ${shieldId}: reserve safety check failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (healthVal === null || healthVal === undefined) {
    console.log(`[autodefend] ${shieldId}: skipped (healthy, zero debt)`);
    return;
  }

  const hf7 = BigInt(healthVal);
  const triggerHf7 = BigInt(cfg.trigger_hf);
  const hfFloat = Number(hf7) / 1e7;
  const triggerFloat = Number(triggerHf7) / 1e7;

  if (hf7 >= triggerHf7) {
    console.log(
      `[autodefend] ${shieldId}: skipped (healthy, HF=${hfFloat.toFixed(4)} >= trigger=${triggerFloat.toFixed(2)})`
    );
    return;
  }

  console.log(
    `[autodefend] ${shieldId}: HF=${hfFloat.toFixed(4)} < trigger=${triggerFloat.toFixed(2)} — calling defend(${bobPub})...`
  );
  const res = await submitContractCall(
    server,
    dep,
    bobKp,
    shieldId,
    "defend",
    Address.fromString(bobPub).toScVal()
  );
  const out = res.rawReturnValue ? scValToNative(res.rawReturnValue) : null;
  const repaid = out?.repaid !== undefined ? Number(out.repaid) / 1e7 : null;
  const tip = out?.tip !== undefined ? Number(out.tip) / 1e7 : null;
  console.log(
    `[autodefend] ${shieldId}: defended tx=${res.txHash} repaid=${repaid ?? "?"} tip=${tip ?? "?"}`
  );
}

async function tick(server, dep, bobKp) {
  const shieldIds = await loadTargetShields(server, dep, bobKp.publicKey());
  for (const shieldId of shieldIds) {
    try {
      await inspectAndDefend(server, dep, bobKp, shieldId);
    } catch (err) {
      console.error(
        `[autodefend] ${shieldId}: RPC/tx error (will retry next tick): ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
}

async function main() {
  const dep = loadDeployment();
  const server = getRpc(dep);
  const bobKp = loadKeypair("bob");
  const initialIds = await loadTargetShields(server, dep, bobKp.publicKey());

  console.log(
    `[autodefend] watching ${initialIds.length} Shield(s) every ${POLL_INTERVAL_MS / 1000}s as keeper ${bobKp.publicKey()}`
  );
  await tick(server, dep, bobKp);
  if (process.argv.includes("--once")) return;
  setInterval(() => {
    tick(server, dep, bobKp).catch((err) => {
      console.error("[autodefend] tick error:", err.message);
    });
  }, POLL_INTERVAL_MS);
}

main().catch((err) => {
  console.error("[autodefend] FATAL:", err);
  process.exit(1);
});
