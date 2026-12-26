import { useEffect, useState } from "react";
import { OracleSnapshot, STATUS_LABEL, TIER_META, deviationPct, formatAge, formatPct, formatPrice14 } from "../oracle";
import { ReplayResultJson } from "../replay";

interface TunnelSource {
  index: number;
  name: string;
  priceLabel: string;
  stopStage: number; // 0=read, 1=freshness, 2=outlier, 3=quorum, 5=passed all
  reason: string;
  statusCls: "used" | "stale" | "outlier" | "unavailable";
}

interface ExecutionTunnelProps {
  mode: "replay" | "live";
  s1A?: ReplayResultJson | null;
  s1B?: ReplayResultJson | null;
  s3B?: ReplayResultJson | null;
  liveSnapshot?: OracleSnapshot | null;
  autoPlayTrigger?: number;
}

const STAGES = [
  "1. Read",
  "2. Freshness",
  "3. Outlier",
  "4. Quorum",
  "5. Tier",
  "6. Price / None",
];

const REPLAY_SOURCE_NAMES = ["chaos_feed", "ref_feed_1", "ref_feed_2"];

function buildReplaySources(res: ReplayResultJson | null): TunnelSource[] {
  const quotes = res?.oracleDiag?.quotes ?? [];
  const agreeing = quotes.filter((q) => q.status === 0).length;
  const minAgree = 2;

  return quotes.map((q) => {
    const name = REPLAY_SOURCE_NAMES[q.sourceIndex] ?? `source_${q.sourceIndex}`;
    const priceLabel = q.priceUsd > 0 ? `$${q.priceUsd.toFixed(2)}` : "No quote";
    if (q.status === 3 || q.priceUsd <= 0) {
      return {
        index: q.sourceIndex,
        name,
        priceLabel,
        stopStage: 0,
        reason: "No quote returned",
        statusCls: "unavailable",
      };
    }
    if (q.status === 1) {
      return {
        index: q.sourceIndex,
        name,
        priceLabel,
        stopStage: 1,
        reason: "Stale — not counted",
        statusCls: "stale",
      };
    }
    if (q.status === 2) {
      return {
        index: q.sourceIndex,
        name,
        priceLabel,
        stopStage: 2,
        reason: "Outlier excluded (> ±3.0%)",
        statusCls: "outlier",
      };
    }
    if (agreeing < minAgree) {
      return {
        index: q.sourceIndex,
        name,
        priceLabel,
        stopStage: 3,
        reason: `Quorum ${agreeing} < ${minAgree} required`,
        statusCls: "unavailable",
      };
    }
    return {
      index: q.sourceIndex,
      name,
      priceLabel,
      stopStage: 5,
      reason: "Used in median",
      statusCls: "used",
    };
  });
}

function buildLiveSources(snap: OracleSnapshot): TunnelSource[] {
  const nowS = Math.floor(Date.now() / 1000);
  const agreeing = snap.quotes.filter((q) => q.status === 0).length;
  const quorumMet = agreeing >= snap.minAgree;

  return snap.quotes.map((q) => {
    const hasPrice = q.price14 > 0n;
    const priceLabel = hasPrice
      ? `$${formatPrice14(q.price14, snap.priceDecimals)}`
      : "No quote";
    const statusCls = STATUS_LABEL[q.status];

    if (q.status === 3 || !hasPrice) {
      return {
        index: q.sourceIndex,
        name: q.name,
        priceLabel,
        stopStage: 0,
        reason: "No quote returned",
        statusCls: "unavailable",
      };
    }
    if (q.status === 1) {
      const age = q.timestampS > 0 ? formatAge(nowS - q.timestampS) : "?";
      return {
        index: q.sourceIndex,
        name: q.name,
        priceLabel,
        stopStage: 1,
        reason: `Stale (${age} > ${formatAge(q.maxAgeS)}) — not counted`,
        statusCls: "stale",
      };
    }
    if (q.status === 2) {
      const dev = snap.medianForDisplay
        ? formatPct(deviationPct(q.price14, snap.medianForDisplay))
        : "outlier";
      return {
        index: q.sourceIndex,
        name: q.name,
        priceLabel,
        stopStage: 2,
        reason: `Outlier (${dev}) — excluded`,
        statusCls: "outlier",
      };
    }
    if (!quorumMet) {
      return {
        index: q.sourceIndex,
        name: q.name,
        priceLabel,
        stopStage: 3,
        reason: `Quorum ${agreeing} < ${snap.minAgree} required`,
        statusCls: "unavailable",
      };
    }
    return {
      index: q.sourceIndex,
      name: q.name,
      priceLabel,
      stopStage: 5,
      reason: "Used in median",
      statusCls: "used",
    };
  });
}

