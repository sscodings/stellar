import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Networks,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import deploymentJson from "../../deployments/testnet.json";

export interface SourceDeployment {
  index: number;
  name: string;
  kind: number;
  contract: string;
  key: string;
  label: string;
}

export interface Deployment {
  network: string;
  rpcUrl: string;
  networkPassphrase: string;
  explorerBase: string;
  deployedAt: string;
  admin: string;
  assets: {
    XLM: {
      symbol: string;
      sac: string;
      decimals: number;
      maxAgeS: number;
      bandOkBps: number;
      bandWarnBps: number;
      minAgree: number;
      sources: SourceDeployment[];
    };
  };
  contracts: {
    bulwarkOracle: string;
    chaosFeed: string;
    reflector: string;
    redstoneMulti: string;
  };
  redDemoAsset: string;
}

export const DEPLOYMENT = deploymentJson as Deployment;

export type TierCode = 0 | 1 | 2;
export type QuoteStatusCode = 0 | 1 | 2 | 3;

export interface QuoteRow {
  sourceIndex: number;
  name: string;
  label: string;
  contract: string;
  price14: bigint;
  timestampS: number;
  status: QuoteStatusCode;
}

export interface OracleSnapshot {
  assetKey: "XLM" | "REDTEST";
  assetLabel: string;
  configured: boolean;
  lastprice: { price14: bigint; timestampS: number } | null;
  tier: TierCode;
  quotes: QuoteRow[];
  medianForDisplay: bigint | null;
  fetchedAtMs: number;
  reason: string;
  bandOkBps: number;
  bandWarnBps: number;
  maxAgeS: number;
  minAgree: number;
}

export const TIER_META: Record<TierCode, { label: string; cls: string; note: string }> = {
  0: { label: "GREEN", cls: "green", note: "All agreeing sources tight within band" },
  1: { label: "AMBER", cls: "amber", note: "Degraded consensus — outlier excluded or wide spread" },
  2: { label: "RED", cls: "red", note: "No price: pool halted" },
};

export const STATUS_LABEL: Record<QuoteStatusCode, string> = {
  0: "used",
  1: "stale",
  2: "outlier",
  3: "unavailable",
};

const rpcServer = new rpc.Server(DEPLOYMENT.rpcUrl);

function assetStellar(contractId: string) {
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol("Stellar"),
    Address.fromString(contractId).toScVal(),
  ]);
}

function assetOther(symbol: string) {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Other"), xdr.ScVal.scvSymbol(symbol)]);
}

export async function simulateViewRaw(
  contractId: string,
  method: string,
  ...args: xdr.ScVal[]
) {
  return simulateView(contractId, method, ...args);
}

async function simulateView(contractId: string, method: string, ...args: xdr.ScVal[]) {
  const acct = new Account(DEPLOYMENT.admin, "0");
  const tx = new TransactionBuilder(acct, {
    fee: BASE_FEE,
    networkPassphrase: DEPLOYMENT.networkPassphrase || Networks.TESTNET,
  })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await rpcServer.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`RPC simulation error (${method}): ${sim.error}`);
  }
  if (!sim.result) {
    throw new Error(`RPC simulation returned no result (${method})`);
  }
  return scValToNative(sim.result.retval);
}

export function formatPrice14(val: bigint, dp = 6): string {
  const scale = 10n ** 14n;
  const neg = val < 0n;
  const abs = neg ? -val : val;
  const whole = abs / scale;
  const frac = (abs % scale).toString().padStart(14, "0").slice(0, dp);
  return `${neg ? "-" : ""}${whole.toString()}.${frac}`;
}

export function formatAge(ageS: number): string {
  if (!Number.isFinite(ageS) || ageS < 0) return "0s";
  if (ageS < 60) return `${Math.round(ageS)}s`;
  const mins = Math.floor(ageS / 60);
  const secs = Math.round(ageS % 60);
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

export function formatPct(pct: number): string {
  const sign = pct >= 0 ? "+" : "";
  if (Math.abs(pct) >= 100) {
    return `${sign}${pct.toLocaleString("en-US", { maximumFractionDigits: 0 })}%`;
  }
  return `${sign}${pct.toFixed(2)}%`;
}

export function deviationPct(price14: bigint, reference14: bigint): number {
  if (reference14 <= 0n || price14 <= 0n) return 0;
  return (Number(price14 - reference14) / Number(reference14)) * 100;
}

function medianOfBigInts(values: bigint[]): bigint | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  const a = sorted[mid - 1];
  const b = sorted[mid];
  return a + (b - a) / 2n;
}

