import {
  QuoteRow,
  STATUS_LABEL,
  deviationPct,
  formatPct,
  formatPrice14,
} from "../oracle";

interface PriceBandProps {
  quotes: QuoteRow[];
  median14: bigint | null;
  bandOkBps: number;
  bandWarnBps: number;
  priceDecimals?: number;
}

/**
 * Horizontal SVG price-band visual centered on the median.
 * Plots crisp numbered dots on the band with off-scale outliers clamped to
 * edge rails (`<-5%` / `>+5%`). Full source details (name, price, % deviation,
 * status color) live in a clean responsive legend row below so labels NEVER
 * overlap at 1280 px or 400 px for 2, 3, or 4 sources.
 */
export function PriceBand({
  quotes,
  median14,
  bandOkBps,
  bandWarnBps,
  priceDecimals = 5,
}: PriceBandProps) {
  const okPct = bandOkBps / 100;
  const warnPct = bandWarnBps / 100;
  const maxPct = Math.max(5, warnPct * 1.65);

  const width = 760;
  const height = 148;
  const padX = 76;
  const innerW = width - padX * 2;
  const centerY = 74;

  const toX = (pct: number) => {
    const clamped = Math.max(-maxPct, Math.min(maxPct, pct));
    return padX + ((clamped + maxPct) / (2 * maxPct)) * innerW;
  };

  const okLeft = toX(-okPct);
  const okRight = toX(okPct);
  const warnLeft = toX(-warnPct);
  const warnRight = toX(warnPct);
  const medX = toX(0);

  const plotted =
    median14 && median14 > 0n
      ? quotes
          .filter((q) => q.price14 > 0n && (q.status === 0 || q.status === 2))
          .map((q) => {
            const pct = deviationPct(q.price14, median14);
            const overflowLeft = pct < -maxPct;
            const overflowRight = pct > maxPct;
            return {
              q,
              pct,
              overflowLeft,
              overflowRight,
              x: overflowLeft
                ? padX - 22
                : overflowRight
                  ? width - padX + 22
                  : toX(pct),
            };
          })
      : [];

  // Fan coincident dots both vertically and horizontally so r=11 circles never overlap.
  const sortedByX = [...plotted].sort((a, b) => a.x - b.x);
  const dotPos = new Map<number, { x: number; y: number }>();
  const clusters: Array<typeof sortedByX> = [];
  for (const item of sortedByX) {
    const lastCluster = clusters[clusters.length - 1];
    if (lastCluster && Math.abs(item.x - lastCluster[0].x) < 28) {
      lastCluster.push(item);
    } else {
      clusters.push([item]);
    }
  }
  const yOffsets = [-20, 20, -36, 36];
  const xOffsets = [-14, 14, -26, 26];
  for (const cluster of clusters) {
    if (cluster.length === 1) {
      dotPos.set(cluster[0].q.sourceIndex, { x: cluster[0].x, y: centerY });
    } else {
      cluster.forEach((item, idx) => {
        const dx = xOffsets[idx % xOffsets.length];
        const dy = yOffsets[idx % yOffsets.length];
        dotPos.set(item.q.sourceIndex, {
          x: Math.max(24, Math.min(width - 24, item.x + dx)),
          y: centerY + dy,
        });
      });
    }
  }

  return (
    <div className="band-wrap">
      {!median14 || median14 <= 0n ? (
        <div className="band-empty">
          RED state — no agreeing fresh median available to plot price bands.
        </div>
      ) : (
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="band-svg"
          role="img"
          aria-label="Source price deviation relative to median"
        >
          <rect
            x={padX}
            y={centerY - 22}
            width={innerW}
            height={44}
            rx={8}
            className="band-zone-outer"
          />
          <rect
            x={warnLeft}
            y={centerY - 22}
            width={warnRight - warnLeft}
            height={44}
            className="band-zone-warn"
          />
          <rect
            x={okLeft}
            y={centerY - 22}
            width={okRight - okLeft}
            height={44}
            className="band-zone-ok"
          />

          <line
            x1={padX - 10}
            y1={centerY}
            x2={width - padX + 10}
            y2={centerY}
            className="band-axis"
          />
          <line x1={padX} y1={centerY - 28} x2={padX} y2={centerY + 28} className="band-rail" />
          <line
            x1={width - padX}
            y1={centerY - 28}
            x2={width - padX}
            y2={centerY + 28}
            className="band-rail"
          />
          <line
            x1={medX}
            y1={centerY - 30}
            x2={medX}
            y2={centerY + 30}
            className="band-median"
          />

          {/* Edge rail indicators */}
          <text x={padX - 22} y={centerY - 32} textAnchor="middle" className="band-tick">
            &lt;−{maxPct.toFixed(0)}%
          </text>
          <text x={width - padX + 22} y={centerY - 32} textAnchor="middle" className="band-tick">
            &gt;+{maxPct.toFixed(0)}%
          </text>

          {/* Scale ticks */}
          <text x={warnLeft} y={height - 14} textAnchor="middle" className="band-tick">
            −{warnPct.toFixed(0)}%
          </text>
          <text x={okLeft} y={height - 14} textAnchor="middle" className="band-tick-ok">
            −{okPct.toFixed(0)}%
          </text>
          <text x={medX} y={height - 14} textAnchor="middle" className="band-tick-median">
            median ${formatPrice14(median14, priceDecimals)}
          </text>
          <text x={okRight} y={height - 14} textAnchor="middle" className="band-tick-ok">
            +{okPct.toFixed(0)}%
          </text>
          <text x={warnRight} y={height - 14} textAnchor="middle" className="band-tick">
            +{warnPct.toFixed(0)}%
          </text>

          {/* Numbered markers (details in responsive row below — zero overlap!) */}
          {plotted.map(({ q, overflowLeft, overflowRight }) => {
            const isOutlier = q.status === 2;
            const pos = dotPos.get(q.sourceIndex) ?? { x: padX, y: centerY };
            const x = pos.x;
            const cy = pos.y;
            const tag = `${q.sourceIndex + 1}`;
            return (
              <g key={q.sourceIndex} className={isOutlier ? "dot-outlier" : "dot-used"}>
                <circle cx={x} cy={cy} r={11} className="dot-circle" />
                <text
                  x={x}
                  y={cy + 4}
                  textAnchor="middle"
                  className="dot-num"
                >
                  {tag}
                </text>
                {overflowLeft && (
                  <text x={x - 16} y={cy + 4} textAnchor="end" className="dot-arrow">
                    ←
                  </text>
                )}
                {overflowRight && (
                  <text x={x + 16} y={cy + 4} textAnchor="start" className="dot-arrow">
                    →
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      )}

      {/* Responsive source label row: always readable at 1280px and 400px */}
      <div className="band-cards">
        {quotes.map((q) => {
          const st = STATUS_LABEL[q.status];
          const hasPrice = q.price14 > 0n;
          const pct =
            hasPrice && median14 && median14 > 0n
              ? deviationPct(q.price14, median14)
              : null;
          return (
            <div key={q.sourceIndex} className={`band-card band-card-${st}`}>
              <span className={`band-num band-num-${st}`}>{q.sourceIndex + 1}</span>
              <div className="band-card-body">
                <div className="band-card-top">
                  <strong>
                    {q.name}
                    {q.isDemoAttacker && (
                      <span className="demo-badge">DEMO attacker</span>
                    )}
                  </strong>
                  <span className={`status-chip status-${st}`}>{st}</span>
                </div>
                <div className="band-card-meta mono">
                  <span>{hasPrice ? `$${formatPrice14(q.price14, priceDecimals)}` : "No quote"}</span>
                  {q.status === 1 ? (
                    <span>not counted</span>
                  ) : (
                    pct !== null && (
                      <span className={q.status === 2 ? "dev-outlier" : ""}>
                        {formatPct(pct)}
                      </span>
                    )
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      <div className="band-legend">
        <span><i className="swatch ok" /> ±{okPct.toFixed(1)}% GREEN band</span>
        <span><i className="swatch warn" /> ±{warnPct.toFixed(1)}% AMBER band</span>
        <span><i className="swatch outlier" /> Excluded outlier</span>
      </div>
    </div>
  );
}
