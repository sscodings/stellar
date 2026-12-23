import { QuoteRow, deviationPct, formatPct, formatPrice14 } from "../oracle";

interface PriceBandProps {
  quotes: QuoteRow[];
  median14: bigint | null;
  bandOkBps: number;
  bandWarnBps: number;
}

const STAGGER_ROWS = [-48, -26, 32, 52];

/**
 * Horizontal SVG price-band visual centered on the median.
 * Displays +/- bandOk (GREEN) and +/- bandWarn (AMBER) zones, plotting each
 * source dot. Labels stagger across four vertical lanes when sources cluster
 * so agreeing quotes never overlap; outliers pin to overflow rails.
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
  const height = 178;
  const padX = 96;
  const innerW = width - padX * 2;
  const centerY = 88;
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

  // Assign non-overlapping vertical lanes greedily by proximity
  const ordered = [...plotted].sort((a, b) => a.x - b.x);
  const labelOffsets = new Map<number, number>();
  const laneLastX = STAGGER_ROWS.map(() => -9999);
  for (const item of ordered) {
    let chosen = 0;
    for (let lane = 0; lane < STAGGER_ROWS.length; lane++) {
      if (item.x - laneLastX[lane] > 145) {
        chosen = lane;
        break;
      }
      if (lane === STAGGER_ROWS.length - 1) {
        chosen = lane;
      }
    }
    laneLastX[chosen] = item.x;
    labelOffsets.set(item.q.sourceIndex, STAGGER_ROWS[chosen]);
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
        <rect
          x={padX}
          y={centerY - 16}
          width={innerW}
          height={32}
          rx={6}
          className="band-zone-outer"
        />
        <rect
          x={warnLeft}
          y={centerY - 16}
          width={warnRight - warnLeft}
          height={32}
          className="band-zone-warn"
        />
        <rect
          x={okLeft}
          y={centerY - 16}
          width={okRight - okLeft}
          height={32}
          className="band-zone-ok"
        />

        <line x1={padX - 10} y1={centerY} x2={width - padX + 10} y2={centerY} className="band-axis" />
        <line x1={padX} y1={centerY - 22} x2={padX} y2={centerY + 22} className="band-rail" />
        <line
          x1={width - padX}
          y1={centerY - 22}
          x2={width - padX}
          y2={centerY + 22}
          className="band-rail"
        />

        <line x1={medX} y1={centerY - 22} x2={medX} y2={centerY + 22} className="band-median" />
        <text x={medX} y={height - 6} textAnchor="middle" className="band-tick-median">
          median ${formatPrice14(median14, 5)}
        </text>

        <text x={warnLeft} y={height - 20} textAnchor="middle" className="band-tick">
          −{warnPct.toFixed(0)}%
        </text>
        <text x={okLeft} y={height - 20} textAnchor="middle" className="band-tick-ok">
          −{okPct.toFixed(0)}%
        </text>
        <text x={okRight} y={height - 20} textAnchor="middle" className="band-tick-ok">
          +{okPct.toFixed(0)}%
        </text>
        <text x={warnRight} y={height - 20} textAnchor="middle" className="band-tick">
          +{warnPct.toFixed(0)}%
        </text>
        <text x={padX - 24} y={centerY - 60} textAnchor="middle" className="band-tick">
          &lt;−{maxPct.toFixed(0)}%
        </text>
        <text x={width - padX + 24} y={centerY - 60} textAnchor="middle" className="band-tick">
          &gt;+{maxPct.toFixed(0)}%
        </text>

        {plotted.map(({ q, pct, x, overflowLeft, overflowRight }) => {
          const isOutlier = q.status === 2;
          const dy = labelOffsets.get(q.sourceIndex) ?? -26;
          const label = `${overflowLeft ? "← " : ""}${q.name} ${formatPct(pct)}${overflowRight ? " →" : ""}`;
          const stemEnd = dy > 0 ? centerY + dy - 12 : centerY + dy + 5;
          return (
            <g key={q.sourceIndex} className={isOutlier ? "dot-outlier" : "dot-used"}>
              <line x1={x} y1={centerY} x2={x} y2={stemEnd} className="dot-stem" />
              <circle cx={x} cy={centerY} r={isOutlier ? 8 : 6.5} className="dot-circle" />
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
