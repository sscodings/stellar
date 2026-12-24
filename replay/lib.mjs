import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Horizon,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import {
  PoolV2,
  PositionsEstimate,
} from "@blend-capital/blend-sdk";
import {
  getRetryCount,
  isRetryableError,
  pollTransaction,
  resetRetryCount,
  sendAndConfirmSorobanTx,
  withRetry,
} from "./retry.mjs";

export {
  getRetryCount,
  isRetryableError,
  pollTransaction,
  resetRetryCount,
  sendAndConfirmSorobanTx,
  withRetry,
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, "..");
export const DEPLOYMENT_PATH = path.join(ROOT_DIR, "deployments/testnet.json");
export const RESULTS_DIR = path.join(ROOT_DIR, "replay/results");

export const TRUE_PRICES = {
  tUSTRY: { price14: 106_000_000_000_000n, usd: 1.06 },
  tUSDC: { price14: 100_000_000_000_000n, usd: 1.0 },
  tXLM: { price14: 11_800_000_000_000n, usd: 0.118 },
};

export const SCALE_7 = 10_000_000n;
export const SCALE_14 = 100_000_000_000_000n;
export const TIER_NAMES = ["GREEN", "AMBER", "RED"];
export const STATUS_NAMES = ["used", "stale", "outlier", "unavailable"];

export function loadDeployment() {
  return JSON.parse(fs.readFileSync(DEPLOYMENT_PATH, "utf8"));
}

export function saveDeployment(deployment) {
  fs.writeFileSync(DEPLOYMENT_PATH, JSON.stringify(deployment, null, 2) + "\n");
}

export function getRpc(deployment) {
  return new rpc.Server(deployment.rpcUrl);
}

export function getHorizon() {
  return new Horizon.Server("https://horizon-testnet.stellar.org");
}

export function getBlendNetwork(deployment) {
  return {
    rpc: deployment.rpcUrl,
    passphrase: deployment.networkPassphrase || Networks.TESTNET,
    opts: { allowHttp: true },
  };
}

/**
 * Load a signer keypair at runtime only. Never logs, prints, or persists secrets.
 */
export function loadKeypair(identity) {
  const envKey = `${identity.toUpperCase()}_SECRET`;
  if (process.env[envKey]) {
    return Keypair.fromSecret(process.env[envKey].trim());
  }
  const secret = execFileSync("stellar", ["keys", "show", identity], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  return Keypair.fromSecret(secret);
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

export function formatPrice14(val, dp = 6) {
  const n = BigInt(val);
  const whole = n / SCALE_14;
  const frac = (n % SCALE_14).toString().padStart(14, "0").slice(0, dp);
  return `${whole}.${frac}`;
}

export function formatAmount7(val, dp = 2) {
  const n = BigInt(val);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const whole = abs / SCALE_7;
  const frac = (abs % SCALE_7).toString().padStart(7, "0").slice(0, dp);
  return `${neg ? "-" : ""}${whole.toLocaleString("en-US")}${dp > 0 ? `.${frac}` : ""}`;
}

export async function getLatestLedger(server) {
  return withRetry(() => server.getLatestLedger(), { label: "getLatestLedger" });
}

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
    throw new Error(`Simulation error (${method}): ${sim.error}`);
  }
  return scValToNative(sim.result.retval);
}

/**
 * Simulate an XDR operation and return decoded retval + resource footprint metadata.
 */
export async function simulateOp(server, pubkey, opXdrBase64, passphrase = Networks.TESTNET) {
  const acct = new Account(pubkey, "0");
  const tx = new TransactionBuilder(acct, {
    fee: BASE_FEE,
    networkPassphrase: passphrase,
  })
    .addOperation(xdr.Operation.fromXDR(opXdrBase64, "base64"))
    .setTimeout(30)
    .build();
  return withRetry(() => server.simulateTransaction(tx), { label: "simulateOp" });
}

/**
 * Submit a single Soroban operation (XDR base64) using retrying reads/simulation
 * and safe confirmation lookup (never blindly resubmits a tx that may have landed).
 */
export async function submitOp(server, deployment, keypair, opXdrBase64, parser = undefined, extraSigners = []) {
  const passphrase = deployment.networkPassphrase || Networks.TESTNET;
  const op = xdr.Operation.fromXDR(opXdrBase64, "base64");

  const account = await withRetry(() => server.getAccount(keypair.publicKey()), {
    label: "getAccount",
  });
  const tx = new TransactionBuilder(account, {
    fee: "2000000",
    networkPassphrase: passphrase,
  })
    .addOperation(op)
    .setTimeout(60)
    .build();

  const sim = await withRetry(() => server.simulateTransaction(tx), {
    label: "simulateTransaction",
  });
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`Simulation failed: ${sim.error}`);
  }

  const prepared = rpc.assembleTransaction(tx, sim).build();
  prepared.sign(keypair, ...extraSigners);

  const { hash, res } = await sendAndConfirmSorobanTx(server, prepared);
  const retval = res.returnValue ? res.returnValue.toXDR("base64") : undefined;
  return {
    txHash: hash,
    explorerUrl: `${deployment.explorerBase}/tx/${hash}`,
    value: parser && retval ? parser(retval) : retval,
    rawReturnValue: res.returnValue,
    ledger: res.ledger,
    sim,
  };
}