export function ExecutionTunnel({
  mode,
  s1A,
  s1B,
  s3B,
  liveSnapshot,
  autoPlayTrigger = 0,
}: ExecutionTunnelProps) {
  const [scenario, setScenario] = useState<"S1" | "S3">("S1");
  const [stage, setStage] = useState<number>(mode === "live" ? 5 : 0);
  const [playing, setPlaying] = useState<boolean>(false);

  const reducedMotion =
    typeof window !== "undefined" &&
    (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false);

  useEffect(() => {
    if (mode === "replay" && autoPlayTrigger > 0) {
      setScenario("S1");
      if (reducedMotion) {
        setStage(5);
        setPlaying(false);
      } else {
        setStage(0);
        setPlaying(true);
      }
    }
  }, [autoPlayTrigger, mode, reducedMotion]);

  useEffect(() => {
    if (!playing || mode !== "replay") return;
    if (reducedMotion) {
      setStage(5);
      setPlaying(false);
      return;
    }
    if (stage >= 5) {
      setPlaying(false);
      return;
    }
    const id = window.setTimeout(() => {
      setStage((s) => Math.min(5, s + 1));
    }, 550);
    return () => window.clearTimeout(id);
  }, [playing, stage, mode, reducedMotion]);

  const activeReplay = scenario === "S1" ? s1B : s3B;
  const sources =
    mode === "live" && liveSnapshot
      ? buildLiveSources(liveSnapshot)
      : buildReplaySources(activeReplay ?? null);

  const tierName =
    mode === "live" && liveSnapshot
      ? TIER_META[liveSnapshot.tier].label
      : activeReplay?.oracleDiag?.tierName ?? "—";

  const priceOutput =
    mode === "live" && liveSnapshot
      ? liveSnapshot.lastprice
        ? `$${formatPrice14(liveSnapshot.lastprice.price14, liveSnapshot.priceDecimals)}`
        : "None (halted)"
      : scenario === "S1"
        ? s1B?.oraclePriceAfterSpike !== null && s1B?.oraclePriceAfterSpike !== undefined
          ? `$${s1B.oraclePriceAfterSpike.toFixed(2)}`
          : "Not run"
        : s3B
          ? s3B.lastprice === null
            ? "None (halted)"
            : `$${s3B.lastprice}`
          : "Not run";

  const handlePlay = () => {
    if (reducedMotion) {
      setStage(5);
      setPlaying(false);
      return;
    }
    if (stage >= 5) setStage(0);
    setPlaying((p) => !p);
  };

  const handleReplay = () => {
    if (reducedMotion) {
      setStage(5);
      setPlaying(false);
      return;
    }
    setStage(0);
    setPlaying(true);
  };

  const handleStep = () => {
    setPlaying(false);
    setStage((s) => (s >= 5 ? 0 : s + 1));
  };

  return (
    <section
      id="tour-tunnel"
      className="card tunnel-card"
      aria-label="Execution tunnel"
    >
      <div className="tunnel-head">
        <div>
          <div className="eyebrow">
            {mode === "replay" ? "Replay of testnet run" : "Live oracle snapshot"}
          </div>
          <h2>
            {mode === "replay"
              ? `Execution Tunnel · ${scenario === "S1" ? "S1 (Outlier Rejected)" : "S3 (Blackout RED)"}`
              : `Execution Tunnel · ${liveSnapshot?.assetKey ?? ""}`}
          </h2>
        </div>

        {mode === "replay" && (
          <div className="tunnel-controls">
            <div className="tunnel-scen-btns" role="group" aria-label="Tunnel scenario">
              <button
                type="button"
                className={`pill ${scenario === "S1" ? "active" : ""}`}
                onClick={() => {
                  setScenario("S1");
                  setPlaying(false);
                  setStage(reducedMotion ? 5 : 0);
                }}
              >
                S1 · Outlier
              </button>
              <button
                type="button"
                className={`pill ${scenario === "S3" ? "active" : ""}`}
                onClick={() => {
                  setScenario("S3");
                  setPlaying(false);
                  setStage(reducedMotion ? 5 : 0);
                }}
              >
                S3 · RED
              </button>
            </div>
            <button type="button" className="btn-ghost small" onClick={handlePlay}>
              {playing ? "Pause" : "Play"}
            </button>
            <button type="button" className="btn-ghost small" onClick={handleReplay}>
              Replay
            </button>
            <button type="button" className="btn-ghost small" onClick={handleStep}>
              Step ({stage + 1}/6)
            </button>
          </div>
        )}
      </div>

      {/* Stage headers */}
      <div className="tunnel-stages" role="list">
        {STAGES.map((label, idx) => {
          const active = idx <= stage;
          const current = idx === stage;
          return (
            <div
              key={label}
              role="listitem"
              className={`tunnel-stage-col ${active ? "active" : ""} ${
                current ? "current" : ""
              }`}
            >
              {label}
            </div>
          );
        })}
      </div>

      {/* Source tracks */}
      {sources.length === 0 ? (
        <div className="tunnel-empty">No saved run for {scenario}.</div>
      ) : (
        <div className="tunnel-tracks">
          {sources.map((src) => {
            const effectiveCol = Math.min(stage, src.stopStage);
            const stoppedHere = stage >= src.stopStage && src.stopStage < 5;
            return (
              <div key={src.index} className="tunnel-track">
                <div className="tunnel-track-label">
                  <span className={`band-num band-num-${src.statusCls}`}>
                    {src.index + 1}
                  </span>
                  <div>
                    <div className="tunnel-src-name">{src.name}</div>
                    <div className="tunnel-src-price mono">{src.priceLabel}</div>
                  </div>
                </div>

                <div className="tunnel-track-cells">
                  {STAGES.map((_, idx) => {
                    const hasDot = idx === effectiveCol;
                    const passed = idx < effectiveCol || (idx === effectiveCol && !stoppedHere);
                    return (
                      <div
                        key={idx}
                        className={`tunnel-cell ${passed && idx <= stage ? "cell-pass" : ""} ${
                          hasDot && stoppedHere ? "cell-stop" : ""
                        }`}
                      >
                        {hasDot && (
                          <span
                            className={`tunnel-dot tunnel-dot-${src.statusCls}`}
                            title={`${src.name}: ${src.reason}`}
                          >
                            {src.index + 1}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>

                <div className="tunnel-track-reason">
                  {stage >= src.stopStage ? (
                    <span className={stoppedHere ? "text-red" : "text-green"}>
                      {src.reason}
                    </span>
                  ) : (
                    <span className="muted">In progress…</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Stage 5 & 6 summary bar */}
      <div className="tunnel-summary">
        <div>
          <span className="stat-label">Tier</span>
          <strong className="mono">{stage >= 4 ? tierName : "—"}</strong>
        </div>
        <div>
          <span className="stat-label">Published price</span>
          <strong className="mono">{stage >= 5 ? priceOutput : "—"}</strong>
        </div>
      </div>

      {/* Replay outcome comparison (only in replay mode) */}
      {mode === "replay" && stage >= 5 && (
        <div className="tunnel-outcomes">
          {scenario === "S1" ? (
            <>
              <div className="tunnel-outcome outcome-bad">
                <strong>Stock Pool A:</strong>{" "}
                {s1A ? (
                  <>
                    {s1A.verdict} — borrowed $
                    {s1A.bobUsdcReceived?.toLocaleString("en-US", {
                      maximumFractionDigits: 2,
                    })}{" "}
                    tUSDC.{" "}
                    {s1A.borrowAttempt?.txHash && s1A.borrowAttempt?.explorerUrl && (
                      <a
                        href={s1A.borrowAttempt.explorerUrl}
                        target="_blank"
                        rel="noreferrer"
                      >
                        tx ↗
                      </a>
                    )}
                  </>
                ) : (
                  "No saved run"
                )}
              </div>
              <div className="tunnel-outcome outcome-good">
                <strong>Bulwark Pool B:</strong>{" "}
                {s1B ? (
                  <>
                    {s1B.verdict} — oversized borrow rejected (
                    <code>#1205</code>, no tx); legitimate $
                    {s1B.normalBorrow?.attemptedUsd?.toLocaleString("en-US") ??
                      "9,000"}{" "}
                    borrow succeeded.{" "}
                    {s1B.normalBorrow?.txHash && s1B.normalBorrow?.explorerUrl && (
                      <a
                        href={s1B.normalBorrow.explorerUrl}
                        target="_blank"
                        rel="noreferrer"
                      >
                        normal borrow tx ↗
                      </a>
                    )}
                  </>
                ) : (
                  "No saved run"
                )}
              </div>
            </>
          ) : (
            <div className="tunnel-outcome outcome-good">
              <strong>Bulwark Pool B:</strong>{" "}
              {s3B
                ? `${s3B.verdict} — ${s3B.note ?? "borrow rejected (Error(WasmVm, InvalidAction), no tx)."}`
                : "No saved run"}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
