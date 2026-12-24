import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import {
  getRetryCount,
  isRetryableError,
  pollTransaction,
  resetRetryCount,
  sendAndConfirmSorobanTx,
  withRetry,
} from "../replay/retry.mjs";

export {
  getRetryCount,
  isRetryableError,
  pollTransaction,
  resetRetryCount,
  sendAndConfirmSorobanTx,
  withRetry,
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEPLOYMENT_PATH = path.resolve(__dirname, "../deployments/testnet.json");

export function loadDeployment() {
  return JSON.parse(fs.readFileSync(DEPLOYMENT_PATH, "utf8"));
}

export function getRpcServer(deployment) {
  return new rpc.Server(deployment.rpcUrl);
}

export function assetOther(sym) {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Other"), xdr.ScVal.scvSymbol(sym)]);
}

export function assetStellar(contractId) {
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol("Stellar"),
    Address.fromString(contractId).toScVal(),
  ]);
}

export function i128ScVal(value) {
  const n = BigInt(value);
  const mask = (1n << 64n) - 1n;
  const unsigned = BigInt.asUintN(128, n);
  const hi = BigInt.asIntN(64, unsigned >> 64n);
  const lo = unsigned & mask;
  return xdr.ScVal.scvI128(
    new xdr.Int128Parts({
      hi: xdr.Int64.fromString(hi.toString()),
      lo: xdr.Uint64.fromString(lo.toString()),
    })
  );
}

export function u64ScVal(value) {
  return xdr.ScVal.scvU64(xdr.Uint64.fromString(BigInt(value).toString()));
}

/**
 * Parse a decimal string like "0.1143" into 14-decimal BigInt without float rounding error.
 */
export function parsePriceTo14(input) {
  const s = String(input).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) {
    throw new Error(`Invalid positive decimal price: ${s}`);
  }
  const [whole, frac = ""] = s.split(".");
  if (frac.length > 14) {
    throw new Error(`Price has more than 14 decimals: ${s}`);
  }
  const padded = frac.padEnd(14, "0");
  const val = BigInt(whole) * 10_000_000_000_000_0n + BigInt(padded);
  if (val <= 0n) throw new Error("Price must be > 0");
  return val;
}

export function formatPrice14(val, dp = 6) {
  const n = BigInt(val);
  const scale = 10n ** 14n;
  const whole = n / scale;
  const frac = (n % scale).toString().padStart(14, "0").slice(0, dp);
  return `${whole}.${frac}`;
}

export const TIER_NAMES = ["GREEN", "AMBER", "RED"];
export const STATUS_NAMES = ["used", "stale", "outlier", "unavailable"];

export async function getLatestLedger(server) {
  return withRetry(() => server.getLatestLedger(), { label: "getLatestLedger" });
}

/**
 * Read-only Soroban RPC simulation using the proven `new Account(pubkey, "0")` pattern.
 */
export async function simulateView(server, pubkey, contractId, method, ...args) {
  const acct = new Account(pubkey, "0");
  const tx = new TransactionBuilder(acct, {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await withRetry(() => server.simulateTransaction(tx), {
    label: `simulateView(${method})`,
  });
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`Simulation failed for ${method}: ${sim.error}`);
  }
  return scValToNative(sim.result.retval);
}

/**
 * Obtain the signing keypair at runtime only. Never logs, prints, or stores secrets.
 */
