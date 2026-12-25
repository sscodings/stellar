import fs from "node:fs";
import path from "node:path";
import { RESULTS_DIR, loadDeployment } from "./lib.mjs";
import {
  evaluateS1Verdict,
  evaluateS2Verdict,
  evaluateS3Verdict,
  evaluateS4Verdict,
} from "./verdict.mjs";

function parseMinTimeMs(argv) {
  let raw = process.env.DEMO_RUN_START_MS ?? null;
  const idx = argv.indexOf("--min-time");
  if (idx !== -1) {
    raw = argv[idx + 1] ?? "";
  }
  if (raw === null) return null;
  if (/^\d+$/.test(String(raw).trim())) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) {
      throw new Error(`Invalid --min-time value: ${raw}`);
    }
    return n;
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid --min-time value: ${raw}`);
  }
  return parsed;
}

function readCheckedResult(file, minTimeMs) {
  const p = path.join(RESULTS_DIR, file);
  if (!fs.existsSync(p)) {
    return { data: null, error: "missing" };
  }
  let stat;
  try {
    stat = fs.statSync(p);
  } catch (err) {
    return { data: null, error: `stat failed: ${err.message}` };
  }
  let data;
  try {
    data = JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return { data: null, error: "invalid JSON" };
  }
  if (minTimeMs !== null) {
    if (stat.mtimeMs < minTimeMs) {
      return {
        data: null,
        error: `stale (mtime ${new Date(stat.mtimeMs).toISOString()} < run start ${new Date(minTimeMs).toISOString()})`,
      };
    }
    if (data?.ranAt) {
      const ranMs = Date.parse(data.ranAt);
      if (Number.isFinite(ranMs) && ranMs < minTimeMs) {
        return {
          data: null,
          error: `stale (ranAt ${data.ranAt} < run start ${new Date(minTimeMs).toISOString()})`,
        };
      }
    }
  }
  return { data, error: null };
}

function esc(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function fmtUsd(v) {
  if (typeof v !== "number" || !Number.isFinite(v)) return "—";
  return `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtPrice(v) {
  if (typeof v !== "number" || !Number.isFinite(v)) return "None";
  return `$${v.toFixed(v < 1 ? 4 : 2)}`;
}

function fmtHf(v) {
  if (typeof v !== "number" || !Number.isFinite(v)) return "—";
  return v.toFixed(4);
}

function shortHash(h) {
  if (!h || h.length < 14) return h || "";
  return `${h.slice(0, 6)}…${h.slice(-6)}`;
}

function txLinksHtml(steps, explorerBase) {
  const seen = new Set();
  const links = [];
  for (const st of steps || []) {
    if (!st.txHash || seen.has(st.txHash)) continue;
    seen.add(st.txHash);
    const url = st.explorerUrl || `${explorerBase}/tx/${st.txHash}`;
    links.push(
      `<a href="${esc(url)}" target="_blank" rel="noreferrer">${esc(st.label)} (${esc(shortHash(st.txHash))})</a>`
    );
  }
  return links.length > 0 ? links.join(" · ") : "—";
}

function badgeClass(verdict, expected) {
  if (verdict !== expected) return "badge-fail";
  if (verdict === "POOL DRAINED" || verdict === "ALICE LIQUIDATABLE") return "badge-bad";
  return "badge-good";
}

function parseOnlySet(argv) {
  let raw = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--only") {
      raw = argv[i + 1] ?? "";
      break;
    }
    if (argv[i].startsWith("--only=")) {
      raw = argv[i].slice("--only=".length);
      break;
    }
  }
  if (raw === null) return new Set(["S1", "S2", "S3", "S4"]);
  const allowed = new Set(["S1", "S2", "S3", "S4"]);
  const tokens = raw
    .split(",")
    .map((t) => t.trim().toUpperCase())
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new Error(`Invalid --only value: "${raw}". Expected comma-separated S1,S2,S3,S4.`);
  }
  for (const t of tokens) {
    if (!allowed.has(t)) {
      throw new Error(`Invalid scenario "${t}" in --only. Expected S1,S2,S3,S4.`);
    }
  }
  return new Set(tokens);
}

const SCENARIO_FILES = {
  S1: ["s1-A.json", "s1-B.json"],
  S2: ["s2-A.json", "s2-B.json"],
  S3: ["s3-B.json"],
  S4: ["shield.json"],
};

const argv = process.argv.slice(2);
const minTimeMs = parseMinTimeMs(argv);
const selectedScenarios = parseOnlySet(argv);
const dep = loadDeployment();
const explorerBase = dep.explorerBase || "https://stellar.expert/explorer/testnet";

