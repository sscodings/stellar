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
  const [assetKey, setAssetKey] = useState<AssetKey>(() =>
    DEPLOYMENT.contracts.bulwarkOracleV2 ? "BTC" : "XLM"
  );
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

  const contractLinks = [
    ...(DEPLOYMENT.contracts.bulwarkOracleV2
      ? [{ label: "Oracle v2 (Live BTC/XLM)", id: DEPLOYMENT.contracts.bulwarkOracleV2 }]
      : []),
    { label: "Oracle v1 (Pools A/B)", id: DEPLOYMENT.contracts.bulwarkOracle },
    { label: "Reflector", id: DEPLOYMENT.contracts.reflector },
    { label: "RedStone", id: DEPLOYMENT.contracts.redstoneMulti },
    ...(DEPLOYMENT.contracts.chainlinkProxy
      ? [{ label: "Chainlink Proxy", id: DEPLOYMENT.contracts.chainlinkProxy }]
      : []),
    { label: "ChaosFeed (DEMO attacker)", id: DEPLOYMENT.contracts.chaosFeed },
    ...(DEPLOYMENT.contracts.shieldFactory
      ? [{ label: "ShieldFactory", id: DEPLOYMENT.contracts.shieldFactory }]
      : []),
  ];

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <div className="logo-mark" aria-hidden="true">B</div>
          <div>
            <div className="brand-row">
              <h1>Bulwark Oracle</h1>
              <span className="net-badge">Testnet</span>
            </div>
            <p className="subtitle">
              Multi-source SEP-40 price guard for Blend lending pools
            </p>
          </div>
        </div>

        <div className="header-right">
          <div className="refresh-meta">
            <span className="pulse-dot" />
            <span>
              {snapshot
                ? `Updated ${new Date(snapshot.fetchedAtMs).toLocaleTimeString()}`
                : "Connecting…"}
            </span>
          </div>
          <button
            className="btn-ghost"
            onClick={() => load(assetKey)}
            disabled={loading}
          >
            Refresh
          </button>
        </div>
      </header>

      <section className="contract-strip" aria-label="Deployed testnet contracts">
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
      </section>

      <main className="content">
        <div className="view-toggle" role="tablist" aria-label="Dashboard view">
          <button
            role="tab"
            aria-selected={mainView === "oracle"}
            className={mainView === "oracle" ? "tab active" : "tab"}
            onClick={() => setMainView("oracle")}
          >
            Oracle ({DEPLOYMENT.contracts.bulwarkOracleV2 ? "v2 Live" : "v1"})
          </button>
          <button
            role="tab"
            aria-selected={mainView === "replay"}
            className={mainView === "replay" ? "tab active" : "tab"}
            onClick={() => setMainView("replay")}
          >
            Exploit Replay (Pool A vs B · v1)
          </button>
          <button
            role="tab"
            aria-selected={mainView === "shield"}
            className={mainView === "shield" ? "tab active" : "tab"}
            onClick={() => setMainView("shield")}
          >
            S4 · Shield (Pool B · v1)
          </button>
        </div>

        {mainView === "oracle" && (
          <div className="asset-pills" role="group" aria-label="Oracle asset selector">
            {(
              [
                ["BTC", "BTC · 3 real sources"],
                ["BTCDEMO", "BTCDEMO · live attack demo"],
                ["XLM", DEPLOYMENT.contracts.bulwarkOracleV2 ? "XLM · 2 real sources" : "XLM · v1"],
                ["REDTEST", "REDTEST · 1-source RED"],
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
          </div>
        )}

        {mainView === "replay" ? (
          <ExploitReplay />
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
              <section className={`card hero-card tier-border-${tierMeta.cls}`}>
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
                    <span className="stat-label">Oldest agreeing timestamp</span>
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

              <section className="card">
                <div className="card-head">
                  <h2>Upstream Sources</h2>
                  <span className="card-hint">
                    Normalized to 14 decimals and second timestamps
                  </span>
                </div>
                <div className="table-wrap">
                  <table className="sources-table">
                    <thead>
                      <tr>
                        <th>Source</th>
                        <th>Normalized Price</th>
                        <th>Age</th>
                        <th>Deviation</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {snapshot.quotes.map((q) => {
                        const statusText = STATUS_LABEL[q.status];
                        const hasPrice = q.price14 > 0n;
                        const ageStr =
                          q.timestampS > 0
                            ? formatAge(tickNowS - q.timestampS)
                            : "—";
                        const devStr =
                          hasPrice && snapshot.medianForDisplay
                            ? formatPct(
                                deviationPct(q.price14, snapshot.medianForDisplay)
                              )
                            : "—";
                        return (
                          <tr key={q.sourceIndex}>
                            <td>
                              <div className="src-cell">
                                <a
                                  href={explorerContract(q.contract)}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="src-name"
                                >
                                  {q.name}
                                  {q.isDemoAttacker && (
                                    <span className="demo-badge">DEMO attacker</span>
                                  )}
                                </a>
                                <span className="src-label">
                                  {q.label} · max age {formatAge(q.maxAgeS)}
                                </span>
                              </div>
                            </td>
                            <td className="num">
                              {hasPrice
                                ? `$${formatPrice14(q.price14, snapshot.priceDecimals)}`
                                : "—"}
                            </td>
                            <td className="num">{ageStr}</td>
                            <td
                              className={
                                q.status === 2 ? "num dev-outlier" : "num"
                              }
                            >
                              {devStr}
                            </td>
                            <td>
                              <span className={`status-chip status-${statusText}`}>
                                {statusText}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>

              <section className="grid-2">
                <div className="card attack-card">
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
                      Static read-only mode — local keeper server (<code>127.0.0.1:8787</code>) is not connected. Live on-chain reads remain active.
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

      <footer className="footer">
        <p>
          Real testnet oracles integrated: <strong>Reflector</strong>, <strong>RedStone</strong>,
          and <strong>Chainlink</strong> (Pyth is not integrated). <code>BTC</code> uses those 3
          real sources with no mock. <code>BTCDEMO</code> adds <code>chaos_feed</code> as a 4th
          DEMO attacker source. Pools A &amp; B (Exploit Replay &amp; Shield tabs) read original
          Oracle v1 and mock stand-ins (<code>chaos_feed</code>, <code>ref_feed_1</code>,{" "}
          <code>ref_feed_2</code>).
        </p>
      </footer>
    </div>
  );
}
