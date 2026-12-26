import { PoolV2, PositionsEstimate } from "@blend-capital/blend-sdk";
import { DEPLOYMENT, TIER_META, TierCode, formatPrice14, simulateViewRaw } from "./oracle";
import { Address, xdr } from "@stellar/stellar-sdk";

export interface PoolDeployment {
  id: string;
  name: string;
  label: string;
  oracle: string;
  status: number;
}

export interface ExtendedDeployment {
  identities?: {
    alice?: string;
    bob?: string;
    issuer?: string;
    lp?: string;
  };
  mockTokens?: Record<
    string,
    { code: string; issuer: string; sac: string; decimals: number; truePriceUsd: number }
  >;
  contracts: {
    bulwarkOracle: string;
    chaosFeed: string;
    reflector: string;
    redstoneMulti: string;
    refFeed1?: string;
    refFeed2?: string;
    shieldFactory?: string;
    shieldWasmHash?: string;
  };
  pools?: {
    A?: PoolDeployment;
    B?: PoolDeployment;
  };
}

export interface UserPositionSummary {
  collateralUsd: number;
  debtUsd: number;
  borrowCapUsd: number;
  healthFactor: number | null;
  assets: Record<string, { collateral: number; debt: number }>;
}

export interface LivePoolView {
  poolKey: "A" | "B";
  poolId: string;
  name: string;
  label: string;
  oracleId: string;
  oracleTier: TierCode | null;
  prices: Record<string, number | null>;
  availUsdc: number;
  alice: UserPositionSummary | null;
  bob: UserPositionSummary | null;
  oracleHalted: boolean;
  error: string | null;
}

export interface ReplayStep {
  ts?: string;
  label: string;
  txHash?: string;
  explorerUrl?: string;
  detail?: string;
}

export interface ReplayResultJson {
  scenario: "S1" | "S2" | "S3";
  name: string;
  pool: "A" | "B";
  poolId: string;
  oracle: string;
  ranAt: string;
  verdict: string;
  note?: string;
  lastprice?: number | null;
  oracleDiag?: {
    tier?: number;
    tierName: string;
    quotes?: Array<{
      sourceIndex: number;
      priceUsd: number;
      timestampS: number;
      status: number;
      statusName: string;
    }>;
  };
  bobUsdcReceived?: number;
  trueCollateralUsd?: number;
  oraclePriceAfterSpike?: number | null;
  borrowCapAtSpike?: number;
  initialHealthFactor?: number | null;
  afterDropHealthFactor?: number | null;
  oraclePriceAfterDrop?: number | null;
  borrowAttempt?: { attemptedUsd: number; succeeded: boolean; txHash?: string; explorerUrl?: string; error?: string };
  normalBorrow?: { attemptedUsd: number; succeeded: boolean; txHash?: string; explorerUrl?: string; error?: string };
  auctionAttempt?: { succeeded: boolean; txHash?: string; explorerUrl?: string; error?: string };
  steps: ReplayStep[];
}

export interface ReplayResultsBundle {
  s1A: ReplayResultJson | null;
  s1B: ReplayResultJson | null;
  s2A: ReplayResultJson | null;
  s2B: ReplayResultJson | null;
  s3B: ReplayResultJson | null;
}

export interface ShieldReserveSafety {
  reserveUsd: number;
  maxRepayAfterTipUsd: number;
  repayNeededFor30PctDropUsd: number;
  sufficientFor30PctDrop: boolean;
}

export interface ShieldResultJson {
  scenario: string;
  name: string;
  pool: string;
  poolId: string;
  oracle: string;
  factoryId?: string;
  shieldId: string;
  owner: string;
  keeper: string;
  ranAt: string;
  verdict?: string;
  repaid: number;
  tip: number;
  defendTx?: string;
  hfInitial: number | null;
  hfBeforeDefend: number | null;
  hfAfterDefend: number | null;
  dailyCap?: number;
  spentInWindow?: number;
  remainingCap?: number;
  windowResetsAt?: number;
  reserveAfter?: number;
  steps: ReplayStep[];
}

export interface FactoryShieldSummary {
  shieldId: string;
  owner: string;
  pool: string;
  triggerHf: number;
  targetHf: number;
  maxRepay: number;
  tipBps: number;
  dailyCap: number | null;
  spentInWindow: number | null;
  remainingCap: number | null;
  windowResetsAt: number | null;
  reserveUsd: number;
  paused: boolean;
  healthFactor: number | null;
  healthError: string | null;
}