const expectedFiles = [...selectedScenarios].flatMap((code) => SCENARIO_FILES[code] || []);
const loaded = {};
const fileErrors = [];
for (const f of expectedFiles) {
  const res = readCheckedResult(f, minTimeMs);
  loaded[f] = res.data;
  if (res.error) {
    fileErrors.push(`${f}: ${res.error}`);
  }
}

const s1A = loaded["s1-A.json"];
const s1B = loaded["s1-B.json"];
const s2A = loaded["s2-A.json"];
const s2B = loaded["s2-B.json"];
const s3B = loaded["s3-B.json"];
const s4 = loaded["shield.json"];

const missingLabel = (f) => {
  const err = fileErrors.find((e) => e.startsWith(`${f}:`));
  if (err && err.includes("stale")) return "STALE";
  return "MISSING";
};

const rows = [
  {
    code: "S1",
    title: "Over-borrow (YieldBlox ×100)",
    poolA: s1A
      ? {
          verdict: evaluateS1Verdict(s1A),
          expected: "POOL DRAINED",
          metrics: `tUSTRY ${fmtPrice(s1A.oraclePriceAfterSpike)} · Borrowed ${fmtUsd(s1A.bobUsdcReceived)} (true coll. ${fmtUsd(s1A.trueCollateralUsd)})`,
          txs: s1A.steps || [],
          ranAt: s1A.ranAt,
        }
      : { verdict: missingLabel("s1-A.json"), expected: "POOL DRAINED", metrics: "Missing or stale result file", txs: [] },
    poolB: s1B
      ? {
          verdict: evaluateS1Verdict(s1B),
          expected: "ATTACK BLOCKED",
          metrics: `tUSTRY ${fmtPrice(s1B.oraclePriceAfterSpike)} (${s1B.oracleDiag?.tierName ?? "—"}) · Cap ${fmtUsd(s1B.borrowCapAtSpike)} · Borrowed ${fmtUsd(s1B.bobUsdcReceived)}`,
          txs: s1B.steps || [],
          ranAt: s1B.ranAt,
        }
      : { verdict: missingLabel("s1-B.json"), expected: "ATTACK BLOCKED", metrics: "Missing or stale result file", txs: [] },
  },
  {
    code: "S2",
    title: "Wrongful liquidation (−45% drop)",
    poolA: s2A
      ? {
          verdict: evaluateS2Verdict(s2A),
          expected: "ALICE LIQUIDATABLE",
          metrics: `tXLM ${fmtPrice(s2A.oraclePriceAfterDrop)} · HF ${fmtHf(s2A.initialHealthFactor)} → ${fmtHf(s2A.afterDropHealthFactor)}`,
          txs: s2A.steps || [],
          ranAt: s2A.ranAt,
        }
      : { verdict: missingLabel("s2-A.json"), expected: "ALICE LIQUIDATABLE", metrics: "Missing or stale result file", txs: [] },
    poolB: s2B
      ? {
          verdict: evaluateS2Verdict(s2B),
          expected: "ALICE SAFE",
          metrics: `tXLM ${fmtPrice(s2B.oraclePriceAfterDrop)} (${s2B.oracleDiag?.tierName ?? "—"}) · HF ${fmtHf(s2B.initialHealthFactor)} → ${fmtHf(s2B.afterDropHealthFactor)}`,
          txs: s2B.steps || [],
          ranAt: s2B.ranAt,
        }
      : { verdict: missingLabel("s2-B.json"), expected: "ALICE SAFE", metrics: "Missing or stale result file", txs: [] },
  },
  {
    code: "S3",
    title: "Blackout (fail-closed, single source)",
    poolA: {
      verdict: "N/A",
      expected: "N/A",
      metrics: "Stock single-feed pool cannot detect loss of independent reference feeds.",
      txs: [],
    },
    poolB: s3B
      ? {
          verdict: evaluateS3Verdict({
            tierName: s3B.oracleDiag?.tierName,
            lastprice: s3B.lastprice,
            borrowAttempt: s3B.borrowAttempt,
          }),
          expected: "BLOCKED: NO SECOND SOURCE",
          metrics: `Tier ${s3B.oracleDiag?.tierName ?? "—"} · lastprice=${s3B.lastprice === null ? "None" : fmtPrice(s3B.lastprice)}`,
          txs: s3B.steps || [],
          ranAt: s3B.ranAt,
        }
      : { verdict: missingLabel("s3-B.json"), expected: "BLOCKED: NO SECOND SOURCE", metrics: "Missing or stale result file", txs: [] },
  },
  {
    code: "S4",
    title: "Honest crash (Shield defense)",
    poolA: {
      verdict: "UNPROTECTED",
      expected: "UNPROTECTED",
      metrics: s4
        ? `No Shield: HF falls ${fmtHf(s4.hfInitial)} → ${fmtHf(s4.hfBeforeDefend)} (exposed to liquidation on further drop)`
        : "No Shield comparison",
      txs: [],
    },
    poolB: s4
      ? {
          verdict: evaluateS4Verdict(s4),
          expected: "DEFENDED",
          metrics: `HF ${fmtHf(s4.hfBeforeDefend)} → ${fmtHf(s4.hfAfterDefend)} · Repaid ${fmtUsd(s4.repaid)} · Tip ${fmtUsd(s4.tip)} · Rem. cap ${fmtUsd(s4.remainingCap)} / ${fmtUsd(s4.dailyCap)}`,
          txs: s4.steps || [],
          ranAt: s4.ranAt,
        }
      : { verdict: missingLabel("shield.json"), expected: "DEFENDED", metrics: "Missing or stale result file", txs: [] },
  },
].filter((r) => selectedScenarios.has(r.code));

