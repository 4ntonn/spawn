import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import {
  coordinatorPlanningPrompt,
  coordinatorPlanningResponseFormat,
  coordinatorStructuredOutput,
  coordinatorWorkDecisionContract,
  coordinatorWorkDecisionPrompt,
} from "../src/core/coordinator-contract";

function capture(fn: () => unknown): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
}

describe("coordinator-contract guards", () => {
  it("coordinatorWorkDecisionContract and coordinatorWorkDecisionPrompt reject room kinds outside coding/research", () => {
    for (const badKind of ["art", "video", "live_avatar"] as const) {
      const err1 = capture(() =>
        coordinatorWorkDecisionContract(badKind as never, "1000", "100"),
      );
      expect(err1).toBeInstanceOf(DomainError);
      expect((err1 as DomainError).code).toBe("COORDINATOR_ROOM_KIND_INVALID");
      expect((err1 as DomainError).status).toBe(422);

      const err2 = capture(() =>
        coordinatorWorkDecisionPrompt("Make an image", badKind as never, "1000", "100"),
      );
      expect(err2).toBeInstanceOf(DomainError);
      expect((err2 as DomainError).code).toBe("COORDINATOR_ROOM_KIND_INVALID");
    }
  });

  it("prompt builders reject non-string goals and unknown promptVersion values cleanly", () => {
    const errGoal = capture(() =>
      coordinatorWorkDecisionPrompt(null as never, "coding", "1000", "100"),
    );
    expect(errGoal).toBeInstanceOf(DomainError);
    expect((errGoal as DomainError).code).toBe("COORDINATOR_GOAL_INVALID");
    expect((errGoal as DomainError).status).toBe(422);

    const errV1 = capture(() =>
      coordinatorWorkDecisionPrompt("Fix S1", "research", "300", "100", "v3" as never),
    );
    expect(errV1).toBeInstanceOf(DomainError);
    expect((errV1 as DomainError).code).toBe("COORDINATOR_PROMPT_VERSION_INVALID");

    const errV2 = capture(() =>
      coordinatorPlanningPrompt("Summarize S1", "research", "300", "100", undefined, undefined, false, "v3" as never),
    );
    expect(errV2).toBeInstanceOf(DomainError);
    expect((errV2 as DomainError).code).toBe("COORDINATOR_PROMPT_VERSION_INVALID");
  });

  it("coordinatorStructuredOutput and coordinatorPlanningResponseFormat guard null/unknown contracts and review evidence bounds", () => {
    expect(() => coordinatorPlanningResponseFormat(null as never)).toThrow();
    expect(() =>
      coordinatorPlanningResponseFormat({ kind: "unknown_kind" } as never),
    ).toThrow();
    expect(() => coordinatorStructuredOutput("{}", null as never)).toThrow();

    const candidate = "sha256:" + "a".repeat(64);
    const reviewContract = { kind: "coordinator_review_json_v1" as const, candidate_hash: candidate };
    // Whitespace-only evidence must fail schema validation
    expect(() =>
      coordinatorStructuredOutput(
        JSON.stringify({ decision: "approve", candidate_hash: candidate, evidence: "   " }),
        reviewContract,
      ),
    ).toThrow("INVALID_MODEL_OUTPUT");
    // Multi-byte UTF-8 evidence exceeding 4096 bytes (2000 4-byte emoji = 8000 bytes, <= 4096 code units? 2000 * 2 = 4000 UTF-16 code units!)
    const overBytes = "\u{1F600}".repeat(1500); // 3000 UTF-16 length, 6000 UTF-8 bytes
    expect(() =>
      coordinatorStructuredOutput(
        JSON.stringify({ decision: "approve", candidate_hash: candidate, evidence: overBytes }),
        reviewContract,
      ),
    ).toThrow("INVALID_MODEL_OUTPUT");
  });
});
