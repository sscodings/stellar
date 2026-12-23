import { QuoteRow, deviationPct, formatPct, formatPrice14 } from "../oracle";

interface PriceBandProps {
  quotes: QuoteRow[];
  median14: bigint | null;
  bandOkBps: number;
  bandWarnBps: number;
}

/**
 * Horizontal SVG price-band visual centered on the median.
 * Displays +/- bandOk (GREEN) and +/- bandWarn (AMBER) zones, plotting each
 * source dot. Extreme outliers outside +/-5% pin cleanly to left/right overflow
 * rails with exact percentage callouts so the core bands remain legible.
 */
export function PriceBand({ quotes, median14, bandOkBps, bandWarnBps }: PriceBandProps) {
  if (!median14 || median14 <= 0n) {
    return (
      <div className="band-empty">
        No agreeing fresh median available to plot price bands.
      </div>
    );
  }

  const width = 760;
  const height = 148;
  const padX = 86;
  const innerW = width - padX * 2;
  const centerY = 76;
  const maxPct = Math.max(5, (bandWarnBps / 100) * 1.65);

  const okPct = bandOkBps / 100;
  const warnPct = bandWarnBps / 100;

  const toX = (pct: number) => {
    const clamped = Math.max(-maxPct, Math.min(maxPct, pct));
    return padX + ((clamped + maxPct) / (2 * maxPct)) * innerW;
  };

  const okLeft = toX(-okPct);
  const okRight = toX(okPct);
  const warnLeft = toX(-warnPct);
  const warnRight = toX(warnPct);
  const medX = toX(0);

  const plotted = quotes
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
        x: overflowLeft ? padX - 24 : overflowRight ? width - padX + 24 : toX(pct),
      };
    });

  // Separate labels vertically if dots are horizontally close
  const ordered = [...plotted].sort((a, b) => a.x - b.x);
  const labelOffsets = new Map<number, number>();
  let lastX = -999;
  let row = 0;
  for (const item of ordered) {
    if (Math.abs(item.x - lastX) < 92) {
      row = (row + 1) % 2;
    } else {
      row = 0;
    }
    labelOffsets.set(item.q.sourceIndex, row === 0 ? -24 : 30);
    lastX = item.x;
  }

  const inactive = quotes.filter((q) => q.status === 1 || q.status === 3);

  return (
    <div className="band-wrap">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="band-svg"
        role="img"
        aria-label="Source price deviation relative to median"
      >
        {/* Outer warn / outlier backdrop */}
        <rect
          x={padX}
          y={centerY - 18}
          width={innerW}
          height={36}
          rx={6}
          className="band-zone-outer"
        />
        {/* +/- 3% AMBER zone */}
        <rect
          x={warnLeft}
          y={centerY - 18}
          width={warnRight - warnLeft}
          height={36}
          className="band-zone-warn"
        />
        {/* +/- 1% GREEN zone */}
        <rect
          x={okLeft}
          y={centerY - 18}
          width={okRight - okLeft}
          height={36}
          className="band-zone-ok"
        />

        {/* Axis line */}
        <line x1={padX - 10} y1={centerY} x2={width - padX + 10} y2={centerY} className="band-axis" />

        {/* Dashed overflow rail guides */}
        <line x1={padX} y1={centerY - 28} x2={padX} y2={centerY + 28} className="band-rail" />
        <line
          x1={width - padX}
          y1={centerY - 28}
          x2={width - padX}
          y2={centerY + 28}
          className="band-rail"
        />

        {/* Median line */}
        <line x1={medX} y1={centerY - 30} x2={medX} y2={centerY + 30} className="band-median" />
        <text x={medX} y={height - 14} textAnchor="middle" className="band-tick-median">
          median ${formatPrice14(median14, 5)}
        </text>

        {/* Band tick labels */}
        <text x={warnLeft} y={height - 28} textAnchor="middle" className="band-tick">
          −{warnPct.toFixed(0)}%
        </text>
        <text x={okLeft} y={height - 28} textAnchor="middle" className="band-tick-ok">
          −{okPct.toFixed(0)}%
        </text>
        <text x={okRight} y={height - 28} textAnchor="middle" className="band-tick-ok">
          +{okPct.toFixed(0)}%
        </text>
        <text x={warnRight} y={height - 28} textAnchor="middle" className="band-tick">
          +{warnPct.toFixed(0)}%
        </text>
        <text x={padX - 24} y={centerY - 46} textAnchor="middle" className="band-tick">
          &lt;−{maxPct.toFixed(0)}%
        </text>
        <text x={width - padX + 24} y={centerY - 46} textAnchor="middle" className="band-tick">
          &gt;+{maxPct.toFixed(0)}%
        </text>

        {/* Source dots */}
        {plotted.map(({ q, pct, x, overflowLeft, overflowRight }) => {
          const isOutlier = q.status === 2;
          const dy = labelOffsets.get(q.sourceIndex) ?? -24;
          const label = `${overflowLeft ? "← " : ""}${q.name} ${formatPct(pct)}${overflowRight ? " →" : ""}`;
          return (
            <g key={q.sourceIndex} className={isOutlier ? "dot-outlier" : "dot-used"}>
              <line x1={x} y1={centerY} x2={x} y2={centerY + (dy > 0 ? 18 : -16)} className="dot-stem" />
              <circle cx={x} cy={centerY} r={isOutlier ? 8 : 7} className="dot-circle" />
              <text
                x={x}
                y={centerY + dy}
                textAnchor={overflowLeft ? "start" : overflowRight ? "end" : "middle"}
                dx={overflowLeft ? -26 : overflowRight ? 26 : 0}
                className="dot-label"
              >
                {label}
              </text>
            </g>
          );
        })}
      </svg>

      <div className="band-legend">
        <span><i className="swatch ok" /> ±{okPct.toFixed(1)}% GREEN band</span>
        <span><i className="swatch warn" /> ±{warnPct.toFixed(1)}% AMBER band</span>
        <span><i className="swatch outlier" /> Excluded outlier</span>
        {inactive.length > 0 && (
          <span className="legend-muted">
            Not plotted:{" "}
            {inactive.map((q) => `${q.name} (${q.status === 1 ? "stale" : "unavailable"})`).join(", ")}
          </span>
        )}
      </div>
    </div>
  );
}