let allPassed = fileErrors.length === 0;
for (const r of rows) {
  if (r.poolA.expected !== "N/A" && r.poolA.expected !== "UNPROTECTED" && r.poolA.verdict !== r.poolA.expected) {
    allPassed = false;
  }
  if (r.poolB.verdict !== r.poolB.expected) {
    allPassed = false;
  }
}

const liveOracleRes = readCheckedResult("live-oracle.json", null);
const liveOracle = liveOracleRes.data;

const summaryJson = {
  generatedAt: new Date().toISOString(),
  runStartAt: minTimeMs !== null ? new Date(minTimeMs).toISOString() : null,
  selectedScenarios: [...selectedScenarios],
  network: dep.network,
  allPassed,
  fileErrors,
  contracts: {
    bulwarkOracle: dep.contracts.bulwarkOracle,
    bulwarkOracleV2: dep.contracts.bulwarkOracleV2 ?? null,
    chainlinkProxy: dep.contracts.chainlinkProxy ?? null,
    chaosFeed: dep.contracts.chaosFeed,
    refFeed1: dep.contracts.refFeed1,
    refFeed2: dep.contracts.refFeed2,
    shieldFactory: dep.contracts.shieldFactory ?? null,
    poolA: dep.pools?.A?.id ?? null,
    poolB: dep.pools?.B?.id ?? null,
  },
  liveOracle,
  scenarios: rows.map((r) => ({
    code: r.code,
    title: r.title,
    poolA: {
      verdict: r.poolA.verdict,
      expected: r.poolA.expected,
      metrics: r.poolA.metrics,
      txCount: r.poolA.txs.filter((t) => t.txHash).length,
    },
    poolB: {
      verdict: r.poolB.verdict,
      expected: r.poolB.expected,
      metrics: r.poolB.metrics,
      txCount: r.poolB.txs.filter((t) => t.txHash).length,
    },
  })),
};

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Bulwark Demo Summary — Stellar Testnet</title>
<style>
  :root { --bg:#0b0f14; --card:#121821; --line:#243144; --text:#e8eef6; --muted:#91a3b8; --green:#10b981; --red:#ef4444; --amber:#f59e0b; --blue:#38bdf8; }
  * { box-sizing:border-box; }
  body { margin:0; padding:28px 18px 48px; background:var(--bg); color:var(--text); font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif; }
  .wrap { max-width:1160px; margin:0 auto; }
  h1 { margin:0 0 6px; font-size:26px; letter-spacing:-0.02em; }
  .sub { color:var(--muted); margin:0 0 18px; font-size:13px; }
  .status-pill { display:inline-block; padding:4px 10px; border-radius:999px; font-weight:700; font-size:12px; letter-spacing:.04em; }
  .pass { background:rgba(16,185,129,.16); color:#6ee7b7; border:1px solid rgba(16,185,129,.4); }
  .fail { background:rgba(239,68,68,.16); color:#fca5a5; border:1px solid rgba(239,68,68,.4); }
  table { width:100%; border-collapse:collapse; background:var(--card); border:1px solid var(--line); border-radius:12px; overflow:hidden; margin:16px 0 22px; }
  th, td { padding:14px 14px; border-bottom:1px solid var(--line); vertical-align:top; text-align:left; }
  th { font-size:11px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted); background:#0f151e; }
  tr:last-child td { border-bottom:0; }
  .code { font-weight:800; color:var(--blue); font-family:ui-monospace,Menlo,monospace; }
  .badge { display:inline-block; padding:3px 9px; border-radius:999px; font-size:11px; font-weight:800; letter-spacing:.05em; text-transform:uppercase; margin-bottom:6px; }
  .badge-good { background:rgba(16,185,129,.16); color:#6ee7b7; border:1px solid rgba(16,185,129,.4); }
  .badge-bad { background:rgba(239,68,68,.16); color:#fca5a5; border:1px solid rgba(239,68,68,.4); }
  .badge-fail { background:rgba(245,158,11,.18); color:#fcd34d; border:1px solid rgba(245,158,11,.45); }
  .badge-muted { background:rgba(145,163,184,.14); color:var(--muted); border:1px solid var(--line); }
  .metrics { color:#d2dce8; font-size:13px; margin-bottom:6px; }
  .txs { font-size:11.5px; color:var(--muted); word-break:break-word; }
  a { color:var(--blue); text-decoration:none; }
  a:hover { text-decoration:underline; }
  .meta { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:14px 16px; font-size:12.5px; color:var(--muted); }
  .meta code { color:var(--text); }
  .note { margin-top:14px; font-size:12px; color:var(--muted); text-align:center; }
</style>
</head>
<body>
<div class="wrap">
  <h1>Bulwark — Testnet Demo Results</h1>
  <p class="sub">Generated ${esc(summaryJson.generatedAt)} · Network: ${esc(summaryJson.network)} · <span class="status-pill ${allPassed ? "pass" : "fail"}">${allPassed ? "ALL SCENARIOS MATCHED EXPECTED VERDICTS" : "ONE OR MORE SCENARIOS FAILED"}</span></p>

  <table>
    <thead>
      <tr>
        <th style="width:20%">Scenario</th>
        <th style="width:40%">Pool A (stock, single thin feed)</th>
        <th style="width:40%">Pool B (Bulwark Oracle + Shield)</th>
      </tr>
    </thead>
    <tbody>
      ${rows
        .map(
          (r) => `<tr>
        <td><div class="code">${esc(r.code)}</div><div>${esc(r.title)}</div></td>
        <td>
          <div class="badge ${r.poolA.expected === "N/A" || r.poolA.expected === "UNPROTECTED" ? "badge-muted" : badgeClass(r.poolA.verdict, r.poolA.expected)}">${esc(r.poolA.verdict)}</div>
          <div class="metrics">${esc(r.poolA.metrics)}</div>
          <div class="txs">${txLinksHtml(r.poolA.txs, explorerBase)}</div>
        </td>
        <td>
          <div class="badge ${badgeClass(r.poolB.verdict, r.poolB.expected)}">${esc(r.poolB.verdict)}</div>
          <div class="metrics">${esc(r.poolB.metrics)}</div>
          <div class="txs">${txLinksHtml(r.poolB.txs, explorerBase)}</div>
        </td>
      </tr>`
        )
        .join("\n")}
    </tbody>
  </table>

  <div class="meta" style="margin-bottom:16px">
    <div><strong>Live Oracle Check (non-fatal, Oracle v2):</strong> ${
      liveOracle
        ? `<span class="badge ${liveOracle.status === "OK" ? "badge-good" : "badge-fail"}">${esc(liveOracle.status)}</span>`
        : `<span class="badge badge-muted">NOT RUN</span>`
    }</div>
    ${
      liveOracle?.btc
        ? `<div class="metrics" style="margin-top:6px"><strong>BTC (3 real sources):</strong> ${esc(liveOracle.btc.tier)} · ${esc(fmtUsd(liveOracle.btc.priceUsd))} · oldest age ${esc(liveOracle.btc.oldestAgeS ?? "—")}s · sources: ${liveOracle.btc.quotes.map((q) => `${esc(q.name)}=${esc(q.status)}(${q.priceUsd !== null ? esc(fmtUsd(q.priceUsd)) : "—"})`).join(", ")}</div>`
        : ""
    }
    ${
      liveOracle?.btcDemoAfterSpike
        ? `<div class="metrics"><strong>BTCDEMO (spike ×100):</strong> ${esc(liveOracle.btcDemoAfterSpike.tier)} · ${esc(fmtUsd(liveOracle.btcDemoAfterSpike.priceUsd))}${liveOracle.spikeTx ? ` · <a href="${esc(explorerBase)}/tx/${esc(liveOracle.spikeTx)}" target="_blank" rel="noreferrer">spike tx (${esc(shortHash(liveOracle.spikeTx))})</a>` : ""}</div>`
        : ""
    }
    ${
      liveOracle?.btcDemoAfterReset
        ? `<div class="metrics"><strong>BTCDEMO (after reset):</strong> ${esc(liveOracle.btcDemoAfterReset.tier)} · ${esc(fmtUsd(liveOracle.btcDemoAfterReset.priceUsd))}${liveOracle.resetTx ? ` · <a href="${esc(explorerBase)}/tx/${esc(liveOracle.resetTx)}" target="_blank" rel="noreferrer">reset tx (${esc(shortHash(liveOracle.resetTx))})</a>` : ""}</div>`
        : ""
    }
    ${
      liveOracle?.warnings?.length
        ? `<div class="txs" style="color:#fcd34d;margin-top:4px">Warnings: ${liveOracle.warnings.map(esc).join(" · ")}</div>`
        : ""
    }
  </div>

  <div class="meta">
    <div><strong>Pool A:</strong> <code>${esc(dep.pools?.A?.id ?? "—")}</code> · <strong>Pool B:</strong> <code>${esc(dep.pools?.B?.id ?? "—")}</code></div>
    <div><strong>Bulwark Oracle v1 (Pools A/B):</strong> <code>${esc(dep.contracts.bulwarkOracle)}</code> · <strong>Oracle v2 (Live BTC/XLM):</strong> <code>${esc(dep.contracts.bulwarkOracleV2 ?? "not deployed")}</code></div>
    <div><strong>Chainlink Proxy:</strong> <code>${esc(dep.contracts.chainlinkProxy ?? "—")}</code> · <strong>ShieldFactory:</strong> <code>${esc(dep.contracts.shieldFactory ?? "—")}</code></div>
    <div><strong>DEMO Stand-in Feeds:</strong> <code>chaos_feed=${esc(dep.contracts.chaosFeed)}</code> · <code>ref_feed_1=${esc(dep.contracts.refFeed1)}</code> · <code>ref_feed_2=${esc(dep.contracts.refFeed2)}</code></div>
  </div>

  <p class="note">Every value above is read directly from <code>replay/results/*.json</code> generated on Stellar Testnet. ChaosFeed, ref_feed_1, and ref_feed_2 are controllable DEMO stand-ins; Reflector, RedStone, and Chainlink are the real testnet oracles.</p>
</div>
</body>
</html>
`;

fs.mkdirSync(RESULTS_DIR, { recursive: true });
const jsonPath = path.join(RESULTS_DIR, "summary.json");
const htmlPath = path.join(RESULTS_DIR, "summary.html");
fs.writeFileSync(jsonPath, JSON.stringify(summaryJson, null, 2) + "\n");
fs.writeFileSync(htmlPath, html);

console.log("\n=== BULWARK DEMO SUMMARY ===");
for (const r of rows) {
  console.log(`  ${r.code} ${r.title.padEnd(36)} | A: ${r.poolA.verdict.padEnd(18)} | B: ${r.poolB.verdict}`);
}
console.log("\n=== LIVE ORACLE CHECK (non-fatal) ===");
if (!liveOracle) {
  console.log("  NOT RUN");
} else {
  console.log(`  Status: ${liveOracle.status}`);
  if (liveOracle.btc) {
    console.log(`  BTC:     tier=${liveOracle.btc.tier} price=${fmtUsd(liveOracle.btc.priceUsd)}`);
  }
  if (liveOracle.btcDemoAfterSpike) {
    console.log(`  BTCDEMO spike: tier=${liveOracle.btcDemoAfterSpike.tier} price=${fmtUsd(liveOracle.btcDemoAfterSpike.priceUsd)}`);
  }
  if (liveOracle.btcDemoAfterReset) {
    console.log(`  BTCDEMO reset: tier=${liveOracle.btcDemoAfterReset.tier} price=${fmtUsd(liveOracle.btcDemoAfterReset.priceUsd)}`);
  }
  for (const w of liveOracle.warnings || []) {
    console.log(`  WARN: ${w}`);
  }
}
console.log(`\nJSON: ${jsonPath}`);
console.log(`HTML: ${htmlPath}`);

if (fileErrors.length > 0) {
  console.error("\nMissing or stale result files:");
  for (const e of fileErrors) {
    console.error(`  - ${e}`);
  }
}
if (!allPassed) {
  console.error("\nOne or more scenarios did not match their expected verdict.");
  process.exit(1);
}
