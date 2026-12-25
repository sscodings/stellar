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
  dataId?: string;
  maxAgeS?: number;
  label: string;
  isDemoAttacker?: boolean;
}

export interface AssetDeployment {
  symbol: string;
  assetType?: "Other" | "Stellar";
  sac?: string;
  decimals: number;
  maxAgeS: number;
  bandOkBps: number;
  bandWarnBps: number;
  minAgree: number;
  isDemo?: boolean;
  sources: SourceDeployment[];
}

export interface Deployment {
  network: string;
  rpcUrl: string;
  networkPassphrase: string;
  explorerBase: string;
  deployedAt: string;
  admin: string;
  assets: {
    XLM: AssetDeployment;
  };
  oracleV2Assets?: Record<string, AssetDeployment>;
  contracts: {
    bulwarkOracle: string;
    bulwarkOracleV2?: string | null;
    chaosFeed: string;
    reflector: string;
    redstoneMulti: string;
    chainlinkProxy?: string;
    chainlinkBtcDataId?: string;
    shieldFactory?: string;
  };
  redDemoAsset: string;
}

export const DEPLOYMENT = deploymentJson as Deployment;

export type AssetKey = "BTC" | "BTCDEMO" | "XLM" | "REDTEST";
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
  maxAgeS: number;
  isDemoAttacker?: boolean;
}

export interface OracleSnapshot {
  assetKey: AssetKey;
  assetLabel: string;
  oracleId: string;
  oracleVersion: "v1" | "v2";
  isDemo: boolean;
  priceDecimals: number;
  configured: boolean;
  notDeployed?: boolean;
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
  const wholeFormatted = whole >= 1000n ? whole.toLocaleString("en-US") : whole.toString();
  return `${neg ? "-" : ""}${wholeFormatted}.${frac}`;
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
  nowS: number,
  bandOkBps: number,
  configured: boolean
): string {
  if (!configured) {
    return "Asset is not configured in this Bulwark Oracle instance.";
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
      `${stales.map((s) => `${s.name} stale (${formatAge(nowS - s.timestampS)} > ${formatAge(s.maxAgeS)})`).join(", ")}`
    );
  }
  if (unavail.length > 0) {
    extras.push(`${unavail.map((u) => u.name).join(", ")} unavailable`);
  }
  const base = `${used.length}/${quotes.length} sources agreeing within ±${(bandOkBps / 100).toFixed(1)}%`;
  return extras.length > 0 ? `${base} · ${extras.join(" · ")}` : base;
}

export async function fetchOracleSnapshot(assetKey: AssetKey): Promise<OracleSnapshot> {
  const oracleV2 = DEPLOYMENT.contracts.bulwarkOracleV2 || null;
  const oracleV1 = DEPLOYMENT.contracts.bulwarkOracle;
  const v2Meta = DEPLOYMENT.oracleV2Assets?.[assetKey];
  const isBtc = assetKey === "BTC" || assetKey === "BTCDEMO";
  const priceDecimals = isBtc ? 2 : 6;

  if (isBtc && !oracleV2) {
    const meta = v2Meta ?? DEPLOYMENT.assets.XLM;
    return {
      assetKey,
      assetLabel: assetKey === "BTCDEMO" ? "BTCDEMO (DEMO attack asset)" : "BTC/USD (3 real sources)",
      oracleId: "",
      oracleVersion: "v2",
      isDemo: assetKey === "BTCDEMO",
      priceDecimals,
      configured: false,
      notDeployed: true,
      lastprice: null,
      tier: 2,
      quotes: [],
      medianForDisplay: null,
      fetchedAtMs: Date.now(),
      reason: "Oracle v2 is not deployed yet in deployments/testnet.json. Run scripts/deploy-step5.mjs.",
      bandOkBps: meta.bandOkBps,
      bandWarnBps: meta.bandWarnBps,
      maxAgeS: meta.maxAgeS,
      minAgree: meta.minAgree,
    };
  }

  const useV2 = Boolean(oracleV2);
  const oracleId = useV2 ? oracleV2! : oracleV1;
  const oracleVersion: "v1" | "v2" = useV2 ? "v2" : "v1";
  const meta: AssetDeployment = useV2
    ? v2Meta ?? DEPLOYMENT.assets.XLM
    : assetKey === "REDTEST"
      ? DEPLOYMENT.oracleV2Assets?.REDTEST ?? DEPLOYMENT.assets.XLM
      : DEPLOYMENT.assets.XLM;

  const assetScVal =
    assetKey === "XLM"
      ? assetStellar(DEPLOYMENT.assets.XLM.sac!)
      : assetOther(assetKey === "REDTEST" ? DEPLOYMENT.redDemoAsset : assetKey);

  const assetLabel =
    assetKey === "BTC"
      ? "BTC/USD · 3 real sources (no mock)"
      : assetKey === "BTCDEMO"
        ? "BTCDEMO · 3 real + ChaosFeed attacker [DEMO]"
        : assetKey === "REDTEST"
          ? "REDTEST · 1-source RED demo"
          : useV2
            ? "XLM · 2 real sources (Reflector + RedStone)"
            : "XLM · Oracle v1 (Reflector + RedStone + ChaosFeed)";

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
    const srcMeta = meta.sources[idx];
    return {
      sourceIndex: idx,
      name: srcMeta?.name ?? `Source #${idx}`,
      label: srcMeta?.label ?? "Upstream feed",
      contract: srcMeta?.contract ?? oracleId,
      price14: BigInt(q.price_14 as string | number | bigint),
      timestampS: Number(q.timestamp_s),
      status: Number(q.status) as QuoteStatusCode,
      maxAgeS: srcMeta?.maxAgeS ?? meta.maxAgeS,
      isDemoAttacker: Boolean(srcMeta?.isDemoAttacker),
    };
  });

  const freshPrices = quotes
    .filter((q) => (q.status === 0 || q.status === 2) && q.price14 > 0n)
    .map((q) => q.price14);
  const medianForDisplay = lastprice?.price14 ?? medianOfBigInts(freshPrices);
  const nowS = Math.floor(Date.now() / 1000);

  return {
    assetKey,
    assetLabel,
    oracleId,
    oracleVersion,
    isDemo: Boolean(meta.isDemo),
    priceDecimals,
    configured,
    lastprice,
    tier,
    quotes,
    medianForDisplay,
    fetchedAtMs: Date.now(),
    reason: buildReason(tier, quotes, medianForDisplay, meta.minAgree, nowS, meta.bandOkBps, configured),
    bandOkBps: meta.bandOkBps,
    bandWarnBps: meta.bandWarnBps,
    maxAgeS: meta.maxAgeS,
    minAgree: meta.minAgree,
  };
}
