import { useCallback, useEffect, useRef, useState } from "react";
import { DEPLOYMENT } from "../oracle";
import {
  ReplayJobStatus,
  ShieldReserveSafety,
  ShieldResultJson,
  fetchShieldReserveSafety,
} from "../replay";

const CHAOS_SERVER_URL =
  import.meta.env.VITE_CHAOS_SERVER_URL || "http://127.0.0.1:8787";

function shortId(id: string): string {
  if (!id || id.length <= 12) return id || "—";
  return `${id.slice(0, 5)}…${id.slice(-5)}`;
}

function fmtUsd(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return `$${v.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function fmtHf(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return v.toFixed(4);
}

function shieldBadge(
  shield: ShieldResultJson | null,
  lastRunFailed: boolean
): { label: string; cls: string } {
  if (lastRunFailed || shield?.verdict === "FAILED TO RUN") {
    return { label: "FAILED TO RUN", cls: "verdict-failed" };
  }
  if (!shield) {
    return { label: "Not run", cls: "verdict-none" };
  }
  if (shield.repaid > 0 && shield.hfAfterDefend !== null && shield.hfAfterDefend >= 1.59) {
    return { label: "DEFENDED", cls: "verdict-good" };
  }
  return { label: "FAILED TO RUN", cls: "verdict-failed" };
}

export function ShieldTab() {
  const [shield, setShield] = useState<ShieldResultJson | null>(null);
  const [job, setJob] = useState<ReplayJobStatus>({
    running: false,
    job: null,
    pool: null,
    logLines: [],
    exitCode: null,
  });
  const [serverOnline, setServerOnline] = useState<boolean | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [lastRunFailed, setLastRunFailed] = useState(false);
  const [reserveSafety, setReserveSafety] = useState<ShieldReserveSafety | null>(null);
  const mountedRef = useRef(true);

  const refreshResult = useCallback(async () => {
    try {
      const res = await fetch(`${CHAOS_SERVER_URL}/replay/results`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return;
      const data = await res.json();
      if (mountedRef.current && data.ok) {
        const s: ShieldResultJson | null = data.shield ?? null;
        setShield(s);
        setServerOnline(true);
        if (s?.shieldId && s?.poolId) {
          const safety = await fetchShieldReserveSafety(s.shieldId, s.poolId);
          if (mountedRef.current) setReserveSafety(safety);
        }
      }
    } catch {
      if (mountedRef.current) setServerOnline(false);
    }
  }, []);

  const runShield = useCallback(async () => {
    setActionError(null);
    setLastRunFailed(false);
    try {
      const res = await fetch(`${CHAOS_SERVER_URL}/replay/shield`, {
        method: "POST",
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      setJob({
        running: true,
        job: data.job,
        pool: data.pool,
        logLines: data.logLines || [],
        exitCode: null,
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    refreshResult();
    return () => {
      mountedRef.current = false;
    };
  }, [refreshResult]);

  useEffect(() => {
    const id = window.setInterval(async () => {
      try {
        const res = await fetch(`${CHAOS_SERVER_URL}/replay/status`, {
          signal: AbortSignal.timeout(2500),
        });
        if (!res.ok) return;
        const data = await res.json();
        if (!mountedRef.current) return;
        setServerOnline(true);
        const wasRunning = job.running;
        setJob({
          running: data.running,
          job: data.job,
          pool: data.pool,
          logLines: data.logLines || [],
          exitCode: data.exitCode,
        });
        if (wasRunning && !data.running) {
          if (data.job === "shield" && data.exitCode !== 0) {
            setLastRunFailed(true);
          } else {
            setLastRunFailed(false);
            await refreshResult();
          }
        }
      } catch {
        if (mountedRef.current) setServerOnline(false);
      }
    }, 1500);
    return () => window.clearInterval(id);
  }, [job.running, refreshResult]);

  const badge = shieldBadge(shield, lastRunFailed);

  return (
    <div className="replay-wrap">
      <section className="card replay-controls">
        <div className="card-head">
          <div>
            <h2>Shield Account · Honest Crash Defense (Pool B)</h2>
            <p className="card-hint">
              Single-owner smart account owning a Blend v2 position on Pool B (Bulwark Oracle).
              <code> chaos_feed</code>, <code>ref_feed_1</code>, and <code>ref_feed_2</code> are
              controllable DEMO stand-ins for mock tokens.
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
            {serverOnline ? "Keeper ready" : serverOnline === false ? "Keeper offline" : "Checking…"}
          </span>
        </div>

        <div className="replay-btn-row">
          <button
            className="btn-attack safe"
            disabled={job.running || serverOnline === false}
            onClick={runShield}
          >
            Run Shield
            <span>Deploy, crash tXLM to $0.085 &amp; defend</span>
          </button>
          <button className="btn-ghost small" onClick={refreshResult}>
            Refresh
          </button>
        </div>

        {actionError && <div className="alert-error">{actionError}</div>}

        {job.logLines.length > 0 && (
          <pre className="live-log">
            {job.running && <span className="log-running">● Running {job.job}…{"\n"}</span>}
            {job.logLines.slice(-18).join("\n")}
          </pre>
        )}
      </section>

      <section className="card">
        <div className="verdict-row" style={{ marginBottom: 12 }}>
          <span className="verdict-name">Latest Shield Run (`replay/results/shield.json`)</span>
          <span className={`verdict-badge ${badge.cls}`}>{badge.label}</span>
        </div>

        {shield ? (
          <>
            {reserveSafety && !reserveSafety.sufficientFor30PctDrop && (
              <div className="alert-error" role="alert" style={{ marginBottom: 12 }}>
                <strong>Low Reserve Warning:</strong> Current Shield reserve (
                {fmtUsd(reserveSafety.reserveUsd)} tUSDC, max repay{" "}
                {fmtUsd(reserveSafety.maxRepayAfterTipUsd)} after tip) could not
                restore HF to 1.0 after a further 30% collateral price drop (needs{" "}
                {fmtUsd(reserveSafety.repayNeededFor30PctDropUsd)} tUSDC).
              </div>
            )}
            <div className="price-grid" style={{ marginBottom: 14 }}>
              <div className="mini-stat">
                <span className="stat-label">HF Before Crash</span>
                <span className="stat-value mono text-green">{fmtHf(shield.hfInitial)}</span>
              </div>
              <div className="mini-stat">
                <span className="stat-label">HF Before Defend</span>
                <span className="stat-value mono text-red">{fmtHf(shield.hfBeforeDefend)}</span>
              </div>
              <div className="mini-stat">
                <span className="stat-label">HF After Defend</span>
                <span className="stat-value mono text-green">{fmtHf(shield.hfAfterDefend)}</span>
              </div>
              <div className="mini-stat">
                <span className="stat-label">Amount Repaid</span>
                <span className="stat-value mono">{fmtUsd(shield.repaid)} tUSDC</span>
              </div>
              <div className="mini-stat">
                <span className="stat-label">Keeper Tip</span>
                <span className="stat-value mono">{fmtUsd(shield.tip)} tUSDC</span>
              </div>
              <div className="mini-stat">
                <span className="stat-label">Shield Contract</span>
                <a
                  href={`${DEPLOYMENT.explorerBase}/contract/${shield.shieldId}`}
                  target="_blank"
                  rel="noreferrer"
                  className="pool-link"
                >
                  <code>{shortId(shield.shieldId)}</code> ↗
                </a>
              </div>
            </div>

            <div className="verdict-detail" style={{ marginBottom: 10 }}>
              Pool B:{" "}
              <a
                href={`${DEPLOYMENT.explorerBase}/contract/${shield.poolId}`}
                target="_blank"
                rel="noreferrer"
                className="tx-link"
              >
                <code>{shortId(shield.poolId)}</code> ↗
              </a>{" "}
              · Bulwark Oracle:{" "}
              <a
                href={`${DEPLOYMENT.explorerBase}/contract/${shield.oracle}`}
                target="_blank"
                rel="noreferrer"
                className="tx-link"
              >
                <code>{shortId(shield.oracle)}</code> ↗
              </a>{" "}
              · Ran at: <code>{shield.ranAt}</code>
            </div>

            <ul className="step-log">
              {shield.steps.map((st, i) => (
                <li key={i}>
                  <span>{st.detail || st.label}</span>
                  {st.txHash && st.explorerUrl && (
                    <a href={st.explorerUrl} target="_blank" rel="noreferrer" className="tx-link">
                      {shortId(st.txHash)} ↗
                    </a>
                  )}
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="card-hint">
            No Shield result found yet. Start <code>keeper/server.mjs</code> and click{" "}
            <b>Run Shield</b>, or run <code>node replay/shield.mjs</code>.
          </p>
        )}
      </section>
    </div>
  );
}