export async function submitContractCall(server, deployment, keypair, contractId, method, ...args) {
  const opXdr = new Contract(contractId).call(method, ...args).toXDR("base64");
  return submitOp(server, deployment, keypair, opXdr);
}

/**
 * Set a price on a ChaosFeed contract for BOTH Asset::Other(sym) (used by Bulwark)
 * and Asset::Stellar(sac) (used directly by Pool A).
 * Bundles both calls into a single atomic transaction when possible? Soroban allows 1 invokeHostFunction per tx,
 * so we execute two sequential calls.
 */
export async function setFeedPrice(server, deployment, adminKp, feedId, sym, sacId, price14, timestampS = null) {
  const adminScVal = Address.fromString(adminKp.publicKey()).toScVal();
  const priceScVal = i128ScVal(price14);
  const method = timestampS !== null ? "set_price_at" : "set_price";

  const makeArgs = (asset) =>
    timestampS !== null
      ? [adminScVal, asset, priceScVal, u64ScVal(timestampS)]
      : [adminScVal, asset, priceScVal];

  const tx1 = await submitContractCall(
    server,
    deployment,
    adminKp,
    feedId,
    method,
    ...makeArgs(assetOther(sym))
  );
  const tx2 = await submitContractCall(
    server,
    deployment,
    adminKp,
    feedId,
    method,
    ...makeArgs(assetStellar(sacId))
  );
  return { otherTx: tx1.txHash, stellarTx: tx2.txHash };
}

/**
 * Refresh all mock feeds (chaos_feed, ref_feed_1, ref_feed_2) back to true prices
 * with fresh ledger timestamps so Bulwark starts GREEN and Pool A matches true market.
 * Skips slots whose on-chain price already matches AND whose timestamp is < 300s old
 * (leaving >= 600s headroom against max_age_s = 900).
 */
export async function resetAllMockFeeds(server, deployment, adminKp, log = console.log) {
  const feeds = [
    { name: "chaosFeed", id: deployment.contracts.chaosFeed },
    { name: "refFeed1", id: deployment.contracts.refFeed1 },
    { name: "refFeed2", id: deployment.contracts.refFeed2 },
  ];
  const pubkey = adminKp.publicKey();
  const nowS = Math.floor(Date.now() / 1000);
  const txs = [];
  let skipped = 0;

  for (const sym of Object.keys(TRUE_PRICES)) {
    const sacId = deployment.mockTokens[sym].sac;
    const price14 = TRUE_PRICES[sym].price14;
    let updatedAny = false;
    for (const f of feeds) {
      let otherFresh = false;
      let stellarFresh = false;
      try {
        const [o, s] = await Promise.all([
          simulateView(server, pubkey, f.id, "lastprice", assetOther(sym)),
          simulateView(server, pubkey, f.id, "lastprice", assetStellar(sacId)),
        ]);
        otherFresh = o && BigInt(o.price) === price14 && nowS - Number(o.timestamp) < 300;
        stellarFresh = s && BigInt(s.price) === price14 && nowS - Number(s.timestamp) < 300;
      } catch {
        otherFresh = false;
        stellarFresh = false;
      }
      if (otherFresh && stellarFresh) {
        skipped += 2;
        continue;
      }
      const adminScVal = Address.fromString(pubkey).toScVal();
      const priceScVal = i128ScVal(price14);
      let otherTx = null;
      let stellarTx = null;
      if (!otherFresh) {
        otherTx = (
          await submitContractCall(server, deployment, adminKp, f.id, "set_price", adminScVal, assetOther(sym), priceScVal)
        ).txHash;
      } else {
        skipped += 1;
      }
      if (!stellarFresh) {
        stellarTx = (
          await submitContractCall(server, deployment, adminKp, f.id, "set_price", adminScVal, assetStellar(sacId), priceScVal)
        ).txHash;
      } else {
        skipped += 1;
      }
      txs.push({ feed: f.name, asset: sym, priceUsd: TRUE_PRICES[sym].usd, otherTx, stellarTx });
      updatedAny = true;
    }
    log(
      updatedAny
        ? `  reset ${sym} -> $${TRUE_PRICES[sym].usd.toFixed(3)} (updated stale/changed slots)`
        : `  ${sym} already fresh at $${TRUE_PRICES[sym].usd.toFixed(3)} (skipped)`
    );
  }
  if (skipped > 0 && txs.length === 0) {
    log(`  (all ${skipped} feed slots already fresh at true prices)`);
  }
  return txs;
}

/**
 * Refresh ONLY the two reference feeds (ref_feed_1, ref_feed_2) to keep timestamps fresh.
 */