export interface ReplayJobStatus {
  running: boolean;
  job: string | null;
  pool: string | null;
  logLines: string[];
  exitCode: number | null;
}

function assetStellar(contractId: string) {
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol("Stellar"),
    Address.fromString(contractId).toScVal(),
  ]);
}

export function getExtendedDeployment(): ExtendedDeployment {
  return DEPLOYMENT as unknown as ExtendedDeployment;
}

export async function fetchLivePoolView(poolKey: "A" | "B"): Promise<LivePoolView> {
  const dep = getExtendedDeployment();
  const poolMeta = dep.pools?.[poolKey];
  if (!poolMeta || !dep.mockTokens || !dep.identities?.alice || !dep.identities?.bob) {
    return {
      poolKey,
      poolId: poolMeta?.id || "",
      name: poolMeta?.name || `Pool ${poolKey}`,
      label: poolMeta?.label || "",
      oracleId: poolMeta?.oracle || "",
      oracleTier: null,
      prices: {},
      availUsdc: 0,
      alice: null,
      bob: null,
      oracleHalted: false,
      error: "Pools not deployed yet. Run scripts/deploy-step2.mjs.",
    };
  }

  const network = {
    rpc: DEPLOYMENT.rpcUrl,
    passphrase: DEPLOYMENT.networkPassphrase,
    opts: { allowHttp: true },
  };

  try {
    const pool = await PoolV2.load(network, poolMeta.id);
    const oracle = await pool.loadOracle();

    const prices: Record<string, number | null> = {};
    let oracleHalted = false;
    for (const sym of ["tUSTRY", "tUSDC", "tXLM"]) {
      const sac = dep.mockTokens[sym]?.sac;
      if (!sac) continue;
      const p = oracle.getPriceFloat(sac);
      prices[sym] = p ?? null;
      if (p === undefined) oracleHalted = true;
    }

    let oracleTier: TierCode | null = null;
    if (poolKey === "B" && dep.mockTokens.tUSTRY?.sac) {
      try {
        const tierUstry = Number(
          await simulateViewRaw(
            dep.contracts.bulwarkOracle,
            "tier",
            assetStellar(dep.mockTokens.tUSTRY.sac)
          )
        );
        const tierXlm = Number(
          await simulateViewRaw(
            dep.contracts.bulwarkOracle,
            "tier",
            assetStellar(dep.mockTokens.tXLM.sac)
          )
        );
        oracleTier = Math.max(tierUstry, tierXlm) as TierCode;
      } catch {
        oracleTier = null;
      }
    }

    const usdcRes = pool.reserves.get(dep.mockTokens.tUSDC.sac);
    const availUsdc = usdcRes
      ? Math.max(0, usdcRes.totalSupplyFloat() - usdcRes.totalLiabilitiesFloat())
      : 0;

    const loadUserSummary = async (pubkey: string): Promise<UserPositionSummary | null> => {
      const user = await pool.loadUser(pubkey);
      const assets: Record<string, { collateral: number; debt: number }> = {};
      for (const sym of ["tUSTRY", "tUSDC", "tXLM"]) {
        const res = pool.reserves.get(dep.mockTokens![sym].sac);
        if (!res) continue;
        assets[sym] = {
          collateral: user.getCollateralFloat(res),
          debt: user.getLiabilitiesFloat(res),
        };
      }
      if (oracleHalted) {
        return { collateralUsd: 0, debtUsd: 0, borrowCapUsd: 0, healthFactor: null, assets };
      }
      const est = PositionsEstimate.build(pool, oracle, user.positions);
      return {
        collateralUsd: est.totalSupplied,
        debtUsd: est.totalBorrowed,
        borrowCapUsd: est.borrowCap,
        healthFactor:
          est.totalEffectiveLiabilities === 0
            ? null
            : est.totalEffectiveCollateral / est.totalEffectiveLiabilities,
        assets,
      };
    };

    const [alice, bob] = await Promise.all([
      loadUserSummary(dep.identities.alice),
      loadUserSummary(dep.identities.bob),
    ]);

    return {
      poolKey,
      poolId: poolMeta.id,
      name: poolMeta.name,
      label: poolMeta.label,
      oracleId: poolMeta.oracle,
      oracleTier,
      prices,
      availUsdc,
      alice,
      bob,
      oracleHalted,
      error: null,
    };
  } catch (err) {
    return {
      poolKey,
      poolId: poolMeta.id,
      name: poolMeta.name,
      label: poolMeta.label,
      oracleId: poolMeta.oracle,
      oracleTier: null,
      prices: {},
      availUsdc: 0,
      alice: null,
      bob: null,
      oracleHalted: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function fetchShieldReserveSafety(
  shieldId: string,
  poolId: string
): Promise<ShieldReserveSafety | null> {
  try {
    const [reserveRaw, cfgRaw, pool] = await Promise.all([
      simulateViewRaw(shieldId, "get_reserve"),
      simulateViewRaw(shieldId, "get_config"),
      PoolV2.load(
        {
          rpc: DEPLOYMENT.rpcUrl,
          passphrase: DEPLOYMENT.networkPassphrase,
          opts: { allowHttp: true },
        },
        poolId
      ),
    ]);
    const oracle = await pool.loadOracle();
    const user = await pool.loadUser(shieldId);
    const est = PositionsEstimate.build(pool, oracle, user.positions);
    const reserveUsd = Number(BigInt(reserveRaw)) / 1e7;
    const tipBps = Number(cfgRaw?.tip_bps ?? 50);
    const maxRepayAfterTipUsd = reserveUsd * (10_000 / (10_000 + tipBps));
    const effCollAfter30Drop = est.totalEffectiveCollateral * 0.7;
    const repayNeededFor30PctDropUsd = Math.max(
      0,
      est.totalEffectiveLiabilities - effCollAfter30Drop
    );
    return {
      reserveUsd,
      maxRepayAfterTipUsd,
      repayNeededFor30PctDropUsd,
      sufficientFor30PctDrop:
        est.totalEffectiveLiabilities === 0 ||
        maxRepayAfterTipUsd >= repayNeededFor30PctDropUsd,
    };
  } catch {
    return null;
  }
}

export async function fetchFactoryShields(): Promise<FactoryShieldSummary[]> {
  const dep = getExtendedDeployment();
  const factoryId = dep.contracts.shieldFactory;
  if (!factoryId) return [];
  let addrs: string[] = [];
  try {
    const raw = await simulateViewRaw(factoryId, "shields");
    addrs = Array.isArray(raw) ? raw.map(String) : [];
  } catch {
    return [];
  }

  const out: FactoryShieldSummary[] = [];
  for (const shieldId of addrs) {
    try {
      const [cfg, reserveRaw, pausedRaw] = await Promise.all([
        simulateViewRaw(shieldId, "get_config"),
        simulateViewRaw(shieldId, "get_reserve"),
        simulateViewRaw(shieldId, "is_paused"),
      ]);
      let healthFactor: number | null = null;
      let healthError: string | null = null;
      try {
        const h = await simulateViewRaw(shieldId, "health");
        healthFactor = h !== null && h !== undefined ? Number(BigInt(h)) / 1e7 : null;
      } catch (err) {
        healthError = err instanceof Error ? err.message : String(err);
      }
      let spentInWindow: number | null = null;
      let remainingCap: number | null = null;
      let windowResetsAt: number | null = null;
      try {
        const [sp, rem, rst] = await Promise.all([
          simulateViewRaw(shieldId, "spent_in_window"),
          simulateViewRaw(shieldId, "remaining_cap"),
          simulateViewRaw(shieldId, "window_resets_at"),
        ]);
        spentInWindow = Number(BigInt(sp)) / 1e7;
        remainingCap = Number(BigInt(rem)) / 1e7;
        windowResetsAt = Number(rst);
      } catch {
        // Older Shield without cap views
      }
      out.push({
        shieldId,
        owner: String(cfg.owner),
        pool: String(cfg.pool),
        triggerHf: Number(BigInt(cfg.trigger_hf)) / 1e7,
        targetHf: Number(BigInt(cfg.target_hf)) / 1e7,
        maxRepay: Number(BigInt(cfg.max_repay)) / 1e7,
        tipBps: Number(cfg.tip_bps),
        dailyCap:
          cfg.daily_cap !== undefined ? Number(BigInt(cfg.daily_cap)) / 1e7 : null,
        spentInWindow,
        remainingCap,
        windowResetsAt,
        reserveUsd: Number(BigInt(reserveRaw)) / 1e7,
        paused: Boolean(pausedRaw),
        healthFactor,
        healthError,
      });
    } catch {
      // Skip unreadable entry
    }
  }
  return out;
}

export { TIER_META, formatPrice14 };
