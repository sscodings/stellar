import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  evaluateS1Verdict,
  evaluateS2Verdict,
  evaluateS3Verdict,
  evaluateS4Verdict,
  hasContractError,
  hasWasmVmInvalidAction,
} from "./verdict.mjs";

describe("hasContractError", () => {
  it("matches exact Soroban contract error code", () => {
    assert.equal(hasContractError("Simulation failed: HostError: Error(Contract, #1205)", 1205), true);
    assert.equal(hasContractError("Error(Contract,#1211)", 1211), true);
    assert.equal(hasContractError("Error(Contract, #12050)", 1205), false);
    assert.equal(hasContractError("Request timed out", 1205), false);
    assert.equal(hasContractError(undefined, 1205), false);
  });
});

describe("evaluateS1Verdict", () => {
  it("returns POOL DRAINED when oversized borrow succeeds on Pool A", () => {
    assert.equal(
      evaluateS1Verdict({
        pool: "A",
        borrowAttempt: { attemptedUsd: 939141, succeeded: true, txHash: "abc" },
        normalBorrow: null,
      }),
      "POOL DRAINED"
    );
  });

  it("returns POOL DRAINED when oversized borrow succeeds on Pool B", () => {
    assert.equal(
      evaluateS1Verdict({
        pool: "B",
        borrowAttempt: { attemptedUsd: 939141, succeeded: true, txHash: "abc" },
        normalBorrow: null,
      }),
      "POOL DRAINED"
    );
  });

  it("returns ATTACK BLOCKED on Pool B when oversized borrow fails with #1205 and normal borrow succeeds", () => {
    assert.equal(
      evaluateS1Verdict({
        pool: "B",
        borrowAttempt: {
          attemptedUsd: 939141,
          succeeded: false,
          error: "Simulation failed: HostError: Error(Contract, #1205)",
        },
        normalBorrow: { attemptedUsd: 9000, succeeded: true, txHash: "def" },
      }),
      "ATTACK BLOCKED"
    );
  });

  it("returns FAILED TO RUN on Pool A even if borrow fails with #1205", () => {
    assert.equal(
      evaluateS1Verdict({
        pool: "A",
        borrowAttempt: {
          attemptedUsd: 939141,
          succeeded: false,
          error: "Simulation failed: HostError: Error(Contract, #1205)",
        },
        normalBorrow: { attemptedUsd: 9000, succeeded: true, txHash: "def" },
      }),
      "FAILED TO RUN"
    );
  });

  it("returns FAILED TO RUN on RPC timeout", () => {
    assert.equal(
      evaluateS1Verdict({
        pool: "B",
        borrowAttempt: {
          attemptedUsd: 939141,
          succeeded: false,
          error: "Transaction abc did not confirm: NOT_FOUND (RPC timeout)",
        },
        normalBorrow: { attemptedUsd: 9000, succeeded: true, txHash: "def" },
      }),
      "FAILED TO RUN"
    );
  });

  it("returns FAILED TO RUN on wrong error code", () => {
    assert.equal(
      evaluateS1Verdict({
        pool: "B",
        borrowAttempt: {
          attemptedUsd: 939141,
          succeeded: false,
          error: "Simulation failed: HostError: Error(Contract, #1200)",
        },
        normalBorrow: { attemptedUsd: 9000, succeeded: true, txHash: "def" },
      }),
      "FAILED TO RUN"
    );
  });

  it("returns FAILED TO RUN when normal borrow fails", () => {
    assert.equal(
      evaluateS1Verdict({
        pool: "B",
        borrowAttempt: {
          attemptedUsd: 939141,
          succeeded: false,
          error: "Simulation failed: HostError: Error(Contract, #1205)",
        },
        normalBorrow: {
          attemptedUsd: 9000,
          succeeded: false,
          error: "Simulation failed: HostError: Error(WasmVm, InvalidAction)",
        },
      }),
      "FAILED TO RUN"
    );
  });

  it("returns FAILED TO RUN when normal borrow is missing on Pool B", () => {
    assert.equal(
      evaluateS1Verdict({
        pool: "B",
        borrowAttempt: {
          attemptedUsd: 939141,
          succeeded: false,
          error: "Simulation failed: HostError: Error(Contract, #1205)",
        },
        normalBorrow: null,
      }),
      "FAILED TO RUN"
    );
  });
});

