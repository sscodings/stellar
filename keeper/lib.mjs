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

export async function readReflectorAsset(server, deployment, symbol) {
  const pubkey = deployment.admin;
  const reflector = deployment.contracts.reflector;
  const decimals = Number(await simulateView(server, pubkey, reflector, "decimals"));
  const last = await simulateView(server, pubkey, reflector, "lastprice", assetOther(symbol));
  if (!last) throw new Error(`Reflector returned None for ${symbol}`);
  const raw = BigInt(last.price);
  const price14 =
    decimals === 14
      ? raw
      : decimals < 14
        ? raw * 10n ** BigInt(14 - decimals)
        : raw / 10n ** BigInt(decimals - 14);
  return { price14, timestampS: Number(last.timestamp), decimals };
}

export async function readReflectorXlm(server, deployment) {
  return readReflectorAsset(server, deployment, "XLM");
}

export async function readChainlinkBtc(server, deployment) {
  const pubkey = deployment.admin;
  const proxy =
    deployment.contracts.chainlinkProxy ||
    "CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4";
  const dataId =
    deployment.contracts.chainlinkBtcDataId ||
    "01a0b4d920000332000000000000000000000000000000000000000000000000";
  const round = await simulateView(
    server,
    pubkey,
    proxy,
    "latest_round",
    xdr.ScVal.scvBytes(Buffer.from(dataId, "hex")),
    xdr.ScVal.scvU32(18)
  );
  const raw = BigInt(round.answer);
  if (raw <= 0n) throw new Error("Chainlink returned non-positive BTC answer");
  return {
    price14: raw / 10_000n,
    timestampS: Number(round.timestamp),
    roundId: Number(round.round_id),
    decimals: 18,
  };
}

export async function readRedStoneMultiAsset(server, deployment, feedId) {
  const pubkey = deployment.admin;
  const rs = deployment.contracts.redstoneMulti;
  const rows = await simulateView(
    server,
    pubkey,
    rs,
    "read_price_data",
    xdr.ScVal.scvVec([xdr.ScVal.scvString(feedId)])
  );
  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new Error(`RedStone returned unexpected data for ${feedId}`);
  }
  const raw = BigInt(rows[0].price);
  if (raw <= 0n) throw new Error(`RedStone returned non-positive ${feedId} price`);
  return {
    price14: raw * 1_000_000n, // 8dp -> 14dp
    timestampS: Math.floor(Number(rows[0].package_timestamp) / 1000),
    decimals: 8,
  };
}

function medianBigInt(values) {
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return sorted[mid - 1] + (sorted[mid] - sorted[mid - 1]) / 2n;
}

export async function readLiveBtcConsensus(server, deployment) {
  const results = await Promise.allSettled([
    readReflectorAsset(server, deployment, "BTC").then((r) => ({ name: "Reflector", ...r })),
    readRedStoneMultiAsset(server, deployment, "BTC").then((r) => ({ name: "RedStone", ...r })),
    readChainlinkBtc(server, deployment).then((r) => ({ name: "Chainlink", ...r })),
  ]);
  const ok = results
    .filter((r) => r.status === "fulfilled")
    .map((r) => r.value);
  if (ok.length === 0) {
    throw new Error("No real BTC oracle source returned a price");
  }
  return {
    price14: medianBigInt(ok.map((x) => x.price14)),
    sourcesUsed: ok.map((x) => x.name),
    quotes: ok,
  };
}

export async function readBulwarkAsset(server, deployment, assetScVal, oracleId = null) {
  const pubkey = deployment.admin;
  const oracle = oracleId || deployment.contracts.bulwarkOracle;
  const [lastprice, tier, quotes] = await Promise.all([
    simulateView(server, pubkey, oracle, "lastprice", assetScVal),
    simulateView(server, pubkey, oracle, "tier", assetScVal),
    simulateView(server, pubkey, oracle, "quotes", assetScVal),
  ]);
  return {
    oracle,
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

export async function runChaosAction(action, arg, targetAsset = "BTCDEMO") {
  const deployment = loadDeployment();
  const server = getRpcServer(deployment);
  const keypair = loadSignerKeypair();
  const chaosId = deployment.contracts.chaosFeed;
  const adminScVal = Address.fromString(keypair.publicKey()).toScVal();
  const sym = String(targetAsset || "BTCDEMO").toUpperCase();
  if (sym !== "BTCDEMO" && sym !== "XLM") {
    throw new Error(`Unsupported chaos target asset: ${targetAsset}. Use BTCDEMO or XLM.`);
  }
  const targetScVal = assetOther(sym);

  const readBasePrice = async () => {
    if (sym === "BTCDEMO") {
      const c = await readLiveBtcConsensus(server, deployment);
      return c.price14;
    }
    const r = await readReflectorXlm(server, deployment);
    return r.price14;
  };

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
      targetScVal,
      i128ScVal(price14)
    );
  } else if (action === "spike") {
    const factor = arg !== undefined ? Number(arg) : 100;
    if (!Number.isFinite(factor) || factor <= 1 || factor > 10000) {
      throw new Error(`Invalid spike factor: ${arg}`);
    }
    const base = await readBasePrice();
    price14 = (base * BigInt(Math.round(factor * 1000))) / 1000n;
    txHash = await submitContractCall(
      server,
      deployment,
      keypair,
      chaosId,
      "set_price",
      adminScVal,
      targetScVal,
      i128ScVal(price14)
    );
  } else if (action === "drop") {
    const pct = arg !== undefined ? Number(arg) : 45;
    if (!Number.isFinite(pct) || pct <= 0 || pct >= 99) {
      throw new Error(`Invalid drop percent: ${arg}`);
    }
    const base = await readBasePrice();
    const keepBps = Math.round((100 - pct) * 100);
    price14 = (base * BigInt(keepBps)) / 10_000n;
    txHash = await submitContractCall(
      server,
      deployment,
      keypair,
      chaosId,
      "set_price",
      adminScVal,
      targetScVal,
      i128ScVal(price14)
    );
  } else if (action === "stale") {
    price14 = await readBasePrice();
    timestampS = Math.floor(Date.now() / 1000) - 3600; // 1 hour old (> 900s max_age_s)
    txHash = await submitContractCall(
      server,
      deployment,
      keypair,
      chaosId,
      "set_price_at",
      adminScVal,
      targetScVal,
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
      targetScVal
    );
  } else if (action === "reset") {
    price14 = await readBasePrice();
    txHash = await submitContractCall(
      server,
      deployment,
      keypair,
      chaosId,
      "set_price",
      adminScVal,
      targetScVal,
      i128ScVal(price14)
    );
  } else {
    throw new Error(`Unknown action: ${action}. Use set|spike|drop|stale|clear|reset`);
  }

  return {
    ok: true,
    action,
    asset: sym,
    txHash,
    explorerUrl: `${deployment.explorerBase}/tx/${txHash}`,
    price14: price14.toString(),
    priceUsd: formatPrice14(price14, sym === "BTCDEMO" ? 2 : 6),
    timestampS,
  };
}
