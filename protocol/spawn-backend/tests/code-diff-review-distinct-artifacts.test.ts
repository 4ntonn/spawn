import { describe, expect, it } from "vitest";
import { content } from "../../src/api/roomSchemas";

describe("code_diff_review distinct artifact IDs", () => {
  it("accepts distinct diff_artifact_id and review_artifact_id", () => {
    const parsed = content.safeParse({
      type: "code_diff_review",
      diff_artifact_id: "diff-1",
      review_artifact_id: "review-1",
      verdict: "approve",
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects identical diff_artifact_id and review_artifact_id", () => {
    const parsed = content.safeParse({
      type: "code_diff_review",
      diff_artifact_id: "art-1",
      review_artifact_id: "art-1",
      verdict: "approve",
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["review_artifact_id"],
            message: "review_artifact_id must differ from diff_artifact_id",
          }),
        ]),
      );
    }
  });
});
