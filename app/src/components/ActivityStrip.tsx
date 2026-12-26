import { useState } from "react";

export interface ActivityItem {
  id: string;
  kind: "Live" | "Saved testnet run";
  tsIso: string;
  summary: string;
  txHash?: string;
  explorerUrl?: string;
}

interface ActivityStripProps {
  items: ActivityItem[];
}

function shortHash(h: string): string {
  if (h.length <= 12) return h;
  return `${h.slice(0, 6)}…${h.slice(-4)}`;
}

export function ActivityStrip({ items }: ActivityStripProps) {
  const [expanded, setExpanded] = useState(false);
  const newestFirst = [...items].slice(0, 5);

  if (newestFirst.length === 0) {
    return null;
  }

  return (
    <section className="activity-strip" aria-label="Recent activity">
      <div className="activity-head">
        <div className="activity-title">
          <span className="eyebrow" style={{ marginRight: 10 }}>
            Activity
          </span>
          <span className="activity-latest">
            <span className={`activity-tag tag-${newestFirst[0].kind === "Live" ? "live" : "saved"}`}>
              {newestFirst[0].kind}
            </span>
            {newestFirst[0].summary}
          </span>
        </div>
        {newestFirst.length > 1 && (
          <button
            type="button"
            className="btn-ghost small"
            onClick={() => setExpanded((e) => !e)}
          >
            {expanded ? "Hide" : `Show ${newestFirst.length} items`}
          </button>
        )}
      </div>

      {expanded && (
        <ul className="activity-list">
          {newestFirst.map((item) => (
            <li key={item.id} className="activity-row">
              <span className={`activity-tag tag-${item.kind === "Live" ? "live" : "saved"}`}>
                {item.kind}
              </span>
              <span className="activity-summary">{item.summary}</span>
              <span className="activity-meta mono">
                <span>{new Date(item.tsIso).toLocaleTimeString()}</span>
                {item.txHash && item.explorerUrl && (
                  <a href={item.explorerUrl} target="_blank" rel="noreferrer">
                    {shortHash(item.txHash)} ↗
                  </a>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
