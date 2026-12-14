import { describe, expect, it } from "vitest";
import { CREATOR_RETENTION } from "../src/core/creator-pipeline-records";

describe("creator retention limits", () => {
  it("cannot be raised through their export", () => {
    expect(Object.isFrozen(CREATOR_RETENTION)).toBe(true);
    expect(() =>
      (CREATOR_RETENTION as { activeRuns: number }).activeRuns = 999_999,
    ).toThrow();
    expect(CREATOR_RETENTION.activeRuns).toBe(100);
    expect(CREATOR_RETENTION.activeReviews).toBe(100);
    expect(CREATOR_RETENTION.activeProposals).toBe(50);
    expect(CREATOR_RETENTION.historyPageMax).toBe(50);
  });
});
