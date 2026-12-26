import { useEffect, useRef, useState } from "react";
import { BUNDLED_RESULTS, BUNDLED_SHIELD } from "../bundledResults";
import { DEPLOYMENT } from "../oracle";
import { ReplayResultJson, ReplayStep } from "../replay";
import { NetworkBackground } from "./NetworkBackground";
import { TopBar } from "./TopBar";

const YIELDBLOX_SOURCE_URL = "https://github.com/DK27ss/YieldBlox-10M-PoC";

function fmtUsd(v: number | null | undefined, dp = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "Not run";
  return `$${v.toLocaleString("en-US", {
    minimumFractionDigits: dp,
    maximumFractionDigits: dp,
  })}`;
}

function fmtHf(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return v.toFixed(4);
}

function shortHash(hash: string): string {
  if (hash.length <= 14) return hash;
  return `${hash.slice(0, 8)}…${hash.slice(-6)}`;
}

function findStepTx(
  result: ReplayResultJson | null,
  preferredLabels: string[]
): ReplayStep | null {
  if (!result) return null;
  for (const label of preferredLabels) {
    const match = result.steps.find((s) => s.label === label && s.txHash);
    if (match) return match;
  }
  const anyWithTx = [...result.steps].reverse().find((s) => s.txHash);
  return anyWithTx ?? null;
}

type ReplayPhase = "idle" | "spiking" | "done";

