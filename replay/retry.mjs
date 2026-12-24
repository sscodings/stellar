/**
 * Shared retry & transaction-confirmation helpers for Soroban RPC and Horizon calls.
 * Zero external dependencies so both replay/ and keeper/ can import this single module.
 */

const NON_RETRYABLE_PATTERNS = [
  /HostError/i,
  /Error\(Contract,/i,
  /Error\(WasmVm,/i,
  /Error\(Auth,/i,
  /Error\(Budget,/i,
  /Error\(Storage,/i,
  /Error\(Context,/i,
  /Simulation (error|failed)/i,
  /Transaction [0-9a-f]+ FAILED/i,
  /sendTransaction ERROR/i,
  /tx_failed/i,
  /tx_bad_auth/i,
  /tx_bad_seq/i,
  /tx_insufficient/i,
];

const RETRYABLE_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNABORTED",
  "ERR_NETWORK",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "FETCH_ERROR",
]);

const RETRYABLE_NAMES = new Set(["AbortError", "TimeoutError"]);

const RETRYABLE_MESSAGE_PATTERNS = [
  /fetch failed/i,
  /network error/i,
  /socket hang up/i,
  /timed?\s*out/i,
  /econnreset/i,
  /econnrefused/i,
  /etimedout/i,
  /eai_again/i,
  /enotfound/i,
  /temporary failure/i,
  /rate limit/i,
  /too many requests/i,
  /service unavailable/i,
  /bad gateway/i,
  /gateway timeout/i,
  /status code 429/i,
  /status code 5\d\d/i,
  /\bHTTP\s+429\b/i,
  /\bHTTP\s+5\d\d\b/i,
];

let totalRetries = 0;

export function getRetryCount() {
  return totalRetries;
}

export function resetRetryCount() {
  totalRetries = 0;
}

export function extractHttpStatus(err) {
  const candidates = [
    err?.status,
    err?.statusCode,
    err?.response?.status,
    err?.cause?.status,
    err?.cause?.statusCode,
  ];
  for (const c of candidates) {
    if (typeof c === "number" && Number.isFinite(c) && c >= 100 && c <= 599) {
      return c;
    }
  }
  return null;
}

/**
 * Determine whether an error is transient (network, timeout, HTTP 429 or 5xx)
 * and safe to retry. Never retries contract errors, simulation errors,
 * failed transactions, or HTTP 4xx (other than 429).
 */
export function isRetryableError(err) {
  if (!err) return false;
  if (err.retryable === false) return false;

  const msg = `${err.message ?? ""} ${err.cause?.message ?? ""}`;
  for (const pat of NON_RETRYABLE_PATTERNS) {
    if (pat.test(msg)) return false;
  }

  const status = extractHttpStatus(err);
  if (status !== null) {
    return status === 429 || (status >= 500 && status <= 599);
  }

  const code = err.code ?? err.cause?.code ?? err.errno;
  if (typeof code === "string" && RETRYABLE_CODES.has(code)) {
    return true;
  }

  if (typeof err.name === "string" && RETRYABLE_NAMES.has(err.name)) {
    return true;
  }

  for (const pat of RETRYABLE_MESSAGE_PATTERNS) {
    if (pat.test(msg)) return true;
  }

  return false;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultOnRetry({ label, attempt, maxAttempts, delayMs, error }) {
  const status = extractHttpStatus(error);
  const detail = status !== null ? `HTTP ${status}` : error?.message || String(error);
  console.warn(
    `[retry] ${label} attempt ${attempt}/${maxAttempts} failed (${detail}); retrying in ${delayMs}ms...`
  );
}

/**
 * Execute `fn` with exponential backoff and jitter on retryable errors only.
 */
export async function withRetry(fn, opts = {}) {
  const {
    label = "rpc",
    maxAttempts = 5,
    baseDelayMs = 1000,
    maxDelayMs = 16000,
    jitter = true,
    sleep = defaultSleep,
    random = Math.random,
    onRetry = defaultOnRetry,
    shouldRetry = isRetryableError,
  } = opts;

  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts || !shouldRetry(err)) {
        throw err;
      }
      totalRetries += 1;
      const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const delayMs = jitter ? Math.round(cap * (0.5 + random() * 0.5)) : cap;
      if (onRetry) {
        onRetry({ label, attempt, maxAttempts, delayMs, error: err });
      }
      await sleep(delayMs);
    }
  }
  throw lastErr;
}

/**
 * Poll `server.getTransaction(hash)` using `withRetry` for each poll RPC call.
 * Returns the real transaction status (`SUCCESS`, `FAILED`, or last `NOT_FOUND`).
 */
export async function pollTransaction(server, hash, opts = {}) {
  const { maxPolls = 45, intervalMs = 1500, sleep = defaultSleep, retryOpts = {} } = opts;
  let res = await withRetry(() => server.getTransaction(hash), {
    label: `getTransaction(${hash.slice(0, 8)})`,
    ...retryOpts,
  });
  let tries = 0;
  while (res.status === "NOT_FOUND" && tries < maxPolls) {
    await sleep(intervalMs);
    res = await withRetry(() => server.getTransaction(hash), {
      label: `getTransaction(${hash.slice(0, 8)})`,
      ...retryOpts,
    });
    tries += 1;
  }
  return res;
}

/**
 * Safely send a pre-signed Soroban transaction and resolve its real on-chain status.
 * Computes the transaction hash deterministically BEFORE calling `sendTransaction`.
 * Never resubmits a transaction with a new sequence number or one that may have landed:
 * - If `sendTransaction` throws a retryable network/timeout/5xx/429 error, looks up
 *   the hash first and inspects the account sequence before deciding.
 * - Only resends the EXACT SAME signed envelope when the RPC explicitly returned
 *   `TRY_AGAIN_LATER` (or when `getTransaction(hash)` is still `NOT_FOUND` AND the
 *   account sequence has not advanced).
 * - Never retries `ERROR` or `FAILED` transaction outcomes.
 */
export async function sendAndConfirmSorobanTx(server, preparedTx, opts = {}) {
  const {
    maxSendAttempts = 3,
    maxPolls = 45,
    pollIntervalMs = 1500,
    uncertainPolls = 10,
    baseDelayMs = 1500,
    sleep = defaultSleep,
    retryOpts = {},
    onRetry = defaultOnRetry,
  } = opts;

  const expectedHash = preparedTx.hash().toString("hex");
  const senderPub = preparedTx.source;
  const txSeq = BigInt(preparedTx.sequence);

  let hashToPoll = expectedHash;
  let settledRes = null;

  for (let sendAttempt = 1; sendAttempt <= maxSendAttempts; sendAttempt++) {
    let sendRes;
    try {
      sendRes = await server.sendTransaction(preparedTx);
    } catch (err) {
      if (!isRetryableError(err)) {
        throw err;
      }
      totalRetries += 1;
      onRetry?.({
        label: `sendTransaction(${expectedHash.slice(0, 8)})`,
        attempt: sendAttempt,
        maxAttempts: maxSendAttempts,
        delayMs: baseDelayMs,
        error: err,
      });

      // Uncertainty check: look up the hash FIRST before any resend.
      const check = await pollTransaction(server, expectedHash, {
        maxPolls: uncertainPolls,
        intervalMs: pollIntervalMs,
        sleep,
        retryOpts,
      });
      if (check.status === "SUCCESS" || check.status === "FAILED") {
        settledRes = check;
        break;
      }

      // Check whether the account sequence already moved past/to this tx.
      const acctNow = await withRetry(() => server.getAccount(senderPub), {
        label: "getAccount(post-send)",
        ...retryOpts,
      });
      if (BigInt(acctNow.sequenceNumber()) >= txSeq) {
        // A transaction with this sequence (likely ours) already landed; do NOT resubmit.
        hashToPoll = expectedHash;
        settledRes = await pollTransaction(server, hashToPoll, {
          maxPolls,
          intervalMs: pollIntervalMs,
          sleep,
          retryOpts,
        });
        break;
      }

      if (sendAttempt >= maxSendAttempts) {
        throw new Error(
          `sendTransaction(${expectedHash}) remained uncertain after ${sendAttempt} attempts: ${err.message}`
        );
      }
      await sleep(baseDelayMs * 2 ** (sendAttempt - 1));
      continue;
    }

    hashToPoll = sendRes.hash || expectedHash;
    if (sendRes.status === "ERROR") {
      throw new Error(`sendTransaction ERROR: ${JSON.stringify(sendRes.errorResult)}`);
    }
    if (sendRes.status === "PENDING" || sendRes.status === "DUPLICATE") {
      break;
    }
    if (sendRes.status === "TRY_AGAIN_LATER") {
      // Check hash just in case, then resend the exact same signed envelope with backoff.
      const check = await pollTransaction(server, hashToPoll, {
        maxPolls: 2,
        intervalMs: pollIntervalMs,
        sleep,
        retryOpts,
      });
      if (check.status === "SUCCESS" || check.status === "FAILED") {
        settledRes = check;
        break;
      }
      if (sendAttempt >= maxSendAttempts) {
        throw new Error(`sendTransaction(${hashToPoll}) stayed TRY_AGAIN_LATER after ${sendAttempt} attempts`);
      }
      totalRetries += 1;
      const delayMs = baseDelayMs * 2 ** (sendAttempt - 1);
      onRetry?.({
        label: `sendTransaction(${hashToPoll.slice(0, 8)})`,
        attempt: sendAttempt,
        maxAttempts: maxSendAttempts,
        delayMs,
        error: new Error("TRY_AGAIN_LATER"),
      });
      await sleep(delayMs);
      continue;
    }
    break;
  }

  const res =
    settledRes ??
    (await pollTransaction(server, hashToPoll, {
      maxPolls,
      intervalMs: pollIntervalMs,
      sleep,
      retryOpts,
    }));

  if (res.status === "SUCCESS") {
    return { hash: hashToPoll, res };
  }
  if (res.status === "FAILED") {
    throw new Error(
      `Transaction ${hashToPoll} FAILED: ${JSON.stringify(
        res.resultXdr?.toXDR?.("base64") || res.status
      )}`
    );
  }
  throw new Error(
    `Transaction ${hashToPoll} did not confirm (${res.status}); check explorer before retrying`
  );
}
