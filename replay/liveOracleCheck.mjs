import fs from "node:fs";
import path from "node:path";
import { RESULTS_DIR, loadDeployment } from "./lib.mjs";
import {
  STATUS_NAMES,
  TIER_NAMES,
  assetOther,
  formatPrice14,
  getRpcServer,
  readBulwarkAsset,
  runChaosAction,
} from "../keeper/lib.mjs";

/**
 * Non-fatal live oracle check for `scripts/demo.sh`.
 * Reads BTC (3 real sources) and BTCDEMO (3 real + ChaosFeed attacker), runs one
 * spike + reset on BTCDEMO when a signer is available, and writes
 * `replay/results/live-oracle.json`. Stale real sources emit WARN and never fail.
 */
async function main() {
  const dep = loadDeployment();
  const oracleV2 = dep.contracts.bulwarkOracleV2 || null;
  const nowS = () => Math.floor(Date.now() / 1000);
  const out = {
    checkedAt: new Date().toISOString(),
    oracleV2,
    status: "OK",
    warnings: [],
    btc: null,
    btcDemoBefore: null,
    btcDemoAfterSpike: null,
    btcDemoAfterReset: null,
    spikeTx: null,
    resetTx: null,
  };

  if (!oracleV2) {
    out.status = "WARN";
    out.warnings.push("Oracle v2 is not deployed yet in deployments/testnet.json (run scripts/deploy-step5.mjs).");
    fs.mkdirSync(RESULTS_DIR, { recursive: true });
    fs.writeFileSync(path.join(RESULTS_DIR, "live-oracle.json"), JSON.stringify(out, null, 2) + "\n");
    console.log("WARN: Oracle v2 not deployed yet — skipping live BTC/BTCDEMO check.");
    return;
  }

  const server = getRpcServer(dep);
  const formatSnapshot = (assetKey, snap) => {
    const t = nowS();
    const meta = dep.oracleV2Assets?.[assetKey];
    const quotes = snap.quotes.map((q) => {
      const m = meta?.sources?.[q.sourceIndex];
      return {
        index: q.sourceIndex,
        name: m?.name ?? `Source #${q.sourceIndex}`,
        isDemoAttacker: Boolean(m?.isDemoAttacker),
        priceUsd: q.price14 > 0n ? Number(formatPrice14(q.price14, 2)) : null,
        ageS: q.timestampS > 0 ? t - q.timestampS : null,
        status: STATUS_NAMES[q.status] ?? String(q.status),
      };
    });
    for (const q of quotes) {
      if (!q.isDemoAttacker && (q.status === "stale" || q.status === "unavailable")) {
        out.status = "WARN";
        out.warnings.push(`${assetKey}: real source ${q.name} is ${q.status}${q.ageS !== null ? ` (age ${q.ageS}s)` : ""}`);
      }
    }
    return {
      asset: assetKey,
      tier: TIER_NAMES[snap.tier] ?? String(snap.tier),
      priceUsd: snap.lastprice ? Number(formatPrice14(snap.lastprice.price14, 2)) : null,
      oldestAgeS: snap.lastprice ? t - snap.lastprice.timestampS : null,
      quotes,
    };
  };

  try {
    out.btc = formatSnapshot("BTC", await readBulwarkAsset(server, dep, assetOther("BTC"), oracleV2));
    console.log(`Live BTC: tier=${out.btc.tier}, price=${out.btc.priceUsd ?? "None"}`);
    if (out.btc.tier !== "GREEN") {
      out.status = "WARN";
      out.warnings.push(`BTC tier is ${out.btc.tier} (expected GREEN when all 3 real sources are fresh).`);
    }

    out.btcDemoBefore = formatSnapshot(
      "BTCDEMO",
      await readBulwarkAsset(server, dep, assetOther("BTCDEMO"), oracleV2)
    );
    console.log(`Live BTCDEMO (before): tier=${out.btcDemoBefore.tier}, price=${out.btcDemoBefore.priceUsd ?? "None"}`);

    // Spike x100 on BTCDEMO ChaosFeed, read, then reset
    try {
      const spikeRes = await runChaosAction("spike", 100, "BTCDEMO");
      out.spikeTx = spikeRes.txHash;
      out.btcDemoAfterSpike = formatSnapshot(
        "BTCDEMO",
        await readBulwarkAsset(server, dep, assetOther("BTCDEMO"), oracleV2)
      );
      console.log(
        `Live BTCDEMO (after spike x100, tx=${spikeRes.txHash}): tier=${out.btcDemoAfterSpike.tier}, price=${out.btcDemoAfterSpike.priceUsd ?? "None"}`
      );
    } catch (err) {
      out.status = "WARN";
      out.warnings.push(`BTCDEMO spike skipped/failed: ${err.message}`);
      console.log(`WARN: BTCDEMO spike skipped/failed: ${err.message}`);
    } finally {
      try {
        const resetRes = await runChaosAction("reset", undefined, "BTCDEMO");
        out.resetTx = resetRes.txHash;
        out.btcDemoAfterReset = formatSnapshot(
          "BTCDEMO",
          await readBulwarkAsset(server, dep, assetOther("BTCDEMO"), oracleV2)
        );
        console.log(
          `Live BTCDEMO (after reset, tx=${resetRes.txHash}): tier=${out.btcDemoAfterReset.tier}, price=${out.btcDemoAfterReset.priceUsd ?? "None"}`
        );
      } catch (err) {
        out.status = "WARN";
        out.warnings.push(`BTCDEMO reset skipped/failed: ${err.message}`);
        console.log(`WARN: BTCDEMO reset skipped/failed: ${err.message}`);
      }
    }
  } catch (err) {
    out.status = "WARN";
    out.warnings.push(`Live oracle check error: ${err.message}`);
    console.log(`WARN: Live oracle check error: ${err.message}`);
  }

  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  fs.writeFileSync(path.join(RESULTS_DIR, "live-oracle.json"), JSON.stringify(out, null, 2) + "\n");
}

main().catch((err) => {
  console.log(`WARN: liveOracleCheck unexpected error: ${err.message}`);
});