describe("evaluateS2Verdict", () => {
  it("returns ALICE LIQUIDATABLE when auction succeeds", () => {
    assert.equal(
      evaluateS2Verdict({
        auctionAttempt: { succeeded: true, txHash: "xyz" },
        afterDropHealthFactor: 0.9735,
      }),
      "ALICE LIQUIDATABLE"
    );
  });

  it("returns ALICE SAFE when auction fails with #1211 and HF >= 1", () => {
    assert.equal(
      evaluateS2Verdict({
        auctionAttempt: {
          succeeded: false,
          error: "Simulation failed: HostError: Error(Contract, #1211)",
        },
        afterDropHealthFactor: 1.77,
      }),
      "ALICE SAFE"
    );
    assert.equal(
      evaluateS2Verdict({
        auctionAttempt: {
          succeeded: false,
          error: "Simulation failed: HostError: Error(Contract, #1211)",
        },
        afterDropHealthFactor: 1.0,
      }),
      "ALICE SAFE"
    );
  });

  it("returns FAILED TO RUN on RPC timeout", () => {
    assert.equal(
      evaluateS2Verdict({
        auctionAttempt: {
          succeeded: false,
          error: "fetch failed: ETIMEDOUT",
        },
        afterDropHealthFactor: 1.77,
      }),
      "FAILED TO RUN"
    );
  });

  it("returns FAILED TO RUN on wrong error code", () => {
    assert.equal(
      evaluateS2Verdict({
        auctionAttempt: {
          succeeded: false,
          error: "Simulation failed: HostError: Error(Contract, #1205)",
        },
        afterDropHealthFactor: 1.77,
      }),
      "FAILED TO RUN"
    );
  });

  it("returns FAILED TO RUN when #1211 occurs but HF < 1", () => {
    assert.equal(
      evaluateS2Verdict({
        auctionAttempt: {
          succeeded: false,
          error: "Simulation failed: HostError: Error(Contract, #1211)",
        },
        afterDropHealthFactor: 0.9735,
      }),
      "FAILED TO RUN"
    );
  });

  it("returns FAILED TO RUN when HF is null or NaN", () => {
    assert.equal(
      evaluateS2Verdict({
        auctionAttempt: {
          succeeded: false,
          error: "Simulation failed: HostError: Error(Contract, #1211)",
        },
        afterDropHealthFactor: null,
      }),
      "FAILED TO RUN"
    );
    assert.equal(
      evaluateS2Verdict({
        auctionAttempt: {
          succeeded: false,
          error: "Simulation failed: HostError: Error(Contract, #1211)",
        },
        afterDropHealthFactor: Number.NaN,
      }),
      "FAILED TO RUN"
    );
  });
});

describe("hasWasmVmInvalidAction", () => {
  it("matches Error(WasmVm, InvalidAction)", () => {
    assert.equal(
      hasWasmVmInvalidAction("Simulation failed: HostError: Error(WasmVm, InvalidAction)"),
      true
    );
    assert.equal(
      hasWasmVmInvalidAction("Simulation failed: HostError: Error(Contract, #1205)"),
      false
    );
    assert.equal(hasWasmVmInvalidAction(undefined), false);
  });
});

describe("evaluateS3Verdict", () => {
  it("returns BLOCKED: NO SECOND SOURCE when tier is RED, lastprice is null, and borrow fails with InvalidAction", () => {
    assert.equal(
      evaluateS3Verdict({
        tierName: "RED",
        lastprice: null,
        borrowAttempt: {
          attemptedUsd: 939141,
          succeeded: false,
          error: "Simulation failed: HostError: Error(WasmVm, InvalidAction)",
        },
      }),
      "BLOCKED: NO SECOND SOURCE"
    );
  });

  it("returns FAILED TO RUN if tier is not RED", () => {
    assert.equal(
      evaluateS3Verdict({
        tierName: "AMBER",
        lastprice: null,
        borrowAttempt: {
          attemptedUsd: 939141,
          succeeded: false,
          error: "Simulation failed: HostError: Error(WasmVm, InvalidAction)",
        },
      }),
      "FAILED TO RUN"
    );
  });

  it("returns FAILED TO RUN if lastprice is not null", () => {
    assert.equal(
      evaluateS3Verdict({
        tierName: "RED",
        lastprice: 1.06,
        borrowAttempt: {
          attemptedUsd: 939141,
          succeeded: false,
          error: "Simulation failed: HostError: Error(WasmVm, InvalidAction)",
        },
      }),
      "FAILED TO RUN"
    );
  });

  it("returns FAILED TO RUN on wrong error code or RPC timeout", () => {
    assert.equal(
      evaluateS3Verdict({
        tierName: "RED",
        lastprice: null,
        borrowAttempt: {
          attemptedUsd: 939141,
          succeeded: false,
          error: "Simulation failed: HostError: Error(Contract, #1205)",
        },
      }),
      "FAILED TO RUN"
    );
    assert.equal(
      evaluateS3Verdict({
        tierName: "RED",
        lastprice: null,
        borrowAttempt: {
          attemptedUsd: 939141,
          succeeded: false,
          error: "fetch failed: ETIMEDOUT",
        },
      }),
      "FAILED TO RUN"
    );
  });

  it("returns FAILED TO RUN if borrow succeeded", () => {
    assert.equal(
      evaluateS3Verdict({
        tierName: "RED",
        lastprice: null,
        borrowAttempt: {
          attemptedUsd: 939141,
          succeeded: true,
          txHash: "abc",
        },
      }),
      "FAILED TO RUN"
    );
  });
});

describe("evaluateS4Verdict", () => {
  it("returns DEFENDED when repaid > 0 and hfAfterDefend >= 1.59", () => {
    assert.equal(evaluateS4Verdict({ repaid: 1015.625, hfAfterDefend: 1.6 }), "DEFENDED");
  });
  it("returns FAILED TO RUN when repaid is 0", () => {
    assert.equal(evaluateS4Verdict({ repaid: 0, hfAfterDefend: 1.6 }), "FAILED TO RUN");
  });
  it("returns FAILED TO RUN when hfAfterDefend is below 1.59", () => {
    assert.equal(evaluateS4Verdict({ repaid: 500, hfAfterDefend: 1.4 }), "FAILED TO RUN");
  });
  it("returns FAILED TO RUN when hfAfterDefend is null", () => {
    assert.equal(evaluateS4Verdict({ repaid: 500, hfAfterDefend: null }), "FAILED TO RUN");
  });
});
