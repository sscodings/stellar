import {
  STATUS_NAMES,
  TIER_NAMES,
  assetOther,
  assetStellar,
  formatPrice14,
  getRpcServer,
  loadDeployment,
  readBulwarkAsset,
} from "./lib.mjs";

const arg = process.argv[2] || "XLM";
const deployment = loadDeployment();
const server = getRpcServer(deployment);
const xlmCfg = deployment.assets.XLM;
const isRedDemo = arg === deployment.redDemoAsset;
const assetScVal = isRedDemo ? assetOther(arg) : assetStellar(xlmCfg.sac);

const nowS = Math.floor(Date.now() / 1000);
const res = await readBulwarkAsset(server, deployment, assetScVal);

console.log(`Bulwark Oracle: ${deployment.contracts.bulwarkOracle}`);
console.log(`Asset: ${isRedDemo ? `Other(${arg})` : `Stellar(${xlmCfg.sac})`}`);
console.log(`Tier:  ${res.tier} (${TIER_NAMES[res.tier] ?? "UNKNOWN"})`);
if (res.lastprice) {
  const age = nowS - res.lastprice.timestampS;
  console.log(
    `Price: $${formatPrice14(res.lastprice.price14, 6)} (${res.lastprice.price14} @ 14dp, age ${age}s)`
  );
} else {
  console.log("Price: None (pool halted)");
}

console.log("\nQuotes:");
for (const q of res.quotes) {
  const srcName = isRedDemo
    ? q.sourceIndex === 0
      ? "Reflector"
      : "ChaosFeed(REDTEST)"
    : xlmCfg.sources[q.sourceIndex]?.name ?? `Source #${q.sourceIndex}`;
  const priceStr = q.price14 > 0n ? `$${formatPrice14(q.price14, 6)}` : "-";
  const ageStr = q.timestampS > 0 ? `${nowS - q.timestampS}s` : "-";
  let devStr = "-";
  if (res.lastprice && q.price14 > 0n) {
    const devPct =
      (Number(q.price14 - res.lastprice.price14) / Number(res.lastprice.price14)) * 100;
    devStr = `${devPct >= 0 ? "+" : ""}${devPct.toFixed(2)}%`;
  }
  console.log(
    `  [${q.sourceIndex}] ${srcName.padEnd(18)} ${priceStr.padStart(12)}  age=${ageStr.padStart(6)}  dev=${devStr.padStart(10)}  status=${q.status} (${STATUS_NAMES[q.status] ?? "?"})`
  );
}
