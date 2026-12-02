import { describe, expect, it } from "vitest";
import {
  applyRecipientCommand,
  type KnowledgeRecipientPort,
  type RecipientCommand,
  type RecipientScope,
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
});
