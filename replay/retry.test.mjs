import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  getRetryCount,
  isRetryableError,
  pollTransaction,
  resetRetryCount,
  sendAndConfirmSorobanTx,
  withRetry,
} from "./retry.mjs";

const noopSleep = async () => {};

describe("isRetryableError", () => {
  it("retries on fetch failed, socket, timeout, HTTP 429 and 5xx", () => {
    assert.equal(isRetryableError(new Error("fetch failed")), true);
    assert.equal(isRetryableError(Object.assign(new Error("boom"), { code: "ECONNRESET" })), true);
    assert.equal(isRetryableError(Object.assign(new Error("boom"), { code: "ETIMEDOUT" })), true);
    assert.equal(isRetryableError(Object.assign(new Error("timeout"), { name: "AbortError" })), true);
    assert.equal(isRetryableError(Object.assign(new Error("rate"), { response: { status: 429 } })), true);
    assert.equal(isRetryableError(Object.assign(new Error("bad gw"), { status: 502 })), true);
    assert.equal(isRetryableError(Object.assign(new Error("unavail"), { statusCode: 503 })), true);
  });

  it("does not retry on contract errors, simulation failures, failed txs, or HTTP 400/404", () => {
    assert.equal(isRetryableError(new Error("Simulation failed: HostError: Error(Contract, #1205)")), false);
    assert.equal(isRetryableError(new Error("Error(WasmVm, InvalidAction)")), false);
    assert.equal(isRetryableError(new Error("Transaction abc123 FAILED: tx_failed")), false);
    assert.equal(isRetryableError(new Error("sendTransaction ERROR: {}")), false);
    assert.equal(isRetryableError(Object.assign(new Error("not found"), { response: { status: 404 } })), false);
    assert.equal(isRetryableError(Object.assign(new Error("bad req"), { status: 400 })), false);
  });
});

describe("withRetry", () => {
  it("retries on transient network errors with exponential backoff and jitter", async () => {
    resetRetryCount();
    const delays = [];
    let calls = 0;
    const result = await withRetry(
      async () => {
        calls += 1;
        if (calls < 3) throw new Error("fetch failed");
        return "ok";
      },
      {
        label: "test-read",
        maxAttempts: 5,
        baseDelayMs: 1000,
        random: () => 0.5, // factor 0.75
        sleep: async (ms) => {
          delays.push(ms);
        },
        onRetry: () => {},
      }
    );
    assert.equal(result, "ok");
    assert.equal(calls, 3);
    assert.deepEqual(delays, [750, 1500]);
    assert.equal(getRetryCount(), 2);
  });

  it("does not retry on contract errors", async () => {
    resetRetryCount();
    let calls = 0;
    await assert.rejects(
      () =>
        withRetry(
          async () => {
            calls += 1;
            throw new Error("HostError: Error(Contract, #1211)");
          },
          { maxAttempts: 5, sleep: noopSleep, onRetry: () => {} }
        ),
      /Error\(Contract, #1211\)/
    );
    assert.equal(calls, 1);
    assert.equal(getRetryCount(), 0);
  });

  it("gives up after maxAttempts on persistent network errors", async () => {
    resetRetryCount();
    let calls = 0;
    await assert.rejects(
      () =>
        withRetry(
          async () => {
            calls += 1;
            throw new Error("fetch failed");
          },
          { maxAttempts: 4, baseDelayMs: 10, sleep: noopSleep, onRetry: () => {} }
        ),
      /fetch failed/
    );
    assert.equal(calls, 4);
    assert.equal(getRetryCount(), 3);
  });
});

describe("pollTransaction & sendAndConfirmSorobanTx", () => {
  it("retries getTransaction on transient fetch failed and returns real SUCCESS", async () => {
    let calls = 0;
    const server = {
      getTransaction: async () => {
        calls += 1;
        if (calls === 1) throw new Error("fetch failed");
        if (calls === 2) return { status: "NOT_FOUND" };
        return { status: "SUCCESS", ledger: 123 };
      },
    };
    const res = await pollTransaction(server, "deadbeef1234", {
      maxPolls: 5,
      intervalMs: 1,
      sleep: noopSleep,
      retryOpts: { baseDelayMs: 1, sleep: noopSleep, onRetry: () => {} },
    });
    assert.equal(res.status, "SUCCESS");
    assert.equal(calls, 3);
  });

  it("resolves uncertain sendTransaction by checking hash instead of resubmitting", async () => {
    let sendCalls = 0;
    let getCalls = 0;
    const fakeTx = {
      hash: () => Buffer.from("abcdef0123456789", "hex"),
      source: "GABC",
      sequence: "42",
    };
    const server = {
      sendTransaction: async () => {
        sendCalls += 1;
        throw new Error("fetch failed");
      },
      getTransaction: async () => {
        getCalls += 1;
        return { status: "SUCCESS", ledger: 999 };
      },
      getAccount: async () => {
        throw new Error("should not even need getAccount when tx resolved");
      },
    };
    const out = await sendAndConfirmSorobanTx(server, fakeTx, {
      sleep: noopSleep,
      onRetry: () => {},
      retryOpts: { baseDelayMs: 1, sleep: noopSleep, onRetry: () => {} },
    });
    assert.equal(sendCalls, 1);
    assert.equal(getCalls, 1);
    assert.equal(out.res.status, "SUCCESS");
    assert.equal(out.hash, "abcdef0123456789");
  });

  it("never retries a FAILED transaction", async () => {
    let sendCalls = 0;
    const fakeTx = {
      hash: () => Buffer.from("11223344", "hex"),
      source: "GABC",
      sequence: "10",
    };
    const server = {
      sendTransaction: async () => {
        sendCalls += 1;
        return { status: "PENDING", hash: "11223344" };
      },
      getTransaction: async () => ({ status: "FAILED" }),
    };
    await assert.rejects(
      () =>
        sendAndConfirmSorobanTx(server, fakeTx, {
          sleep: noopSleep,
          onRetry: () => {},
          retryOpts: { baseDelayMs: 1, sleep: noopSleep, onRetry: () => {} },
        }),
      /FAILED/
    );
    assert.equal(sendCalls, 1);
  });

  it("does not resubmit when sendTransaction errored and account sequence already advanced", async () => {
    let sendCalls = 0;
    const fakeTx = {
      hash: () => Buffer.from("99887766", "hex"),
      source: "GABC",
      sequence: "50",
    };
    const server = {
      sendTransaction: async () => {
        sendCalls += 1;
        throw new Error("socket hang up");
      },
      getTransaction: async () => ({ status: "NOT_FOUND" }),
      getAccount: async () => ({ sequenceNumber: () => "50" }),
    };
    await assert.rejects(
      () =>
        sendAndConfirmSorobanTx(server, fakeTx, {
          maxPolls: 2,
          uncertainPolls: 1,
          sleep: noopSleep,
          onRetry: () => {},
          retryOpts: { baseDelayMs: 1, sleep: noopSleep, onRetry: () => {} },
        }),
      /did not confirm/
    );
    assert.equal(sendCalls, 1);
  });
});
