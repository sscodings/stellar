import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  Address,
  Operation,
  StrKey,
  hash,
  xdr,
} from "@stellar/stellar-sdk";
import {
  ROOT_DIR,
  getRpc,
  loadDeployment,
  loadKeypair,
  saveDeployment,
  simulateView,
  submitOp,
} from "../replay/lib.mjs";

const SHIELD_WASM_PATH = path.join(
  ROOT_DIR,
  "contracts/target/wasm32v1-none/release/shield_account.wasm"
);
const FACTORY_WASM_PATH = path.join(
  ROOT_DIR,
  "contracts/target/wasm32v1-none/release/shield_factory.wasm"
);

function uploadWasmCli(wasmPath, identity = "alice") {
  const out = execFileSync(
    "stellar",
    ["contract", "upload", "--wasm", wasmPath, "--source-account", identity, "--network", "testnet"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }
  ).trim();
  const lines = out.split(/\s+/).filter(Boolean);
  return lines[lines.length - 1];
}

function computeContractId(deployerPub, saltBuf, passphrase) {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(passphrase)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: Address.fromString(deployerPub).toScAddress(),
          salt: saltBuf,
        })
      ),
    })
  );
  return StrKey.encodeContract(hash(preimage.toXDR()));
}

async function main() {
  const dep = loadDeployment();
  const server = getRpc(dep);
  const aliceKp = loadKeypair("alice");
  const alicePub = aliceKp.publicKey();
  const forceRedeploy = process.env.FORCE_REDEPLOY === "1";

  if (!fs.existsSync(SHIELD_WASM_PATH) || !fs.existsSync(FACTORY_WASM_PATH)) {
    throw new Error("Missing built WASMs. Run `cd contracts && stellar contract build` first.");
  }

  console.log("=== 1. Upload shield_account.wasm & shield_factory.wasm ===");
  const shieldWasmHash = uploadWasmCli(SHIELD_WASM_PATH);
  const factoryWasmHash = uploadWasmCli(FACTORY_WASM_PATH);
  console.log("  shieldWasmHash: ", shieldWasmHash);
  console.log("  factoryWasmHash:", factoryWasmHash);

  dep.contracts = dep.contracts || {};
  dep.contracts.shieldWasmHash = shieldWasmHash;
  dep.contracts.shieldFactoryWasmHash = factoryWasmHash;
  saveDeployment(dep);

  if (dep.contracts.shieldFactory && !forceRedeploy) {
    console.log(`\nReusing existing shieldFactory: ${dep.contracts.shieldFactory}`);
    const existingHash = await simulateView(
      server,
      alicePub,
      dep.contracts.shieldFactory,
      "wasm_hash"
    );
    const hex = Buffer.from(existingHash).toString("hex");
    if (hex !== shieldWasmHash) {
      console.log(`  updating factory wasm_hash ${hex.slice(0, 12)}... -> ${shieldWasmHash.slice(0, 12)}...`);
      const op = new Operation.invokeContractFunction({
        contract: dep.contracts.shieldFactory,
        function: "set_wasm_hash",
        args: [xdr.ScVal.scvBytes(Buffer.from(shieldWasmHash, "hex"))],
      });
      void op;
      const { Contract } = await import("@stellar/stellar-sdk");
      await submitOp(
        server,
        dep,
        aliceKp,
        new Contract(dep.contracts.shieldFactory)
          .call("set_wasm_hash", xdr.ScVal.scvBytes(Buffer.from(shieldWasmHash, "hex")))
          .toXDR("base64")
      );
    }
    saveDeployment(dep);
    console.log("Done.");
    return;
  }

  console.log("\n=== 2. Deploy ShieldFactory ===");
  const salt = crypto.randomBytes(32);
  const factoryId = computeContractId(alicePub, salt, dep.networkPassphrase);
  const deployOp = Operation.createCustomContract({
    address: Address.fromString(alicePub),
    wasmHash: Buffer.from(factoryWasmHash, "hex"),
    salt,
    constructorArgs: [
      Address.fromString(alicePub).toScVal(),
      xdr.ScVal.scvBytes(Buffer.from(shieldWasmHash, "hex")),
    ],
  }).toXDR("base64");

  const res = await submitOp(server, dep, aliceKp, deployOp);
  dep.contracts.shieldFactory = factoryId;
  saveDeployment(dep);

  const count = await simulateView(server, alicePub, factoryId, "count");
  console.log(`  deployed shieldFactory: ${factoryId}`);
  console.log(`  tx: ${res.txHash}`);
  console.log(`  initial count(): ${count}`);
  console.log("\n✅ Step 4 deployment complete! Updated deployments/testnet.json");
}

main().catch((err) => {
  console.error("DEPLOY STEP 4 FAILED:", err);
  process.exit(1);
});
