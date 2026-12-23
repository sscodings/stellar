import { runChaosAction } from "./lib.mjs";

const [action, arg] = process.argv.slice(2);

if (!action) {
  console.error("Usage: node chaos.mjs <set <price> | spike [factor] | drop [pct] | stale | clear | reset>");
  process.exit(1);
}

try {
  const res = await runChaosAction(action, arg);
  console.log(`ChaosFeed ${res.action} confirmed!`);
  if (action !== "clear") {
    console.log(`  price: $${res.priceUsd} (${res.price14} @ 14dp)`);
    console.log(`  ts:    ${new Date(res.timestampS * 1000).toISOString()}`);
  }
  console.log(`  tx:    ${res.txHash}`);
  console.log(`  link:  ${res.explorerUrl}`);
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