export async function refreshReferenceFeeds(server, deployment, adminKp, log = console.log) {
  const feeds = [
    { name: "refFeed1", id: deployment.contracts.refFeed1 },
    { name: "refFeed2", id: deployment.contracts.refFeed2 },
  ];
  const txs = [];
  for (const sym of Object.keys(TRUE_PRICES)) {
    const sacId = deployment.mockTokens[sym].sac;
    const price14 = TRUE_PRICES[sym].price14;
    for (const f of feeds) {
      const r = await setFeedPrice(server, deployment, adminKp, f.id, sym, sacId, price14);
      txs.push({ feed: f.name, asset: sym, priceUsd: TRUE_PRICES[sym].usd, ...r });
    }
  }
  log("  refreshed ref_feed_1 and ref_feed_2 to true prices");
  return txs;
}

/**
 * Load a Blend pool, its oracle view, and a user's estimated positions + Health Factor.
 */
export async function readPoolUserState(deployment, poolId, userPubkey) {
  const network = getBlendNetwork(deployment);
  const pool = await withRetry(() => PoolV2.load(network, poolId), { label: "PoolV2.load" });
  const oracle = await withRetry(() => pool.loadOracle(), { label: "pool.loadOracle" });
  const user = await withRetry(() => pool.loadUser(userPubkey), { label: "pool.loadUser" });
  const est = PositionsEstimate.build(pool, oracle, user.positions);
  const hf =
    est.totalEffectiveLiabilities === 0
      ? null
      : est.totalEffectiveCollateral / est.totalEffectiveLiabilities;

  const prices = {};
  const availableLiquidity = {};
  for (const [sym, info] of Object.entries(deployment.mockTokens)) {
    const res = pool.reserves.get(info.sac);
    const p = oracle.getPriceFloat(info.sac);
    prices[sym] = p ?? null;
    if (res) {
      const avail = res.totalSupplyFloat() - res.totalLiabilitiesFloat();
      availableLiquidity[sym] = Math.max(0, avail);
    }
  }

  const positions = {};
  for (const [sym, info] of Object.entries(deployment.mockTokens)) {
    const res = pool.reserves.get(info.sac);
    if (!res) continue;
    positions[sym] = {
      supply: user.getSupplyFloat(res),
      collateral: user.getCollateralFloat(res),
      liabilities: user.getLiabilitiesFloat(res),
    };
  }

  return {
    poolId,
    status: pool.metadata.status,
    oracleId: pool.metadata.oracle,
    prices,
    availableLiquidity,
    positions,
    totalSupplied: est.totalSupplied,
    totalBorrowed: est.totalBorrowed,
    totalEffectiveCollateral: est.totalEffectiveCollateral,
    totalEffectiveLiabilities: est.totalEffectiveLiabilities,
    borrowCap: est.borrowCap,
    borrowLimit: est.borrowLimit,
    healthFactor: hf,
  };
}

export async function readTokenBalance(server, pubkey, sacId, holder) {
  const val = await simulateView(
    server,
    pubkey,
    sacId,
    "balance",
    Address.fromString(holder).toScVal()
  );
  return BigInt(val);
}

export async function hasOpenLiquidationAuction(server, poolId, userPubkey) {
  try {
    const data = await simulateView(
      server,
      userPubkey,
      poolId,
      "get_auction",
      xdr.ScVal.scvU32(0),
      Address.fromString(userPubkey).toScVal()
    );
    return Boolean(data);
  } catch (err) {
    if (isRetryableError(err)) throw err;
    return false;
  }
}

export function writeResultJson(filename, data) {
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const outPath = path.join(RESULTS_DIR, filename);
  fs.writeFileSync(outPath, JSON.stringify(data, null, 2) + "\n");
  return outPath;
}

export async function sendClassicOp(horizon, keypair, op, passphrase = Networks.TESTNET) {
  const account = await withRetry(() => horizon.loadAccount(keypair.publicKey()), {
    label: "horizon.loadAccount",
  });
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: passphrase,
  })
    .addOperation(op)
    .setTimeout(60)
    .build();
  tx.sign(keypair);
  const expectedHash = tx.hash().toString("hex");
  try {
    return await horizon.submitTransaction(tx);
  } catch (err) {
    if (!isRetryableError(err)) throw err;
    // Check whether the transaction actually landed before failing.
    try {
      const existing = await withRetry(
        () => horizon.transactions().transaction(expectedHash).call(),
        { label: `horizon.getTransaction(${expectedHash.slice(0, 8)})`, maxAttempts: 3 }
      );
      if (existing && existing.successful === true) {
        return existing;
      }
      if (existing && existing.successful === false) {
        throw new Error(`Horizon transaction ${expectedHash} FAILED on-chain`);
      }
    } catch (lookupErr) {
      if (lookupErr.message?.includes("FAILED on-chain")) throw lookupErr;
    }
    throw err;
  }
}

export function getPoolIdForArg(deployment, poolArg) {
  const p = String(poolArg || "").toUpperCase();
  if (p === "A") return { key: "A", poolId: deployment.pools.A.id, oracle: "chaos_feed" };
  if (p === "B") return { key: "B", poolId: deployment.pools.B.id, oracle: "bulwark_oracle" };
  throw new Error(`Invalid pool argument "${poolArg}". Expected A or B.`);
}
