import { useCallback, useEffect, useRef, useState } from "react";
import {
  AssetKey,
  DEPLOYMENT,
  OracleSnapshot,
  STATUS_LABEL,
  TIER_META,
  TierCode,
  deviationPct,
  fetchOracleSnapshot,
  formatAge,
  formatPct,
  formatPrice14,
} from "./oracle";
import { PriceBand } from "./components/PriceBand";
import { ExploitReplay } from "./components/ExploitReplay";
import { ShieldTab } from "./components/ShieldTab";
import { NetworkBackground } from "./components/NetworkBackground";
import { TopBar } from "./components/TopBar";
import { DashboardIntro } from "./components/DashboardIntro";
import { ActivityItem, ActivityStrip } from "./components/ActivityStrip";
import { ExecutionTunnel } from "./components/ExecutionTunnel";
import { GuidedTour } from "./components/GuidedTour";
import { BUNDLED_RESULTS, BUNDLED_SHIELD } from "./bundledResults";
import { getExtendedDeployment } from "./replay";

const POLL_INTERVAL_MS = 5000;
const HISTORY_LIMIT = 30;
const CHAOS_SERVER_URL =
  import.meta.env.VITE_CHAOS_SERVER_URL || "http://127.0.0.1:8787";

type ChaosAction = "spike" | "drop" | "stale" | "reset";

interface HistoryEntry {
  tsMs: number;
  tier: TierCode;
  priceStr: string;
}

interface TxFeedback {
  state: "pending" | "confirmed" | "error";
  action: ChaosAction;
  message: string;
  txHash?: string;
  explorerUrl?: string;
}

function shortId(id: string): string {
  if (id.length <= 12) return id;
  return `${id.slice(0, 5)}…${id.slice(-5)}`;
}