export function loadSignerKeypair(identity = process.env.DEPLOYER_IDENTITY || "alice") {
  if (process.env.ALICE_SECRET) {
    return Keypair.fromSecret(process.env.ALICE_SECRET.trim());
  }
  const secret = execFileSync("stellar", ["keys", "show", identity], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  return Keypair.fromSecret(secret);
}

export async function readReflectorXlm(server, deployment) {
  const pubkey = deployment.admin;
  const reflector = deployment.contracts.reflector;
  const decimals = Number(await simulateView(server, pubkey, reflector, "decimals"));
  const last = await simulateView(server, pubkey, reflector, "lastprice", assetOther("XLM"));
  if (!last) throw new Error("Reflector returned None for XLM");
  const raw = BigInt(last.price);
  const price14 =
    decimals === 14
      ? raw
      : decimals < 14
        ? raw * 10n ** BigInt(14 - decimals)
        : raw / 10n ** BigInt(decimals - 14);
  return { price14, timestampS: Number(last.timestamp), decimals };
}

export async function readBulwarkAsset(server, deployment, assetScVal) {
  const pubkey = deployment.admin;
  const oracle = deployment.contracts.bulwarkOracle;
  const [lastprice, tier, quotes] = await Promise.all([
    simulateView(server, pubkey, oracle, "lastprice", assetScVal),
    simulateView(server, pubkey, oracle, "tier", assetScVal),
    simulateView(server, pubkey, oracle, "quotes", assetScVal),
  ]);
  return {
    lastprice: lastprice
      ? { price14: BigInt(lastprice.price), timestampS: Number(lastprice.timestamp) }
      : null,
    tier: Number(tier),
    quotes: (quotes || []).map((q) => ({
      sourceIndex: Number(q.source_index),
      price14: BigInt(q.price_14),
      timestampS: Number(q.timestamp_s),
      status: Number(q.status),
    })),
  };
}

export async function submitContractCall(server, deployment, keypair, contractId, method, ...args) {
  const account = await withRetry(() => server.getAccount(keypair.publicKey()), {
    label: "getAccount",
  });
  const tx = new TransactionBuilder(account, {
    fee: "1000000",
    networkPassphrase: deployment.networkPassphrase || Networks.TESTNET,
  })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(60)
    .build();

  const prepared = await withRetry(() => server.prepareTransaction(tx), {
    label: `prepareTransaction(${method})`,
  });
  prepared.sign(keypair);
  const { hash } = await sendAndConfirmSorobanTx(server, prepared);
  return hash;
}

export async function runChaosAction(action, arg) {
  const deployment = loadDeployment();
  const server = getRpcServer(deployment);
  const keypair = loadSignerKeypair();
  const chaosId = deployment.contracts.chaosFeed;
  const adminScVal = Address.fromString(keypair.publicKey()).toScVal();
  const xlmOther = assetOther("XLM");

  let price14;
  let timestampS = Math.floor(Date.now() / 1000);
  let txHash;

  if (action === "set") {
    price14 = parsePriceTo14(arg);
    txHash = await submitContractCall(
      server,
      deployment,
      keypair,
      chaosId,
      "set_price",
      adminScVal,
      xlmOther,
      i128ScVal(price14)
    );
  } else if (action === "spike") {
    const factor = arg !== undefined ? Number(arg) : 100;
    if (!Number.isFinite(factor) || factor <= 1 || factor > 10000) {
      throw new Error(`Invalid spike factor: ${arg}`);
    }
    const ref = await readReflectorXlm(server, deployment);
    price14 = (ref.price14 * BigInt(Math.round(factor * 1000))) / 1000n;
    txHash = await submitContractCall(
      server,
      deployment,
      keypair,
      chaosId,
      "set_price",
      adminScVal,
      xlmOther,
      i128ScVal(price14)
    );
  } else if (action === "drop") {
    const pct = arg !== undefined ? Number(arg) : 45;
    if (!Number.isFinite(pct) || pct <= 0 || pct >= 99) {
      throw new Error(`Invalid drop percent: ${arg}`);
    }
    const ref = await readReflectorXlm(server, deployment);
    const keepBps = Math.round((100 - pct) * 100);
    price14 = (ref.price14 * BigInt(keepBps)) / 10_000n;
    txHash = await submitContractCall(
      server,
      deployment,
      keypair,
      chaosId,
      "set_price",
      adminScVal,
      xlmOther,
      i128ScVal(price14)
    );
  } else if (action === "stale") {
    const ref = await readReflectorXlm(server, deployment);
    price14 = ref.price14;
    timestampS = Math.floor(Date.now() / 1000) - 3600; // 1 hour old (> 900s max_age_s)
    txHash = await submitContractCall(
      server,
      deployment,
      keypair,
      chaosId,
      "set_price_at",
      adminScVal,
      xlmOther,
      i128ScVal(price14),
      u64ScVal(timestampS)
    );
  } else if (action === "clear") {
    price14 = 0n;
    timestampS = 0;
    txHash = await submitContractCall(
      server,
      deployment,
      keypair,
      chaosId,
      "clear",
      adminScVal,
      xlmOther
    );
  } else if (action === "reset") {
    const ref = await readReflectorXlm(server, deployment);
    price14 = ref.price14;
    txHash = await submitContractCall(
      server,
      deployment,
      keypair,
      chaosId,
      "set_price",
      adminScVal,
      xlmOther,
      i128ScVal(price14)
    );
  } else {
    throw new Error(`Unknown action: ${action}. Use set|spike|drop|stale|clear|reset`);
  }

  return {
    ok: true,
    action,
    txHash,
    explorerUrl: `${deployment.explorerBase}/tx/${txHash}`,
    price14: price14.toString(),
    priceUsd: formatPrice14(price14, 6),
    timestampS,
  };
}
