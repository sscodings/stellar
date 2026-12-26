interface HealthFactorRingProps {
  hf: number | null;
  triggerHf: number | null;
}

export function HealthFactorRing({ hf, triggerHf }: HealthFactorRingProps) {
  if (hf === null || !Number.isFinite(hf)) {
    return (
      <div className="hf-no-debt">
        <span className="mono">No debt</span>
      </div>
    );
  }

  let statusLabel: string;
  let toneCls: string;
  if (hf < 1) {
    statusLabel = "Liquidatable";
    toneCls = "ring-red";
  } else if (triggerHf !== null && hf < triggerHf) {
    statusLabel = "At risk";
    toneCls = "ring-amber";
  } else {
    statusLabel = "Safe";
    toneCls = "ring-green";
  }

  const r = 20;
  const circ = 2 * Math.PI * r;
  const pct = Math.max(0.05, Math.min(1, hf / 2.2));
  const dashOffset = circ * (1 - pct);

  return (
    <div className={`hf-ring-wrap ${toneCls}`}>
      <svg width="52" height="52" viewBox="0 0 52 52" aria-hidden="true">
        <circle cx="26" cy="26" r={r} className="hf-ring-track" />
        <circle
          cx="26"
          cy="26"
          r={r}
          className="hf-ring-fill"
          strokeDasharray={circ}
          strokeDashoffset={dashOffset}
          transform="rotate(-90 26 26)"
        />
      </svg>
      <div className="hf-ring-text">
        <span className="mono strong">{hf.toFixed(2)}</span>
        <span className="hf-ring-label">{statusLabel}</span>
      </div>
    </div>
  );
}