export default function App() {
  const [mainView, setMainView] = useState<"oracle" | "replay" | "shield">("oracle");
  const hasV2 = Boolean(DEPLOYMENT.contracts.bulwarkOracleV2);
  const [assetKey, setAssetKey] = useState<AssetKey>(() =>
    DEPLOYMENT.contracts.bulwarkOracleV2 ? "BTC" : "XLM"
  );
  const [showEdgeCase, setShowEdgeCase] = useState(false);
  const [showLiveAsTunnel, setShowLiveAsTunnel] = useState(false);
  const [tourOpen, setTourOpen] = useState(false);
  const [tourStep, setTourStep] = useState(0);
  const [tunnelPlayTrigger, setTunnelPlayTrigger] = useState(0);
  const [liveActivity, setLiveActivity] = useState<ActivityItem[]>([]);
  const lastTierByAssetRef = useRef<Partial<Record<AssetKey, TierCode>>>({});
  const [snapshot, setSnapshot] = useState<OracleSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [tickNowS, setTickNowS] = useState(() => Math.floor(Date.now() / 1000));
  const [serverOnline, setServerOnline] = useState<boolean | null>(null);
  const [txFeedback, setTxFeedback] = useState<TxFeedback | null>(null);
  const mountedRef = useRef(true);

  const load = useCallback(
    async (key: AssetKey) => {
      try {
        const snap = await fetchOracleSnapshot(key);
        if (!mountedRef.current) return;
        const prevTier = lastTierByAssetRef.current[key];
        if (prevTier !== undefined && prevTier !== snap.tier) {
          const item: ActivityItem = {
            id: `tier-${key}-${snap.fetchedAtMs}`,
            kind: "Live",
            tsIso: new Date(snap.fetchedAtMs).toISOString(),
            summary: `${key} tier changed ${TIER_META[prevTier].label} → ${TIER_META[snap.tier].label}`,
          };
          setLiveActivity((prev) => [item, ...prev].slice(0, 5));
        }
        lastTierByAssetRef.current[key] = snap.tier;
        setSnapshot(snap);
        setError(null);
        setLoading(false);
        const trackHistory = DEPLOYMENT.contracts.bulwarkOracleV2
          ? key === "BTC" || key === "BTCDEMO"
          : key === "XLM";
        if (trackHistory) {
          setHistory((prev) => {
            const entry: HistoryEntry = {
              tsMs: snap.fetchedAtMs,
              tier: snap.tier,
              priceStr: snap.lastprice
                ? `$${formatPrice14(snap.lastprice.price14, snap.priceDecimals)}`
                : "None",
            };
            return [...prev.slice(-(HISTORY_LIMIT - 1)), entry];
          });
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      }
    },
    []
  );

  const checkServer = useCallback(async () => {
    try {
      const res = await fetch(`${CHAOS_SERVER_URL}/health`, {
        method: "GET",
        signal: AbortSignal.timeout(2000),
      });
      if (mountedRef.current) setServerOnline(res.ok);
    } catch {
      if (mountedRef.current) setServerOnline(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setLoading(true);
    load(assetKey);
    const id = window.setInterval(() => load(assetKey), POLL_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [assetKey, load]);

  useEffect(() => {
    checkServer();
    const id = window.setInterval(checkServer, 10000);
    return () => window.clearInterval(id);
  }, [checkServer]);

  useEffect(() => {
    const id = window.setInterval(
      () => setTickNowS(Math.floor(Date.now() / 1000)),
      1000
    );
    return () => window.clearInterval(id);
  }, []);

  async function triggerChaos(action: ChaosAction) {
    setTxFeedback({
      state: "pending",
      action,
      message: `Submitting ${action} transaction via local keeper server…`,
    });
    try {
      const payload =
        action === "spike"
          ? { factor: 100, asset: "BTCDEMO" }
          : action === "drop"
            ? { percent: 45, asset: "BTCDEMO" }
            : { asset: "BTCDEMO" };
      const res = await fetch(`${CHAOS_SERVER_URL}/chaos/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      setTxFeedback({
        state: "confirmed",
        action,
        message:
          action === "stale"
            ? "ChaosFeed (BTCDEMO) timestamp pushed 1 hour back (stale)."
            : action === "reset"
              ? `ChaosFeed (BTCDEMO) reset to live BTC consensus ($${data.priceUsd}).`
              : `ChaosFeed (BTCDEMO) updated to $${data.priceUsd}.`,
        txHash: data.txHash,
        explorerUrl: data.explorerUrl,
      });
      setLiveActivity((prev) =>
        [
          {
            id: `chaos-${action}-${Date.now()}`,
            kind: "Live" as const,
            tsIso: new Date().toISOString(),
            summary: `Triggered ${action} on ChaosFeed`,
            txHash: data.txHash,
            explorerUrl: data.explorerUrl,
          },
          ...prev,
        ].slice(0, 5)
      );
      setAssetKey("BTCDEMO");
      await load("BTCDEMO");
    } catch (err) {
      setTxFeedback({
        state: "error",
        action,
        message: err instanceof Error ? err.message : String(err),
      });
      checkServer();
    }
  }

  const tierMeta = snapshot ? TIER_META[snapshot.tier] : TIER_META[2];
  const explorerContract = (id: string) =>
    `${DEPLOYMENT.explorerBase}/contract/${id}`;
  const isPending = txFeedback?.state === "pending";

  const extDep = getExtendedDeployment();
  const contractLinks = [
    ...(DEPLOYMENT.contracts.bulwarkOracleV2
      ? [{ label: "Oracle v2 (Live BTC/XLM)", id: DEPLOYMENT.contracts.bulwarkOracleV2 }]
      : []),
    { label: "Oracle v1 (Pools A/B)", id: DEPLOYMENT.contracts.bulwarkOracle },
    { label: "Reflector", id: DEPLOYMENT.contracts.reflector },
    { label: "RedStone", id: DEPLOYMENT.contracts.redstoneMulti },
    ...(DEPLOYMENT.contracts.chainlinkProxy
      ? [
          {
            label: hasV2
              ? "Chainlink Proxy"
              : "Chainlink Proxy (not used by Oracle v1)",
            id: DEPLOYMENT.contracts.chainlinkProxy,
          },
        ]
      : []),
    { label: "ChaosFeed (DEMO stand-in)", id: DEPLOYMENT.contracts.chaosFeed },
    ...(extDep.contracts.refFeed1
      ? [{ label: "ref_feed_1 (DEMO stand-in)", id: extDep.contracts.refFeed1 }]
      : []),
    ...(extDep.contracts.refFeed2
      ? [{ label: "ref_feed_2 (DEMO stand-in)", id: extDep.contracts.refFeed2 }]
      : []),
    ...(DEPLOYMENT.contracts.shieldFactory
      ? [{ label: "ShieldFactory", id: DEPLOYMENT.contracts.shieldFactory }]
      : []),
    ...(extDep.pools?.A?.id
      ? [{ label: "Pool A (Stock)", id: extDep.pools.A.id }]
      : []),
    ...(extDep.pools?.B?.id
      ? [{ label: "Pool B (Bulwark)", id: extDep.pools.B.id }]
      : []),
  ];

  const savedActivity: ActivityItem[] = [];
  if (BUNDLED_SHIELD?.defendTx || BUNDLED_SHIELD?.steps?.find((s) => s.label === "defend" && s.txHash)) {
    const defendStep = BUNDLED_SHIELD.steps.find((s) => s.label === "defend" && s.txHash);
    const txHash = defendStep?.txHash ?? BUNDLED_SHIELD.defendTx;
    savedActivity.push({
      id: `saved-s4-${BUNDLED_SHIELD.ranAt}`,
      kind: "Saved testnet run",
      tsIso: BUNDLED_SHIELD.ranAt,
      summary: `S4 Shield defend: repaid $${BUNDLED_SHIELD.repaid.toFixed(2)} tUSDC (tip $${BUNDLED_SHIELD.tip.toFixed(2)})`,
      txHash,
      explorerUrl: defendStep?.explorerUrl ?? (txHash ? `${DEPLOYMENT.explorerBase}/tx/${txHash}` : undefined),
    });
  }
  if (BUNDLED_RESULTS.s1A?.borrowAttempt?.txHash) {
    savedActivity.push({
      id: `saved-s1a-${BUNDLED_RESULTS.s1A.ranAt}`,
      kind: "Saved testnet run",
      tsIso: BUNDLED_RESULTS.s1A.ranAt,
      summary: `S1 Pool A drained $${BUNDLED_RESULTS.s1A.bobUsdcReceived?.toLocaleString("en-US", { maximumFractionDigits: 2 })} tUSDC`,
      txHash: BUNDLED_RESULTS.s1A.borrowAttempt.txHash,
      explorerUrl: BUNDLED_RESULTS.s1A.borrowAttempt.explorerUrl,
    });
  }
  if (BUNDLED_RESULTS.s1B?.normalBorrow?.txHash) {
    savedActivity.push({
      id: `saved-s1b-${BUNDLED_RESULTS.s1B.ranAt}`,
      kind: "Saved testnet run",
      tsIso: BUNDLED_RESULTS.s1B.ranAt,
      summary: `S1 Pool B blocked oversized borrow; $${BUNDLED_RESULTS.s1B.normalBorrow.attemptedUsd.toLocaleString("en-US")} legit borrow OK`,
      txHash: BUNDLED_RESULTS.s1B.normalBorrow.txHash,
      explorerUrl: BUNDLED_RESULTS.s1B.normalBorrow.explorerUrl,
    });
  }
  if (BUNDLED_RESULTS.s2A?.auctionAttempt?.txHash) {
    savedActivity.push({
      id: `saved-s2a-${BUNDLED_RESULTS.s2A.ranAt}`,
      kind: "Saved testnet run",
      tsIso: BUNDLED_RESULTS.s2A.ranAt,
      summary: `S2 Pool A opened 50% liquidation auction (HF ${BUNDLED_RESULTS.s2A.afterDropHealthFactor?.toFixed(2)})`,
      txHash: BUNDLED_RESULTS.s2A.auctionAttempt.txHash,
      explorerUrl: BUNDLED_RESULTS.s2A.auctionAttempt.explorerUrl,
    });
  }
  savedActivity.sort((a, b) => Date.parse(b.tsIso) - Date.parse(a.tsIso));
  const activityItems = [...liveActivity, ...savedActivity].slice(0, 5);

  const showAttackControls = hasV2 && assetKey === "BTCDEMO";
  const tabTitle =
    mainView === "oracle"
      ? "Live price"
      : mainView === "replay"
        ? "Attack replay"
        : "Auto-repay shield";

  return (
    <div className="page-layer">
      <NetworkBackground interactive={false} dimmed={true} />
      <TopBar
        mode="dashboard"
        activeTab={mainView}
        onSelectTab={setMainView}
        onRefresh={() => load(assetKey)}
        refreshDisabled={loading}
        onStartTour={() => {
          setTourStep(0);
          setTourOpen(true);
        }}
      />
      <div className="shell">
        <div className="dash-header">
          <h1 className="dash-title">
            Bulwark
            <span className="dash-title-sep">/</span>
            <span className="dash-title-tab">{tabTitle}</span>
          </h1>
          <div className="refresh-meta">
            <span className="pulse-dot" />
            <span>
              {snapshot
                ? `Updated ${new Date(snapshot.fetchedAtMs).toLocaleTimeString()}`
                : "Connecting…"}
            </span>
          </div>
        </div>

        <DashboardIntro
          onSeeAttackBlocked={() => {
            setMainView("replay");
            setTunnelPlayTrigger((n) => n + 1);
          }}
        />

        <ActivityStrip items={activityItems} />

      <main className="content">
        <div className="view-toggle" role="tablist" aria-label="Dashboard view">
          <button
            role="tab"
            aria-selected={mainView === "oracle"}
            className={mainView === "oracle" ? "tab active" : "tab"}
            onClick={() => setMainView("oracle")}
          >
            Live price
          </button>
          <button
            role="tab"
            aria-selected={mainView === "replay"}
            className={mainView === "replay" ? "tab active" : "tab"}
            onClick={() => setMainView("replay")}
          >
            Attack replay
          </button>
          <button
            role="tab"
            aria-selected={mainView === "shield"}
            className={mainView === "shield" ? "tab active" : "tab"}
            onClick={() => setMainView("shield")}
          >
            Auto-repay shield
          </button>
        </div>

        {mainView === "oracle" && (
          <div>
            <div className="asset-pills" role="group" aria-label="Oracle asset selector">
              {(
                [
                  ...(hasV2
                    ? ([
                        ["BTC", "BTC · 3 real sources"],
                        ["BTCDEMO", "BTCDEMO · live attack demo"],
                      ] as const)
                    : []),
                  ["XLM", hasV2 ? "XLM · 2 real sources" : "XLM · Oracle v1"],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  className={assetKey === key ? "pill active" : "pill"}
                  onClick={() => setAssetKey(key)}
                >
                  {label}
                </button>
              ))}
              <button
                type="button"
                className={showEdgeCase || assetKey === "REDTEST" ? "pill active" : "pill"}
                onClick={() => {
                  const next = !showEdgeCase;
                  setShowEdgeCase(next);
                  if (next) {
                    setAssetKey("REDTEST");
                  } else if (assetKey === "REDTEST") {
                    setAssetKey(hasV2 ? "BTC" : "XLM");
                  }
                }}
              >
                Edge cases
              </button>
            </div>
            {(showEdgeCase || assetKey === "REDTEST") && (
              <div className="edge-box">
                <span>
                  <strong>REDTEST:</strong> pairs Reflector XLM with an unset
                  ChaosFeed and <code>min_agree = 2</code>, forcing Bulwark to
                  fail closed (<code>RED</code> / <code>None</code>) when quorum
                  is lost.
                </span>
                {assetKey !== "REDTEST" && (
                  <button
                    type="button"
                    className="btn-ghost small"
                    onClick={() => setAssetKey("REDTEST")}
                  >
                    Inspect REDTEST
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {mainView === "replay" ? (
          <ExploitReplay autoPlayTunnelTrigger={tunnelPlayTrigger} />
        ) : mainView === "shield" ? (
          <ShieldTab />
        ) : (
          <>

        {error && (
          <div className="alert-error" role="alert">
            <strong>Soroban RPC error:</strong> {error}
            <button className="btn-ghost small" onClick={() => load(assetKey)}>
              Retry
            </button>
          </div>
        )}

        {loading && !snapshot ? (
          <div className="card skeleton-card">
            <div className="skeleton line-lg" />
            <div className="skeleton line-md" />
            <div className="skeleton line-sm" />
          </div>
        ) : snapshot && !snapshot.configured ? (
          <div className="card empty-state">
            <h2>{snapshot.notDeployed ? "Oracle v2 not deployed yet" : "Asset not configured"}</h2>
            <p>
              {snapshot.notDeployed ? (
                <>
                  Run <code>node scripts/deploy-step5.mjs</code> with <code>stellar</code> CLI and
                  testnet signer keys to deploy Bulwark Oracle v2 and register{" "}
                  <code>{snapshot.assetKey}</code>. Switch to <code>XLM</code> or{" "}
                  <code>REDTEST</code> to read Oracle v1 live.
                </>
              ) : (
                <>
                  <code>{snapshot.assetLabel}</code> has no configuration stored on Bulwark Oracle{" "}
                  {snapshot.oracleVersion}.
                </>
              )}
            </p>
          </div>
        ) : (
          snapshot && (
            <>
              <section id="tour-live-price" className={`card hero-card tier-border-${tierMeta.cls}`}>
                <div className="hero-top">
                  <div>
                    <div className="eyebrow">
                      {snapshot.assetLabel} · 14 decimals · SEP-40 ·{" "}
                      <span className="oracle-tag">
                        Oracle {snapshot.oracleVersion} ({shortId(snapshot.oracleId)})
                      </span>
                    </div>
                    <div className="hero-price-row">
                      {snapshot.lastprice ? (
                        <span className="hero-price">
                          ${formatPrice14(snapshot.lastprice.price14, snapshot.priceDecimals)}
                        </span>
                      ) : (
                        <span className="hero-price halted">No price: pool halted</span>
                      )}
                    </div>
                  </div>

                  <div className={`tier-badge tier-${tierMeta.cls}`}>
                    <span className="tier-dot" />
                    <div>
                      <div className="tier-title">{tierMeta.label}</div>
                      <div className="tier-sub">{tierMeta.note}</div>
                    </div>
                  </div>
                </div>

                <p className="hero-reason">{snapshot.reason}</p>

                <div className="hero-stats">
                  <div>
                    <span className="stat-label">
                      {snapshot.oracleVersion === "v1"
                        ? "Newest agreeing timestamp"
                        : "Oldest agreeing timestamp"}
                    </span>
                    <span className="stat-value">
                      {snapshot.lastprice
                        ? `${formatAge(tickNowS - snapshot.lastprice.timestampS)} ago`
                        : "—"}
                    </span>
                  </div>
                  <div>
                    <span className="stat-label">Agreeing / required</span>
                    <span className="stat-value">
                      {snapshot.quotes.filter((q) => q.status === 0).length} /{" "}
                      {snapshot.minAgree} min
                    </span>
                  </div>
                  <div>
                    <span className="stat-label">Bands (ok / warn)</span>
                    <span className="stat-value">
                      ±{(snapshot.bandOkBps / 100).toFixed(1)}% / ±
                      {(snapshot.bandWarnBps / 100).toFixed(1)}%
                    </span>
                  </div>
                  <div>
                    <span className="stat-label">Max age</span>
                    <span className="stat-value">{formatAge(snapshot.maxAgeS)}</span>
                  </div>
                </div>
              </section>

              <section className="card">
                <div className="card-head">
                  <h2>Price Band &amp; Outlier View</h2>
                  <span className="card-hint">
                    Dots relative to the fresh-source median
                  </span>
                </div>
                <PriceBand
                  quotes={snapshot.quotes}
                  median14={snapshot.medianForDisplay}
                  bandOkBps={snapshot.bandOkBps}
                  bandWarnBps={snapshot.bandWarnBps}
                  priceDecimals={snapshot.priceDecimals}
                />
              </section>

              {showLiveAsTunnel ? (
                <div>
                  <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 8 }}>
                    <button
                      type="button"
                      className="btn-ghost small"
                      onClick={() => setShowLiveAsTunnel(false)}
                    >
                      Show as source checks
                    </button>
                  </div>
                  <ExecutionTunnel mode="live" liveSnapshot={snapshot} />
                </div>
              ) : (
              <section className="card">
                <div className="card-head">
                  <h2>Source Pipeline</h2>
                  <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                    <span className="card-hint">
                      Each source passes through read, freshness, outlier, and quorum checks
                    </span>
                    <button
                      type="button"
                      className="btn-ghost small"
                      onClick={() => setShowLiveAsTunnel(true)}
                    >
                      Show as tunnel
                    </button>
                  </div>
                </div>
                <div className="pipeline-list">
                  {snapshot.quotes.map((q) => {
                    const statusText = STATUS_LABEL[q.status];
                    const hasPrice = q.price14 > 0n;
                    const ageStr =
                      q.timestampS > 0
                        ? formatAge(tickNowS - q.timestampS)
                        : "—";
                    const devStr =
                      q.status === 1
                        ? "not counted"
                        : hasPrice && snapshot.medianForDisplay
                          ? formatPct(
                              deviationPct(q.price14, snapshot.medianForDisplay)
                            )
                          : "—";
                    const agreeingCount = snapshot.quotes.filter(
                      (x) => x.status === 0
                    ).length;
                    const quorumMet = agreeingCount >= snapshot.minAgree;

                    const readFail = q.status === 3 || !hasPrice;
                    const freshFail = !readFail && q.status === 1;
                    const outlierFail = !readFail && !freshFail && q.status === 2;
                    const quorumFail =
                      !readFail && !freshFail && !outlierFail && !quorumMet;

                    return (
                      <div
                        key={q.sourceIndex}
                        className={`pipeline-row ${
                          q.status !== 0 || !quorumMet ? "pipeline-row-stopped" : ""
                        }`}
                      >
                        <div className="pipeline-head">
                          <div className="pipeline-title">
                            <a
                              href={explorerContract(q.contract)}
                              target="_blank"
                              rel="noreferrer"
                              className="src-name"
                            >
                              {q.sourceIndex + 1}. {q.name}
                            </a>
                            {q.isDemoAttacker && (
                              <span className="demo-badge">DEMO attacker</span>
                            )}
                            <span className="src-label">{q.label}</span>
                          </div>
                          <div className="pipeline-meta mono">
                            <span>
                              {hasPrice
                                ? `$${formatPrice14(q.price14, snapshot.priceDecimals)}`
                                : "No quote"}
                            </span>
                            <span>dev: {devStr}</span>
                            <span className={`status-chip status-${statusText}`}>
                              {statusText}
                            </span>
                          </div>
                        </div>

                        <div className="pipeline-steps">
                          <div
                            className={`pipe-step ${
                              readFail ? "pipe-step-fail" : "pipe-step-pass"
                            }`}
                          >
                            <span className="pipe-step-name">1. Read</span>
                            <span className="pipe-step-val">
                              {readFail ? "Stopped: no quote returned" : "OK"}
                            </span>
                          </div>

                          <div
                            className={`pipe-step ${
                              readFail
                                ? "pipe-step-skip"
                                : freshFail
                                  ? "pipe-step-fail"
                                  : "pipe-step-pass"
                            }`}
                          >
                            <span className="pipe-step-name">2. Freshness</span>
                            <span className="pipe-step-val">
                              {readFail
                                ? "—"
                                : freshFail
                                  ? `Stopped: ${ageStr} > ${formatAge(q.maxAgeS)}`
                                  : `OK (${ageStr})`}
                            </span>
                          </div>

                          <div
                            className={`pipe-step ${
                              readFail || freshFail
                                ? "pipe-step-skip"
                                : outlierFail
                                  ? "pipe-step-fail"
                                  : "pipe-step-pass"
                            }`}
                          >
                            <span className="pipe-step-name">3. Outlier</span>
                            <span className="pipe-step-val">
                              {readFail || freshFail
                                ? "—"
                                : outlierFail
                                  ? `Stopped: ${devStr} > ±${(snapshot.bandWarnBps / 100).toFixed(1)}%`
                                  : `In band (${devStr})`}
                            </span>
                          </div>

                          <div
                            className={`pipe-step ${
                              readFail || freshFail || outlierFail
                                ? "pipe-step-skip"
                                : quorumFail
                                  ? "pipe-step-fail"
                                  : "pipe-step-pass"
                            }`}
                          >
                            <span className="pipe-step-name">4. Quorum</span>
                            <span className="pipe-step-val">
                              {readFail || freshFail || outlierFail
                                ? "—"
                                : quorumFail
                                  ? `Stopped: ${agreeingCount} < ${snapshot.minAgree}`
                                  : `OK (${agreeingCount}/${snapshot.minAgree})`}
                            </span>
                          </div>

                          <div
                            className={`pipe-step ${
                              q.status === 0 && quorumMet
                                ? "pipe-step-pass"
                                : "pipe-step-fail"
                            }`}
                          >
                            <span className="pipe-step-name">5. Result</span>
                            <span className="pipe-step-val">
                              {readFail
                                ? "Ignored"
                                : freshFail
                                  ? "Not counted"
                                  : outlierFail
                                    ? "Excluded"
                                    : quorumFail
                                      ? "Halted (RED)"
                                      : "Used in median"}
                            </span>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
              )}

              <section className="grid-2">
                {showAttackControls ? (
                <div id="tour-attack-demo" className="card attack-card">
                  <div className="card-head">
                    <div>
                      <h2>Demo attack on BTCDEMO (ChaosFeed attacker)</h2>
                      <p className="card-hint">
                        Manipulates the 4th <code>DEMO attacker</code> source on{" "}
                        <code>BTCDEMO</code>; real <code>BTC</code> has no mock source. Signed
                        locally by <code>keeper/server.mjs</code>.
                      </p>
                    </div>
                    <span
                      className={
                        serverOnline
                          ? "server-pill online"
                          : serverOnline === false
                            ? "server-pill offline"
                            : "server-pill"
                      }
                    >
                      {serverOnline
                        ? "Keeper ready"
                        : serverOnline === false
                          ? "Keeper offline"
                          : "Checking…"}
                    </span>
                  </div>

                  {serverOnline === true ? (
                    <div className="attack-buttons">
                      <button
                        className="btn-attack danger"
                        disabled={isPending}
                        onClick={() => triggerChaos("spike")}
                      >
                        Spike ×100
                        <span>Replay YieldBlox</span>
                      </button>
                      <button
                        className="btn-attack warn"
                        disabled={isPending}
                        onClick={() => triggerChaos("drop")}
                      >
                        Drop −45%
                        <span>Mirror crash</span>
                      </button>
                      <button
                        className="btn-attack muted"
                        disabled={isPending}
                        onClick={() => triggerChaos("stale")}
                      >
                        Make stale
                        <span>Set age 1h</span>
                      </button>
                      <button
                        className="btn-attack safe"
                        disabled={isPending}
                        onClick={() => triggerChaos("reset")}
                      >
                        Reset to live
                        <span>Match BTC consensus</span>
                      </button>
                    </div>
                  ) : (
                    <div className="hint-box">
                      Keeper server offline.{" "}
                      <button
                        type="button"
                        className="btn-ghost small"
                        onClick={() => setMainView("replay")}
                      >
                        View saved attack replay →
                      </button>
                    </div>
                  )}

                  {txFeedback && (
                    <div className={`tx-feedback tx-${txFeedback.state}`}>
                      <div className="tx-msg">
                        <strong>
                          {txFeedback.state === "pending"
                            ? "Pending"
                            : txFeedback.state === "confirmed"
                              ? "Confirmed"
                              : "Error"}
                          :
                        </strong>{" "}
                        {txFeedback.message}
                      </div>
                      {txFeedback.txHash && txFeedback.explorerUrl && (
                        <a
                          href={txFeedback.explorerUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="tx-link"
                        >
                          tx {shortId(txFeedback.txHash)} ↗
                        </a>
                      )}
                    </div>
                  )}
                </div>
                ) : (
                <div id="tour-attack-demo" className="card">
                  <div className="card-head">
                    <h2>Saved Attack Replay</h2>
                    <span className="card-hint">
                      {hasV2
                        ? "Switch to BTCDEMO for live ChaosFeed attack controls"
                        : "Oracle v2 / BTCDEMO not deployed here"}
                    </span>
                  </div>
                  <p className="hero-reason" style={{ marginTop: 0 }}>
                    {BUNDLED_RESULTS.s1A && BUNDLED_RESULTS.s1B
                      ? `Testnet S1 replay: Stock Pool A lent $${BUNDLED_RESULTS.s1A.bobUsdcReceived?.toLocaleString("en-US", { maximumFractionDigits: 2 })} against $${BUNDLED_RESULTS.s1A.trueCollateralUsd?.toLocaleString("en-US", { maximumFractionDigits: 2 })} collateral; Bulwark Pool B blocked the oversized borrow and allowed a $${BUNDLED_RESULTS.s1B.bobUsdcReceived?.toLocaleString("en-US", { maximumFractionDigits: 2 })} legitimate borrow.`
                      : "Inspect the saved S1–S3 attack replays and S4 auto-repay shield results."}
                  </p>
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => setMainView("replay")}
                  >
                    Open Attack replay →
                  </button>
                </div>
                )}

                <div className="card">
                  <div className="card-head">
                    <h2>
                      Tier History (
                      {DEPLOYMENT.contracts.bulwarkOracleV2 ? "BTC / BTCDEMO" : "XLM"})
                    </h2>
                    <span className="card-hint">
                      Last {HISTORY_LIMIT} readings (in memory)
                    </span>
                  </div>
                  <div className="history-strip" aria-label="Tier history">
                    {Array.from({ length: HISTORY_LIMIT }).map((_, idx) => {
                      const offset = HISTORY_LIMIT - history.length;
                      const entry = idx >= offset ? history[idx - offset] : null;
                      if (!entry) {
                        return <div key={idx} className="hist-block empty" />;
                      }
                      const meta = TIER_META[entry.tier];
                      return (
                        <div
                          key={`${entry.tsMs}-${idx}`}
                          className={`hist-block tier-${meta.cls}`}
                          title={`${new Date(entry.tsMs).toLocaleTimeString()} · ${meta.label} · ${entry.priceStr}`}
                        />
                      );
                    })}
                  </div>
                  <div className="history-legend">
                    <span><i className="swatch ok" /> GREEN</span>
                    <span><i className="swatch warn" /> AMBER</span>
                    <span><i className="swatch outlier" /> RED</span>
                    <span className="legend-muted">
                      Polling every {POLL_INTERVAL_MS / 1000}s
                    </span>
                  </div>
                </div>
              </section>
            </>
          )
        )}
        </>
        )}
      </main>

      <section className="card" style={{ marginTop: 18 }} aria-label="Deployed contracts">
        <div className="card-head">
          <h2>Deployed contracts</h2>
          <span className="card-hint">Stellar Testnet</span>
        </div>
        <div className="contract-strip" style={{ marginTop: 8, marginBottom: 0 }}>
          {contractLinks.map((c) => (
            <a
              key={c.id}
              href={explorerContract(c.id)}
              target="_blank"
              rel="noreferrer"
              className="contract-chip"
            >
              <span className="chip-label">{c.label}</span>
              <code className="chip-id">{shortId(c.id)}</code>
            </a>
          ))}
        </div>
      </section>

      <footer className="footer">
        <p>
          {DEPLOYMENT.contracts.bulwarkOracleV2 ? (
            <>
              Real testnet oracles integrated: <strong>Reflector</strong>,{" "}
              <strong>RedStone</strong>, and <strong>Chainlink</strong> (Pyth is not
              integrated). <code>BTC</code> uses those 3 real sources with no mock.{" "}
              <code>BTCDEMO</code> adds <code>chaos_feed</code> as a 4th DEMO attacker
              source.{" "}
            </>
          ) : (
            <>
              Real testnet oracles integrated: <strong>Reflector</strong> and{" "}
              <strong>RedStone</strong>. On Oracle v1, <code>XLM</code> pairs those
              with <code>chaos_feed</code> as a controllable DEMO stand-in.{" "}
            </>
          )}
          Pools A &amp; B (Attack replay &amp; Auto-repay shield tabs) read original Oracle v1 and
          mock stand-ins (<code>chaos_feed</code>, <code>ref_feed_1</code>,{" "}
          <code>ref_feed_2</code>).
        </p>
      </footer>
      <GuidedTour
        open={tourOpen}
        stepIndex={tourStep}
        onStepChange={setTourStep}
        onSelectTab={setMainView}
        onClose={() => setTourOpen(false)}
      />
      </div>
    </div>
  );
}