function buildReason(
  tier: TierCode,
  quotes: QuoteRow[],
  median: bigint | null,
  minAgree: number,
  maxAgeS: number,
  nowS: number,
  bandOkBps: number,
  configured: boolean
): string {
  if (!configured) {
    return "Asset is not configured in Bulwark Oracle.";
  }

  const outliers = quotes.filter((q) => q.status === 2);
  const stales = quotes.filter((q) => q.status === 1);
  const unavail = quotes.filter((q) => q.status === 3);
  const used = quotes.filter((q) => q.status === 0);

  if (tier === 2) {
    if (used.length < minAgree) {
      const parts: string[] = [];
      if (stales.length > 0) {
        parts.push(`${stales.map((s) => s.name).join(", ")} stale`);
      }
      if (outliers.length > 0) {
        parts.push(`${outliers.map((o) => o.name).join(", ")} excluded as outlier`);
      }
      if (unavail.length > 0) {
        parts.push(`${unavail.map((u) => u.name).join(", ")} unavailable`);
      }
      const detail = parts.length > 0 ? ` (${parts.join("; ")})` : "";
      return `Only ${used.length} agreeing fresh source${used.length === 1 ? "" : "s"} — fewer than ${minAgree} required${detail}.`;
    }
    return "Insufficient consensus to publish a safe price.";
  }

  if (outliers.length > 0 && median !== null) {
    const msgs = outliers.map((o) => {
      const pct = deviationPct(o.price14, median);
      return `${o.name} excluded: ${formatPct(pct)} from median`;
    });
    if (stales.length > 0) {
      msgs.push(`${stales.map((s) => s.name).join(", ")} stale`);
    }
    return msgs.join(" · ");
  }

  if (tier === 1) {
    const suffix =
      stales.length > 0
        ? ` · ${stales.map((s) => `${s.name} stale (${formatAge(nowS - s.timestampS)})`).join(", ")}`
        : "";
    return `${used.length} agreeing sources exceed the ±${(bandOkBps / 100).toFixed(1)}% GREEN band${suffix}.`;
  }

  const extras: string[] = [];
  if (stales.length > 0) {
    extras.push(
      `${stales.map((s) => `${s.name} stale (${formatAge(nowS - s.timestampS)} > ${formatAge(maxAgeS)})`).join(", ")}`
    );
  }
  if (unavail.length > 0) {
    extras.push(`${unavail.map((u) => u.name).join(", ")} unavailable`);
  }
  const base = `${used.length}/${quotes.length} sources agreeing within ±${(bandOkBps / 100).toFixed(1)}%`;
  return extras.length > 0 ? `${base} · ${extras.join(" · ")}` : base;
}

export async function fetchOracleSnapshot(
  assetKey: "XLM" | "REDTEST"
): Promise<OracleSnapshot> {
  const xlm = DEPLOYMENT.assets.XLM;
  const isRed = assetKey === "REDTEST";
  const assetScVal = isRed ? assetOther(DEPLOYMENT.redDemoAsset) : assetStellar(xlm.sac);
  const oracleId = DEPLOYMENT.contracts.bulwarkOracle;

  const [lastpriceRaw, tierRaw, quotesRaw, cfgRaw] = await Promise.all([
    simulateView(oracleId, "lastprice", assetScVal),
    simulateView(oracleId, "tier", assetScVal),
    simulateView(oracleId, "quotes", assetScVal),
    simulateView(oracleId, "get_asset", assetScVal),
  ]);

  const configured = cfgRaw !== null && cfgRaw !== undefined;
  const tier = Number(tierRaw) as TierCode;
  const lastprice = lastpriceRaw
    ? {
        price14: BigInt(lastpriceRaw.price),
        timestampS: Number(lastpriceRaw.timestamp),
      }
    : null;

  const quotes: QuoteRow[] = ((quotesRaw as Array<Record<string, unknown>>) || []).map((q) => {
    const idx = Number(q.source_index);
    if (isRed) {
      const meta =
        idx === 0
          ? { name: "Reflector", label: "CEX/DEX SEP-40", contract: DEPLOYMENT.contracts.reflector }
          : {
              name: "ChaosFeed (REDTEST)",
              label: "Unset stand-in feed",
              contract: DEPLOYMENT.contracts.chaosFeed,
            };
      return {
        sourceIndex: idx,
        ...meta,
        price14: BigInt(q.price_14 as string | number | bigint),
        timestampS: Number(q.timestamp_s),
        status: Number(q.status) as QuoteStatusCode,
      };
    }
    const meta = xlm.sources[idx] ?? {
      index: idx,
      name: `Source #${idx}`,
      label: "Upstream feed",
      contract: oracleId,
    };
    return {
      sourceIndex: idx,
      name: meta.name,
      label: meta.label,
      contract: meta.contract,
      price14: BigInt(q.price_14 as string | number | bigint),
      timestampS: Number(q.timestamp_s),
      status: Number(q.status) as QuoteStatusCode,
    };
  });

  const freshPrices = quotes
    .filter((q) => (q.status === 0 || q.status === 2) && q.price14 > 0n)
    .map((q) => q.price14);
  const medianForDisplay = lastprice?.price14 ?? medianOfBigInts(freshPrices);
  const nowS = Math.floor(Date.now() / 1000);

  return {
    assetKey,
    assetLabel: isRed ? `REDTEST (Other:REDTEST)` : `XLM (Stellar SAC)`,
    configured,
    lastprice,
    tier,
    quotes,
    medianForDisplay,
    fetchedAtMs: Date.now(),
    reason: buildReason(
      tier,
      quotes,
      medianForDisplay,
      xlm.minAgree,
      xlm.maxAgeS,
      nowS,
      xlm.bandOkBps,
      configured
    ),
    bandOkBps: xlm.bandOkBps,
    bandWarnBps: xlm.bandWarnBps,
    maxAgeS: xlm.maxAgeS,
    minAgree: xlm.minAgree,
  };
}
