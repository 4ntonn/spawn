import { describe, expect, it } from "vitest";
import {
  deliverCorrection,
  type CorrectionClaim,
  type CorrectionDeliveryPort,
} from "../src/backroom-privacy/knowledge-correction-delivery";

/** A claimed queue row whose packet is not an object is invalid retained state.
 * Like a digest mismatch, it must be held for operator recovery, without a
 * dispatch, instead of throwing on every reclaim of the same lease. */
function port(claimed: unknown) {
  const calls: string[] = [];
  const value: CorrectionDeliveryPort = {
    async claim() {
      calls.push("claim");
      return claimed as CorrectionClaim;
    },
    async dispatch() {
      calls.push("dispatch");
      return null;
    },
    async authenticate() {
      calls.push("authenticate");
      return false;
    },
    async complete() {
      calls.push("complete");
      return false;
    },
    async retry() {
      calls.push("retry");
      return true;
    },
    async hold() {
      calls.push("hold");
      return true;
    },
  };
  return { port: value, calls };
}

describe("deliverCorrection with a malformed claimed packet", () => {
  for (const [label, packet] of [
    ["missing", undefined],
    ["null", null],
    ["a string", "notice"],
  ] as const) {
    it(`holds a claim whose packet is ${label}`, async () => {
      const claimed =
        packet === undefined ? { fence: "fence-1" } : { fence: "fence-1", packet };
      const { port: p, calls } = port(claimed);
      await expect(deliverCorrection(p)).resolves.toBe("held");
      expect(calls).toEqual(["claim", "hold"]);
    });
  }

  it("reports stale when the host no longer owns the malformed claim", async () => {
    const { port: p, calls } = port({ fence: "fence-1", packet: null });
    p.hold = async () => {
      calls.push("hold");
      return false;
    };
    await expect(deliverCorrection(p)).resolves.toBe("stale");
    expect(calls).toEqual(["claim", "hold"]);
  });
});
