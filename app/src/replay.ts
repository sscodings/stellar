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
  oracleDiag?: { tierName: string };
  bobUsdcReceived?: number;
  trueCollateralUsd?: number;
  oraclePriceAfterSpike?: number | null;
  borrowCapAtSpike?: number;
  initialHealthFactor?: number | null;
  afterDropHealthFactor?: number | null;
  oraclePriceAfterDrop?: number | null;
  borrowAttempt?: { attemptedUsd: number; succeeded: boolean; txHash?: string; error?: string };
  normalBorrow?: { attemptedUsd: number; succeeded: boolean; txHash?: string; explorerUrl?: string; error?: string };
  auctionAttempt?: { succeeded: boolean; txHash?: string; error?: string };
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
  shieldId: string;
  owner: string;
  keeper: string;
  ranAt: string;
  verdict?: string;
  repaid: number;
  tip: number;
  hfInitial: number | null;
  hfBeforeDefend: number | null;
  hfAfterDefend: number | null;
  steps: ReplayStep[];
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

export { TIER_META, formatPrice14 };
