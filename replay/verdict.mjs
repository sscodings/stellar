/**
 * Pure verdict evaluation functions for S1 and S2 exploit replay scripts.
 */

export function hasContractError(errorMessage, code) {
  if (typeof errorMessage !== "string") return false;
  const re = new RegExp(`Error\\(Contract,\\s*#${code}\\)`);
  return re.test(errorMessage);
}

/**
 * Evaluate S1 (YieldBlox Over-Borrow Replay) verdict.
 *
 * - "POOL DRAINED": oversized borrow succeeded.
 * - "ATTACK BLOCKED" (Pool B only): oversized borrow failed with Error(Contract, #1205)
 *   AND normalBorrow succeeded.
 * - "FAILED TO RUN": everything else.
 */
export function evaluateS1Verdict({ pool, borrowAttempt, normalBorrow }) {
  if (borrowAttempt?.succeeded === true) {
    return "POOL DRAINED";
  }

  if (
    pool === "B" &&
    borrowAttempt?.succeeded === false &&
    hasContractError(borrowAttempt.error, 1205) &&
    normalBorrow?.succeeded === true
  ) {
    return "ATTACK BLOCKED";
  }

  return "FAILED TO RUN";
}

/**
 * Evaluate S2 (Wrongful Liquidation Replay) verdict.
 *
 * - "ALICE LIQUIDATABLE": liquidation auction was created.
 * - "ALICE SAFE": auction failed with Error(Contract, #1211)
 *   AND afterDropHealthFactor is at least 1.
 * - "FAILED TO RUN": everything else.
 */
export function evaluateS2Verdict({ auctionAttempt, afterDropHealthFactor }) {
  if (auctionAttempt?.succeeded === true) {
    return "ALICE LIQUIDATABLE";
  }

  if (
    auctionAttempt?.succeeded === false &&
    hasContractError(auctionAttempt.error, 1211) &&
    typeof afterDropHealthFactor === "number" &&
    Number.isFinite(afterDropHealthFactor) &&
    afterDropHealthFactor >= 1
  ) {
    return "ALICE SAFE";
  }

  return "FAILED TO RUN";
}

export function hasWasmVmInvalidAction(errorMessage) {
  if (typeof errorMessage !== "string") return false;
  return /Error\(WasmVm,\s*InvalidAction\)/.test(errorMessage);
}

/**
 * Evaluate S3 (Single-Source RED Fail-Closed Replay) verdict.
 *
 * - "BLOCKED: NO SECOND SOURCE": tier is "RED", lastprice is null (None),
 *   AND borrowAttempt failed with Error(WasmVm, InvalidAction).
 * - "FAILED TO RUN": everything else.
 */
export function evaluateS3Verdict({ tierName, lastprice, borrowAttempt }) {
  if (
    tierName === "RED" &&
    lastprice === null &&
    borrowAttempt?.succeeded === false &&
    hasWasmVmInvalidAction(borrowAttempt.error)
  ) {
    return "BLOCKED: NO SECOND SOURCE";
  }

  return "FAILED TO RUN";
}

/**
 * Evaluate S4 (Honest Crash — Shield Defense) verdict.
 *
 * - "DEFENDED": defend() repaid > 0 and restored HF to >= 1.59.
 * - "FAILED TO RUN": everything else.
 */
export function evaluateS4Verdict({ repaid, hfAfterDefend }) {
  if (
    typeof repaid === "number" &&
    Number.isFinite(repaid) &&
    repaid > 0 &&
    typeof hfAfterDefend === "number" &&
    Number.isFinite(hfAfterDefend) &&
    hfAfterDefend >= 1.59
  ) {
    return "DEFENDED";
  }

  return "FAILED TO RUN";
}
