import { describe, expect, it } from "vitest";
import { matchBaseBullIndirectTrace } from "../src/external-work/bull-base-indirect-trace";

const addr = (byte: string) => "0x" + byte.repeat(20);
const topic = (byte: string) => "0x" + byte.repeat(32);
const BLANK = ["", "   ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];

function traceWith(leaf: Record<string, unknown>) {
  const terminalLog = {
    address: addr("cc"),
    topics: [topic("11")],
    data: "0x",
    position: 0,
  };
  return {
    type: "CALL",
    from: addr("aa"),
    to: addr("bb"),
    input: "0x12345678",
    value: "0x0",
    calls: [
      {
        type: "CALL",
        from: addr("bb"),
        to: addr("cc"),
        input: "0xabcdef01",
        value: "0x0",
        logs: [terminalLog],
        calls: [
          {
            type: "CALL",
            from: addr("cc"),
            to: addr("dd"),
            input: "0x",
            value: "0x0",
            ...leaf,
          },
        ],
      },
    ],
  };
}

const expected = {
  transaction_hash: topic("22"),
  block_hash: topic("33"),
  outer_from: addr("aa"),
  outer_to: addr("bb"),
  outer_input: "0x12345678",
  agreement: addr("cc"),
  token: addr("ee"),
  expected_input: "0xabcdef01",
  terminal_topic: topic("11"),
  credit_topic: topic("44"),
  transfer_topic: topic("55"),
  logs: [{ address: addr("cc"), topics: [topic("11")], data: "0x" }],
};

describe("indirect trace frame failure visibility", () => {
  it("accepts a visible frame error and revert reason", () => {
    const result = matchBaseBullIndirectTrace(
      traceWith({ error: "execution reverted", revertReason: "insufficient balance" }),
      expected,
    );
    expect(result.call_path).toEqual([0]);
  });

  it("refuses a blank-rendering frame error or revert reason", () => {
    for (const blank of BLANK) {
      expect(() => matchBaseBullIndirectTrace(traceWith({ error: blank }), expected)).toThrow();
      expect(() =>
        matchBaseBullIndirectTrace(
          traceWith({ error: "execution reverted", revertReason: blank }),
          expected,
        ),
      ).toThrow();
    }
  });
});
