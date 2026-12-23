import http from "node:http";
import { runChaosAction } from "./lib.mjs";

const PORT = Number(process.env.PORT || 8787);
const HOST = "127.0.0.1";
const ALLOWED_ORIGINS = new Set([
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:4173",
  "http://127.0.0.1:4173",
]);

let busy = false;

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

const server = http.createServer(async (req, res) => {
  setCors(req, res);

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);

  if (req.method === "GET" && url.pathname === "/health") {
    sendJson(res, 200, { ok: true, network: "testnet", busy });
    return;
  }

  const match = /^\/chaos\/(spike|drop|stale|reset)$/.exec(url.pathname);
  if (req.method === "POST" && match) {
    if (busy) {
      sendJson(res, 409, { ok: false, error: "Another transaction is already in flight." });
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
      console.log(`[chaos-server] executing ${action}${arg !== undefined ? ` (${arg})` : ""}...`);
      const result = await runChaosAction(action, arg);
      console.log(`[chaos-server] confirmed ${action} tx=${result.txHash}`);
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
  console.log(`Bulwark local chaos server listening on http://${HOST}:${PORT}`);
  console.log(`CORS allowed origins: ${[...ALLOWED_ORIGINS].join(", ")}`);
  console.log("Endpoints: GET /health, POST /chaos/{spike|drop|stale|reset}");
});
