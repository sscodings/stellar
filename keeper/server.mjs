import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runChaosAction } from "./lib.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const RESULTS_DIR = path.join(ROOT_DIR, "replay/results");

const PORT = Number(process.env.PORT || 8787);
const HOST = "127.0.0.1";
const ALLOWED_ORIGINS = new Set([
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:4173",
  "http://127.0.0.1:4173",
]);

let busy = false;
let replayState = {
  running: false,
  job: null,
  pool: null,
  logLines: [],
  startedAt: null,
  finishedAt: null,
  exitCode: null,
};

function setCors(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function sendJson(res, code, body) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 4096) {
        reject(new Error("Body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function readJsonIfExists(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function startReplayJob(job, pool, scriptPath, args = []) {
  replayState = {
    running: true,
    job,
    pool,
    logLines: [`[server] starting ${job}${pool ? ` (Pool ${pool})` : ""}...`],
    startedAt: new Date().toISOString(),
    finishedAt: null,
    exitCode: null,
  };

  const child = spawn(process.execPath, [scriptPath, ...args], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      NODE_OPTIONS:
        process.env.NODE_OPTIONS ||
        "--dns-result-order=ipv4first --no-network-family-autoselection",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const appendLines = (chunk) => {
    const text = chunk.toString("utf8");
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) {
        replayState.logLines.push(line);
        if (replayState.logLines.length > 200) {
          replayState.logLines.shift();
        }
      }
    }
  };

  child.stdout.on("data", appendLines);
  child.stderr.on("data", appendLines);
  child.on("close", (code) => {
    replayState.running = false;
    replayState.exitCode = code;
    replayState.finishedAt = new Date().toISOString();
    replayState.logLines.push(`[server] finished with exit code ${code}`);
    busy = false;
  });
  child.on("error", (err) => {
    replayState.running = false;
    replayState.exitCode = -1;
    replayState.finishedAt = new Date().toISOString();
    replayState.logLines.push(`[server] spawn error: ${err.message}`);
    busy = false;
  });
}

const server = http.createServer(async (req, res) => {
  setCors(req, res);

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);

  if (req.method === "GET" && url.pathname === "/health") {
    sendJson(res, 200, { ok: true, network: "testnet", busy, replayRunning: replayState.running });
    return;
  }

  if (req.method === "GET" && url.pathname === "/replay/status") {
    sendJson(res, 200, { ok: true, ...replayState });
    return;
  }

  if (req.method === "GET" && url.pathname === "/replay/results") {
    sendJson(res, 200, {
      ok: true,
      s1A: readJsonIfExists(path.join(RESULTS_DIR, "s1-A.json")),
      s1B: readJsonIfExists(path.join(RESULTS_DIR, "s1-B.json")),
      s2A: readJsonIfExists(path.join(RESULTS_DIR, "s2-A.json")),
      s2B: readJsonIfExists(path.join(RESULTS_DIR, "s2-B.json")),
      s3B: readJsonIfExists(path.join(RESULTS_DIR, "s3-B.json")),
      shield: readJsonIfExists(path.join(RESULTS_DIR, "shield.json")),
      experiments: readJsonIfExists(path.join(RESULTS_DIR, "experiments.json")),
    });
    return;
  }

  // POST /replay/s1?pool=A|B, /replay/s2?pool=A|B, /replay/s3, /replay/reset, /replay/shield
  const replayMatch = /^\/replay\/(s1|s2|s3|reset|shield)$/.exec(url.pathname);
  if (req.method === "POST" && replayMatch) {
    if (busy || replayState.running) {
      sendJson(res, 409, { ok: false, error: "Another transaction or replay job is already running." });
      return;
    }
    const job = replayMatch[1];
    if (job === "reset" || job === "shield" || job === "s3") {
      busy = true;
      startReplayJob(job, job === "s3" ? "B" : null, path.join(ROOT_DIR, `replay/${job}.mjs`));
      sendJson(res, 202, { ok: true, ...replayState });
      return;
    }
    const pool = (url.searchParams.get("pool") || "").toUpperCase();
    if (pool !== "A" && pool !== "B") {
      sendJson(res, 400, { ok: false, error: "Missing or invalid ?pool=A|B query param." });
      return;
    }
    busy = true;
    startReplayJob(job, pool, path.join(ROOT_DIR, `replay/${job}.mjs`), [pool]);
    sendJson(res, 202, { ok: true, ...replayState });
    return;
  }

  const match = /^\/chaos\/(spike|drop|stale|reset)$/.exec(url.pathname);
  if (req.method === "POST" && match) {
    if (busy || replayState.running) {
      sendJson(res, 409, { ok: false, error: "Another transaction or replay job is already in flight." });
      return;
    }
    const action = match[1];
    busy = true;
    try {
      const body = await readBody(req);
      const arg =
        action === "spike"
          ? body.factor ?? 100
          : action === "drop"
            ? body.percent ?? 45
            : undefined;
      const targetAsset = body.asset ? String(body.asset).toUpperCase() : "BTCDEMO";
      console.log(`[chaos-server] executing ${action} on ${targetAsset}${arg !== undefined ? ` (${arg})` : ""}...`);
      const result = await runChaosAction(action, arg, targetAsset);
      console.log(`[chaos-server] confirmed ${action} (${targetAsset}) tx=${result.txHash}`);
      sendJson(res, 200, result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[chaos-server] failed ${action}: ${msg}`);
      sendJson(res, 500, { ok: false, error: msg });
    } finally {
      busy = false;
    }
    return;
  }

  sendJson(res, 404, { ok: false, error: "Not found" });
});

server.listen(PORT, HOST, () => {
  console.log(`Bulwark local keeper server listening on http://${HOST}:${PORT}`);
  console.log(`CORS allowed origins: ${[...ALLOWED_ORIGINS].join(", ")}`);
  console.log("Endpoints: GET /health, POST /chaos/{spike|drop|stale|reset}");
  console.log("           GET /replay/{status|results}, POST /replay/{s1|s2}?pool=A|B, POST /replay/{s3|reset|shield}");
});
