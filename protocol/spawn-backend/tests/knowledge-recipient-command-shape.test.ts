import { describe, expect, it } from "vitest";
import {
  applyRecipientCommand,
  initialRecipientState,
  type KnowledgeRecipientPort,
  type RecipientCommand,
  type RecipientScope,
  type SourcePin,
} from "../src/backroom-privacy/knowledge-recipient-lifecycle";

/** applyRecipientCommand answers an invalid scope or command with the typed
 * { state: "refused", reason: "invalid" } reply before the port is reached.
 * Covers the shapes the null guards from #289 leave untested: a review
 * command with no review or a string review, a string command, and a
 * missing scope. */
const scope: RecipientScope = { ownerId: "owner-a", projectId: "project-a", childId: "child-a" };
function port() {
  let calls = 0;
  const value: KnowledgeRecipientPort = {
    async transact() {
      calls++;
      return { state: "reviewed", candidate: "unexpected" };
    },
  };
  return { port: value, calls: () => calls };
}
const invalid = { state: "refused", reason: "invalid" };

describe("applyRecipientCommand with a malformed command or scope", () => {
  for (const [label, command] of [
    ["a review command without review", { kind: "review", id: "review-1" }],
    ["a review command with a string review", { kind: "review", id: "review-1", review: "supports" }],
    ["a string command", "review"],
  ] as const) {
    it(`refuses ${label} as invalid without calling the port`, async () => {
      const p = port();
      await expect(
        applyRecipientCommand(p.port, scope, command as unknown as RecipientCommand),
      ).resolves.toEqual(invalid);
      expect(p.calls()).toBe(0);
    });
  }

  for (const [label, value] of [
    ["a missing scope", undefined],
  ] as const) {
    it(`refuses ${label} as invalid without calling the port`, async () => {
      const p = port();
      await expect(
        applyRecipientCommand(
          p.port,
          value as unknown as RecipientScope,
          { kind: "correction", id: "notice-1", target: { releaseDigest: "a".repeat(64), revisionDigest: "b".repeat(64) }, noticeReceipt: "c".repeat(64), authorityReceipt: "d".repeat(64), correction: "retracted", replacement: null },
        ),
      ).resolves.toEqual(invalid);
      expect(p.calls()).toBe(0);
    });
  }

  it("refuses undeclared extra fields on scope, command, review, and source pins", async () => {
    const H1 = "a".repeat(64);
    const H2 = "b".repeat(64);
    const H3 = "c".repeat(64);
    const H4 = "d".repeat(64);
    const H5 = "e".repeat(64);
    const pin: SourcePin = { releaseDigest: H1, revisionDigest: H2 };
    const validReview: RecipientCommand = {
      kind: "review",
      id: "review-1",
      review: {
        candidate: H3,
        predecessor: null,
        epoch: 0,
        sources: [pin],
        reviewReceipt: H4,
        verdict: "supports",
      },
    };
    const validAccept: RecipientCommand = {
      kind: "accept",
      id: "accept-1",
      candidate: H3,
      predecessor: null,
      epoch: 0,
      reviewReceipt: H4,
      revision: H5,
      acceptanceReceipt: "1".repeat(64),
      authorityReceipt: "2".repeat(64),
    };
    const validCorrection: RecipientCommand = {
      kind: "correction",
      id: "corr-1",
      target: pin,
      noticeReceipt: H4,
      authorityReceipt: H5,
      correction: "retracted",
      replacement: null,
    };

    // initialRecipientState rejects extra keys on SourcePin
    expect(() =>
      initialRecipientState(H3, [{ ...pin, extra: 1 } as unknown as SourcePin]),
    ).toThrow("INVALID_RECIPIENT_GENESIS");

    // Scope with extra key is refused before port.transact
    const pScope = port();
    await expect(
      applyRecipientCommand(
        pScope.port,
        { ...scope, extra: "x" } as unknown as RecipientScope,
        validReview,
      ),
    ).resolves.toEqual(invalid);
    expect(pScope.calls()).toBe(0);

    // Commands with extra fields on command, nested review, or source pin are refused
    for (const badCommand of [
      { ...validReview, extra: true },
      { ...validReview, review: { ...validReview.review, injected: "evil" } },
      { ...validReview, review: { ...validReview.review, sources: [{ ...pin, extra: 1 }] } },
      { ...validAccept, extra: true },
      { ...validCorrection, extra: true },
      { ...validCorrection, target: { ...pin, extra: 1 } },
    ]) {
      const p = port();
      await expect(
        applyRecipientCommand(p.port, scope, badCommand as unknown as RecipientCommand),
      ).resolves.toEqual(invalid);
      expect(p.calls()).toBe(0);
    }

    // Valid control reaches port.transact
    const p = port();
    await expect(applyRecipientCommand(p.port, scope, validReview)).resolves.toEqual({
      state: "reviewed",
      candidate: "unexpected",
    });
    expect(p.calls()).toBe(1);
  });
});