export function LandingPage() {
  const s1a = BUNDLED_RESULTS.s1A;
  const s1b = BUNDLED_RESULTS.s1B;
  const s2a = BUNDLED_RESULTS.s2A;
  const s2b = BUNDLED_RESULTS.s2B;
  const s3b = BUNDLED_RESULTS.s3B;
  const s4 = BUNDLED_SHIELD;
  const hasV2 = Boolean(
    (DEPLOYMENT.contracts as { bulwarkOracleV2?: string }).bulwarkOracleV2
  );

  const [phase, setPhase] = useState<ReplayPhase>("idle");
  const timerRef = useRef<number | null>(null);
  const replaySectionRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  function runAttack(shouldScroll = false) {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const reduced =
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    if (shouldScroll && replaySectionRef.current) {
      replaySectionRef.current.scrollIntoView({
        behavior: reduced ? "auto" : "smooth",
        block: "start",
      });
    }
    if (reduced) {
      setPhase("done");
      return;
    }
    setPhase("spiking");
    timerRef.current = window.setTimeout(() => {
      setPhase("done");
      timerRef.current = null;
    }, 650);
  }

  const s1aTx = findStepTx(s1a, ["borrow_attempt"]);
  const s1bTx = findStepTx(s1b, ["normal_borrow", "spike_thin_feed"]);
  const s2aTx = findStepTx(s2a, ["liquidation_auction"]);
  const s2bTx = findStepTx(s2b, ["drop_thin_feed"]);
  const s3bTx = findStepTx(s3b, ["spike_thin_feed", "clear_reference_feeds"]);
  const s4Tx = s4
    ? s4.steps.find((s) => s.label === "defend" && s.txHash) ??
      (s4.defendTx
        ? {
            label: "defend",
            txHash: s4.defendTx,
            explorerUrl: `https://stellar.expert/explorer/testnet/tx/${s4.defendTx}`,
          }
        : null)
    : null;

  const thinPricePeak = s1a?.oraclePriceAfterSpike ?? 107;
  const bulwarkPrice = s1b?.oraclePriceAfterSpike ?? 1.06;
  const feedPriceLabel = phase === "idle" ? "$1.06" : fmtUsd(thinPricePeak);

  return (
    <div className="landing">
      <NetworkBackground interactive={true} dimmed={false} />
      <TopBar mode="landing" />

      <div className="landing-inner">
        {/* 1. Full-height centered hero */}
        <section className="hero-centered">
          <h1 className="hero-wordmark">Bulwark</h1>
          <p className="hero-headline">
            One bad price can empty a lending pool.
          </p>
          <p className="hero-sub">
            Bulwark checks several oracles before Blend believes a price, and
            repays your debt if a real crash comes.
          </p>
          <div className="hero-actions">
            <button
              type="button"
              className="landing-btn-primary"
              onClick={() => runAttack(true)}
              disabled={phase === "spiking"}
            >
              Run the attack
            </button>
            <a href="#/app" className="landing-btn-secondary">
              Open dashboard
            </a>
          </div>
        </section>

        {/* 2. S1 Replay directly below hero */}
        <section
          id="replay"
          ref={replaySectionRef}
          className="landing-section"
          style={{ marginTop: 0 }}
        >
          <p className="landing-kicker">Replay of testnet run</p>
          <h2>Scenario S1: Thin-feed over-borrow</h2>

          <div className="replay-stage" aria-live="polite">
            <div className="stage-head">
              <span className="stage-kicker">
                Replay of testnet run · Scenario S1
              </span>
              <div className="stage-feed-readout">
                <span>
                  Thin feed <span className="landing-mono">tUSTRY</span>:
                  <strong
                    className={`stage-feed-price ${
                      phase === "idle" ? "" : "tone-attack"
                    }`}
                    style={{ marginLeft: 8 }}
                  >
                    {feedPriceLabel}
                  </strong>
                </span>
                {phase !== "idle" && (
                  <button
                    type="button"
                    className="btn-ghost small"
                    onClick={() => runAttack(false)}
                    disabled={phase === "spiking"}
                  >
                    Replay again
                  </button>
                )}
              </div>
            </div>

            <div className="stage-pools">
              <div
                className={`stage-pool ${
                  phase === "done" && s1a ? "stage-pool-attacked" : ""
                }`}
              >
                <div className="stage-pool-label">Stock pool (Pool A)</div>
                {phase === "idle" && (
                  <>
                    <div className="stage-pool-num">$1.06</div>
                    <p className="stage-pool-desc">
                      Single thin feed. Normal collateral pricing.
                    </p>
                  </>
                )}
                {phase === "spiking" && (
                  <>
                    <div className="stage-pool-num tone-attack">
                      {fmtUsd(thinPricePeak)}
                    </div>
                    <p className="stage-pool-desc">
                      Accepts the spiked print without a reference check…
                    </p>
                  </>
                )}
                {phase === "done" && (
                  <>
                    <div className="stage-pool-num tone-attack">
                      {s1a ? fmtUsd(s1a.bobUsdcReceived) : "Not run"}
                    </div>
                    <p className="stage-pool-desc">
                      {s1a
                        ? `Drained against ${fmtUsd(s1a.trueCollateralUsd)} real collateral.`
                        : "Saved S1 Pool A result not found."}
                    </p>
                    {s1a && (
                      <div className="stage-pool-verdict tone-attack">
                        {s1a.verdict}
                      </div>
                    )}
                    {s1aTx && (
                      <div className="stage-tx">
                        tx:{" "}
                        <a
                          href={s1aTx.explorerUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="landing-mono"
                        >
                          {shortHash(s1aTx.txHash!)}
                        </a>
                      </div>
                    )}
                  </>
                )}
              </div>

              <div
                className={`stage-pool ${
                  phase === "done" && s1b ? "stage-pool-protected" : ""
                }`}
              >
                <div className="stage-pool-label">Bulwark pool (Pool B)</div>
                {phase === "idle" && (
                  <>
                    <div className="stage-pool-num">$1.06</div>
                    <p className="stage-pool-desc">
                      Multi-oracle median. Normal collateral pricing.
                    </p>
                  </>
                )}
                {phase === "spiking" && (
                  <>
                    <div className="stage-pool-num tone-safe">
                      {fmtUsd(bulwarkPrice)}
                    </div>
                    <p className="stage-pool-desc">
                      Drops the spiked quote as an outlier against reference feeds…
                    </p>
                  </>
                )}
                {phase === "done" && (
                  <>
                    <div className="stage-pool-num tone-safe">
                      {s1b ? `${fmtUsd(s1b.bobUsdcReceived)} legit` : "Not run"}
                    </div>
                    <p className="stage-pool-desc">
                      {s1b
                        ? `Oversized borrow rejected (#1205). Legitimate borrow within ${fmtUsd(s1b.borrowCapAtSpike)} true cap succeeded.`
                        : "Saved S1 Pool B result not found."}
                    </p>
                    {s1b && (
                      <div className="stage-pool-verdict tone-safe">
                        {s1b.verdict}
                      </div>
                    )}
                    {s1bTx && (
                      <div className="stage-tx">
                        tx:{" "}
                        <a
                          href={s1bTx.explorerUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="landing-mono"
                        >
                          {shortHash(s1bTx.txHash!)}
                        </a>
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
        </section>

        {/* 3. What happened */}
        <section id="incident" className="landing-section">
          <p className="landing-kicker">What happened</p>
          <h2>The February 2026 YieldBlox incident</h2>
          <p className="landing-prose">
            On February 22, 2026, an attacker exploited the YieldBlox lending
            pool on Stellar by pushing a single thin-market USTRY DEX feed
            roughly 100x higher. Because the pool&apos;s oracle reported that
            single manipulated print without cross-checking deeper markets, the
            pool valued illiquid USTRY collateral at inflated prices and lent out
            over $10 million (~61.25M XLM and ~1M USDC). Our testnet demo is a
            replay modelled on that incident, running the same attack against an
            unprotected Blend v2 pool and an identical pool guarded by Bulwark.
          </p>
          <p className="landing-source">
            Source:{" "}
            <a href={YIELDBLOX_SOURCE_URL} target="_blank" rel="noreferrer">
              DK27ss/YieldBlox-10M-PoC (GitHub)
            </a>
          </p>
        </section>

        {/* 4. How it works */}
        <section id="how-it-works" className="landing-section">
          <p className="landing-kicker">How it works</p>
          <h2>Oracle filter and auto-repay shield</h2>
          <div className="diagram-wrap">
            <svg
              viewBox="0 0 960 150"
              width="100%"
              role="img"
              aria-label="Architecture diagram: Oracle sources feed into Bulwark Oracle, which feeds Blend Pool B; Shield Account repays debt when triggered by a Keeper."
            >
              <rect x="8" y="25" width="160" height="84" fill="#0B0F14" stroke="#4B5B70" strokeWidth="1" />
              <text x="88" y="54" textAnchor="middle" fontSize="13.5" fontWeight="600" fill="#E8EEF6">
                Oracle sources
              </text>
              <text x="88" y="74" textAnchor="middle" fontSize="11.5" fill="#8FA0B5">
                Reflector · RedStone
              </text>
              <text x="88" y="92" textAnchor="middle" fontSize="11.5" fill="#8FA0B5">
                {hasV2 ? "Chainlink / Demo feeds" : "Demo stand-in feeds"}
              </text>

              <line x1="168" y1="67" x2="218" y2="67" stroke="#8FA0B5" strokeWidth="1.2" />
              <polygon points="218,63 226,67 218,71" fill="#8FA0B5" />

              <rect x="226" y="25" width="175" height="84" fill="#0B0F14" stroke="#4DA880" strokeWidth="1.5" />
              <text x="313" y="54" textAnchor="middle" fontSize="13.5" fontWeight="600" fill="#4DA880">
                Bulwark filter
              </text>
              <text x="313" y="74" textAnchor="middle" fontSize="11.5" fill="#E8EEF6">
                Freshness + outlier band
              </text>
              <text x="313" y="92" textAnchor="middle" fontSize="11.5" fill="#8FA0B5">
                Fail-closed (None) on RED
              </text>

              <line x1="401" y1="67" x2="451" y2="67" stroke="#8FA0B5" strokeWidth="1.2" />
              <polygon points="451,63 459,67 451,71" fill="#8FA0B5" />

              <rect x="459" y="25" width="136" height="84" fill="#0B0F14" stroke="#4B5B70" strokeWidth="1" />
              <text x="527" y="58" textAnchor="middle" fontSize="13.5" fontWeight="600" fill="#E8EEF6">
                Blend Pool B
              </text>
              <text x="527" y="78" textAnchor="middle" fontSize="11.5" fill="#8FA0B5">
                SEP-40 consumer
              </text>

              <line x1="653" y1="67" x2="603" y2="67" stroke="#4DA880" strokeWidth="1.2" />
              <polygon points="603,63 595,67 603,71" fill="#4DA880" />

              <rect x="653" y="25" width="156" height="84" fill="#0B0F14" stroke="#4DA880" strokeWidth="1.5" />
              <text x="731" y="54" textAnchor="middle" fontSize="13.5" fontWeight="600" fill="#4DA880">
                Shield account
              </text>
              <text x="731" y="74" textAnchor="middle" fontSize="11.5" fill="#E8EEF6">
                Repay-only + 24h cap
              </text>
              <text x="731" y="92" textAnchor="middle" fontSize="11.5" fill="#8FA0B5">
                Owns user position
              </text>

              <line x1="859" y1="67" x2="817" y2="67" stroke="#8FA0B5" strokeWidth="1.2" />
              <polygon points="817,63 809,67 817,71" fill="#8FA0B5" />

              <rect x="859" y="25" width="93" height="84" fill="#0B0F14" stroke="#4B5B70" strokeWidth="1" />
              <text x="905" y="58" textAnchor="middle" fontSize="13.5" fontWeight="600" fill="#E8EEF6">
                Keeper
              </text>
              <text x="905" y="78" textAnchor="middle" fontSize="11.5" fill="#8FA0B5">
                defend()
              </text>
            </svg>
          </div>
        </section>

        {/* 5. S1 to S4 results */}
        <section id="results" className="landing-section">
          <p className="landing-kicker">Testnet results</p>
          <h2>Four scenarios (S1–S4)</h2>
          <div className="table-scroll">
            <table className="landing-table">
              <thead>
                <tr>
                  <th>Scenario</th>
                  <th>Before / unprotected</th>
                  <th>With Bulwark</th>
                  <th>Transaction</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>
                    <span className="scenario-code">S1</span>
                    <span className="scenario-sub">Over-borrow (×100)</span>
                  </td>
                  <td>
                    {s1a ? (
                      <>
                        <span className="verdict-text tone-attack">{s1a.verdict}</span>
                        Borrowed {fmtUsd(s1a.bobUsdcReceived)} at{" "}
                        {fmtUsd(s1a.oraclePriceAfterSpike)}
                      </>
                    ) : (
                      <span className="tone-muted">Not run</span>
                    )}
                  </td>
                  <td>
                    {s1b ? (
                      <>
                        <span className="verdict-text tone-safe">{s1b.verdict}</span>
                        {s1b.oracleDiag?.tierName ?? "AMBER"} · oversized
                        rejected · legit {fmtUsd(s1b.bobUsdcReceived)} borrow OK
                      </>
                    ) : (
                      <span className="tone-muted">Not run</span>
                    )}
                  </td>
                  <td>
                    {s1aTx && (
                      <div>
                        A:{" "}
                        <a href={s1aTx.explorerUrl} target="_blank" rel="noreferrer" className="landing-mono">
                          {shortHash(s1aTx.txHash!)}
                        </a>
                      </div>
                    )}
                    {s1bTx && (
                      <div>
                        B:{" "}
                        <a href={s1bTx.explorerUrl} target="_blank" rel="noreferrer" className="landing-mono">
                          {shortHash(s1bTx.txHash!)}
                        </a>
                      </div>
                    )}
                    {!s1aTx && !s1bTx && <span className="tone-muted">Not run</span>}
                  </td>
                </tr>

                <tr>
                  <td>
                    <span className="scenario-code">S2</span>
                    <span className="scenario-sub">Wrongful liquidation (−45%)</span>
                  </td>
                  <td>
                    {s2a ? (
                      <>
                        <span className="verdict-text tone-attack">{s2a.verdict}</span>
                        HF {fmtHf(s2a.initialHealthFactor)} →{" "}
                        {fmtHf(s2a.afterDropHealthFactor)} · auction opened
                      </>
                    ) : (
                      <span className="tone-muted">Not run</span>
                    )}
                  </td>
                  <td>
                    {s2b ? (
                      <>
                        <span className="verdict-text tone-safe">{s2b.verdict}</span>
                        {s2b.oracleDiag?.tierName ?? "AMBER"} · HF{" "}
                        {fmtHf(s2b.afterDropHealthFactor)} · rejected (#1211)
                      </>
                    ) : (
                      <span className="tone-muted">Not run</span>
                    )}
                  </td>
                  <td>
                    {s2aTx && (
                      <div>
                        A:{" "}
                        <a href={s2aTx.explorerUrl} target="_blank" rel="noreferrer" className="landing-mono">
                          {shortHash(s2aTx.txHash!)}
                        </a>
                      </div>
                    )}
                    {s2bTx && (
                      <div>
                        B:{" "}
                        <a href={s2bTx.explorerUrl} target="_blank" rel="noreferrer" className="landing-mono">
                          {shortHash(s2bTx.txHash!)}
                        </a>
                      </div>
                    )}
                    {!s2aTx && !s2bTx && <span className="tone-muted">Not run</span>}
                  </td>
                </tr>

                <tr>
                  <td>
                    <span className="scenario-code">S3</span>
                    <span className="scenario-sub">Blackout (single source)</span>
                  </td>
                  <td>
                    <span className="tone-muted">N/A (no reference check)</span>
                  </td>
                  <td>
                    {s3b ? (
                      <>
                        <span className="verdict-text tone-safe">{s3b.verdict}</span>
                        Tier {s3b.oracleDiag?.tierName ?? "RED"} ·{" "}
                        <span className="landing-mono">lastprice = None</span>
                      </>
                    ) : (
                      <span className="tone-muted">Not run</span>
                    )}
                  </td>
                  <td>
                    {s3bTx ? (
                      <a href={s3bTx.explorerUrl} target="_blank" rel="noreferrer" className="landing-mono">
                        {shortHash(s3bTx.txHash!)}
                      </a>
                    ) : (
                      <span className="tone-muted">Not run</span>
                    )}
                  </td>
                </tr>

                <tr>
                  <td>
                    <span className="scenario-code">S4</span>
                    <span className="scenario-sub">Honest crash (Shield)</span>
                  </td>
                  <td>
                    <span className="tone-muted">
                      Without Shield: HF drops to{" "}
                      {s4 ? fmtHf(s4.hfBeforeDefend) : "1.2750"}
                    </span>
                  </td>
                  <td>
                    {s4 ? (
                      <>
                        <span className="verdict-text tone-safe">
                          {s4.verdict ?? "DEFENDED"}
                        </span>
                        HF {fmtHf(s4.hfBeforeDefend)} → {fmtHf(s4.hfAfterDefend)} ·
                        repaid {fmtUsd(s4.repaid)} · tip {fmtUsd(s4.tip)}
                      </>
                    ) : (
                      <span className="tone-muted">Not run</span>
                    )}
                  </td>
                  <td>
                    {s4Tx ? (
                      <a href={s4Tx.explorerUrl} target="_blank" rel="noreferrer" className="landing-mono">
                        {shortHash(s4Tx.txHash!)}
                      </a>
                    ) : (
                      <span className="tone-muted">Not run</span>
                    )}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        {/* 6. Limitations */}
        <section id="limitations" className="landing-section">
          <p className="landing-kicker">Limitations</p>
          <h2>Scope and caveats</h2>
          <ul className="limits-list">
            <li>
              <strong>Testnet only:</strong> all contracts, pools, and replay
              results run on Stellar Testnet.
            </li>
            <li>
              <strong>Unaudited:</strong>{" "}
              <span className="landing-mono">bulwark_oracle</span>,{" "}
              <span className="landing-mono">shield_account</span>, and{" "}
              <span className="landing-mono">shield_factory</span> have not had a
              formal security audit.
            </li>
            <li>
              <strong>Mock tokens use demo feeds:</strong>{" "}
              <span className="landing-mono">tUSTRY</span>,{" "}
              <span className="landing-mono">tUSDC</span>, and{" "}
              <span className="landing-mono">tXLM</span> in Pools A and B are
              priced by controllable demo feeds (
              <span className="landing-mono">chaos_feed</span>,{" "}
              <span className="landing-mono">ref_feed_1</span>,{" "}
              <span className="landing-mono">ref_feed_2</span>) because real
              mainnet oracles do not list mock tokens.
            </li>
          </ul>
        </section>

        <footer className="landing-footer">
          <span>Bulwark · MIT License</span>
          <span>
            <a href="#/app">Open dashboard</a>
          </span>
        </footer>
      </div>
    </div>
  );
}
