import { Asset, Operation } from "@stellar/stellar-sdk";
import {
  getHorizon,
  loadDeployment,
  loadKeypair,
  sendClassicOp,
  withRetry,
} from "./lib.mjs";

const dep = loadDeployment();
const horizon = getHorizon();
const issuerKp = loadKeypair("issuer");
const aliceKp = loadKeypair("alice");
const bobKp = loadKeypair("bob");

async function topUp(targetKp, label, code, minBalance) {
  const asset = new Asset(code, issuerKp.publicKey());
  const acct = await withRetry(() => horizon.loadAccount(targetKp.publicKey()), {
    label: `horizon.loadAccount(${label})`,
  });
  const bal = acct.balances.find(
    (b) => b.asset_code === code && b.asset_issuer === issuerKp.publicKey()
  );
  const current = bal ? Number(bal.balance) : 0;
  console.log(`  ${label} ${code}: current=${current.toFixed(2)}`);
  if (current < minBalance) {
    const need = (minBalance - current).toFixed(7);
    await sendClassicOp(
      horizon,
      issuerKp,
      Operation.payment({
        destination: targetKp.publicKey(),
        asset,
        amount: need,
      })
    );
    console.log(`    minted +${need} ${code} -> ${label}`);
  }
}

console.log("=== Topping up demo mock tokens ===");
await topUp(aliceKp, "alice", "tXLM", 1_000_000);
await topUp(aliceKp, "alice", "tUSDC", 200_000);
await topUp(aliceKp, "alice", "tUSTRY", 50_000);
await topUp(bobKp, "bob", "tUSTRY", 200_000);
await topUp(bobKp, "bob", "tUSDC", 2_000_000);
await topUp(bobKp, "bob", "tXLM", 500_000);
console.log("Done.");
