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

const arg = (process.argv[2] || "BTC").toUpperCase();
const deployment = loadDeployment();
const server = getRpcServer(deployment);
const oracleV2 = deployment.contracts.bulwarkOracleV2 || null;
const oracleV1 = deployment.contracts.bulwarkOracle;
const nowS = Math.floor(Date.now() / 1000);

const v2Assets = deployment.oracleV2Assets || {};
let useOracleId = oracleV2 || oracleV1;
let assetMeta;
let assetScVal;
let assetLabel;

if (arg === "BTC" || arg === "BTCDEMO") {
  if (!oracleV2) {
    console.error(
      `Oracle v2 is not deployed yet in deployments/testnet.json (contracts.bulwarkOracleV2 missing).`
    );
    console.error(`Run: node scripts/deploy-step5.mjs`);
    process.exit(2);
  }
  useOracleId = oracleV2;
  assetMeta = v2Assets[arg];
  assetScVal = assetOther(arg);
  assetLabel = `Other(${arg})`;
} else if (arg === "REDTEST") {
  useOracleId = oracleV2 || oracleV1;
  assetMeta = v2Assets.REDTEST;
  assetScVal = assetOther(deployment.redDemoAsset || "REDTEST");
  assetLabel = `Other(${deployment.redDemoAsset || "REDTEST"})`;
} else if (arg === "XLM") {
  useOracleId = oracleV2 || oracleV1;
  assetMeta = oracleV2 ? v2Assets.XLM : deployment.assets.XLM;
  assetScVal = assetStellar(deployment.assets.XLM.sac);
  assetLabel = `Stellar(${deployment.assets.XLM.sac})`;
} else {
  console.error(`Unsupported asset "${arg}". Expected BTC | BTCDEMO | XLM | REDTEST.`);
  process.exit(1);
}

const dp = arg === "BTC" || arg === "BTCDEMO" ? 2 : 6;
const res = await readBulwarkAsset(server, deployment, assetScVal, useOracleId);
const oracleLabel = useOracleId === oracleV2 ? "v2" : "v1";

console.log(`Bulwark Oracle (${oracleLabel}): ${useOracleId}`);
console.log(`Asset: ${assetLabel}${assetMeta?.isDemo ? " [DEMO]" : ""}`);
console.log(`Tier:  ${res.tier} (${TIER_NAMES[res.tier] ?? "UNKNOWN"})`);
if (res.lastprice) {
  const age = nowS - res.lastprice.timestampS;
  console.log(
    `Price: $${formatPrice14(res.lastprice.price14, dp)} (${res.lastprice.price14} @ 14dp, oldest agreeing age ${age}s)`
  );
} else {
  console.log("Price: None (pool halted)");
}

console.log("\nQuotes:");
for (const q of res.quotes) {
  const meta = assetMeta?.sources?.[q.sourceIndex];
  const baseName = meta?.name ?? `Source #${q.sourceIndex}`;
  const srcName = meta?.isDemoAttacker ? `${baseName} [DEMO]` : baseName;
  const priceStr = q.price14 > 0n ? `$${formatPrice14(q.price14, dp)}` : "-";
  const ageStr = q.timestampS > 0 ? `${nowS - q.timestampS}s` : "-";
  let devStr = "-";
  if (res.lastprice && q.price14 > 0n) {
    const devPct =
      (Number(q.price14 - res.lastprice.price14) / Number(res.lastprice.price14)) * 100;
    devStr = `${devPct >= 0 ? "+" : ""}${devPct.toFixed(2)}%`;
  }
  console.log(
    `  [${q.sourceIndex}] ${srcName.padEnd(20)} ${priceStr.padStart(14)}  age=${ageStr.padStart(7)}  dev=${devStr.padStart(10)}  status=${q.status} (${STATUS_NAMES[q.status] ?? "?"})`
  );
}
