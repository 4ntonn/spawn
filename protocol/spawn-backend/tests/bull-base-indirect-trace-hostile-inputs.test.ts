import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import { matchBaseBullIndirectTrace } from "../src/external-work/bull-base-indirect-trace";

const OUTER_FROM = "0x1111111111111111111111111111111111111111";
const OUTER_TO = "0x2222222222222222222222222222222222222222";
const AGREEMENT = "0x3333333333333333333333333333333333333333";
const TOKEN = "0x4444444444444444444444444444444444444444";
const HASH = "0x" + "a".repeat(64);
const TOPIC = "0x" + "b".repeat(64);

function makeExpected() {
  return {
    transaction_hash: HASH,
    block_hash: HASH,
    outer_from: OUTER_FROM,
    outer_to: OUTER_TO,
    outer_input: "0x1234",
    agreement: AGREEMENT,
    token: TOKEN,
    expected_input: "0x5678",
    terminal_topic: TOPIC,
    credit_topic: "0x" + "c".repeat(64),
    transfer_topic: "0x" + "d".repeat(64),
    logs: [],
  };
}

function expectMismatch(fn: () => unknown) {
  try {
    fn();
    expect.unreachable("expected BULL_BASE_TRACE_EVIDENCE_MISMATCH");
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe("BULL_BASE_TRACE_EVIDENCE_MISMATCH");
    expect((err as DomainError).status).toBe(409);
  }
}

describe("matchBaseBullIndirectTrace hostile trace input guards", () => {
  it("normalizes revoked proxies and throwing getters at root, nested calls, and logs to 409 BULL_BASE_TRACE_EVIDENCE_MISMATCH", () => {
    const expected = makeExpected();
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    const throwingMessageError = Object.defineProperty({}, "message", {
      enumerable: true,
      get() {
        throw new RangeError("message getter failed");
      },
    });

    // Revoked proxy as root frame
    expectMismatch(() => matchBaseBullIndirectTrace(revocable.proxy, expected));

    for (const hostile of [revocable.proxy, throwingMessageError, new TypeError("getter boom")]) {
      // Throwing getter on root frame
      const throwingRoot = Object.defineProperty(
        {
          from: OUTER_FROM,
          to: OUTER_TO,
          input: "0x1234",
          value: "0x0",
          calls: [],
          logs: [],
        },
        "type",
        {
          enumerable: true,
          get() {
            throw hostile;
          },
        },
      );
      expectMismatch(() => matchBaseBullIndirectTrace(throwingRoot, expected));

      // Throwing getter inside nested calls[0]
      const throwingNestedCall = Object.defineProperty(
        { from: OUTER_TO, to: AGREEMENT, input: "0x5678", value: "0x0" },
        "type",
        {
          enumerable: true,
          get() {
            throw hostile;
          },
        },
      );
      expectMismatch(() =>
        matchBaseBullIndirectTrace(
          {
            type: "CALL",
            from: OUTER_FROM,
            to: OUTER_TO,
            input: "0x1234",
            value: "0x0",
            calls: [throwingNestedCall],
            logs: [],
          },
          expected,
        ),
      );

      // Throwing getter inside logs[0]
      const throwingLog = Object.defineProperty(
        { topics: [TOPIC], data: "0x", position: 0 },
        "address",
        {
          enumerable: true,
          get() {
            throw hostile;
          },
        },
      );
      expectMismatch(() =>
        matchBaseBullIndirectTrace(
          {
            type: "CALL",
            from: OUTER_FROM,
            to: OUTER_TO,
            input: "0x1234",
            value: "0x0",
            calls: [],
            logs: [throwingLog],
          },
          expected,
        ),
      );
    }
  });
});
