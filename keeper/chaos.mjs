import { runChaosAction } from "./lib.mjs";

const rawArgs = process.argv.slice(2);
let asset = "BTCDEMO";
const positional = [];

for (let i = 0; i < rawArgs.length; i++) {
  if (rawArgs[i] === "--asset" && i + 1 < rawArgs.length) {
    asset = rawArgs[i + 1].toUpperCase();
    i += 1;
  } else if (rawArgs[i].startsWith("--asset=")) {
    asset = rawArgs[i].slice("--asset=".length).toUpperCase();
  } else {
    positional.push(rawArgs[i]);
  }
}

const [action, arg] = positional;

if (!action) {
  console.error(
    "Usage: node keeper/chaos.mjs <set <price> | spike [factor] | drop [pct] | stale | clear | reset> [--asset BTCDEMO|XLM]"
  );
  process.exit(1);
}

try {
  const res = await runChaosAction(action, arg, asset);
  console.log(`ChaosFeed [${res.asset}] ${res.action} confirmed!`);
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
