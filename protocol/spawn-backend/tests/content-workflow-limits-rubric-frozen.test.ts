import { describe, expect, it } from "vitest";
import {
  CONTENT_WORKFLOW_LIMITS,
  CONTENT_WORKFLOW_RUBRIC,
} from "../../src/api/contentWorkflowSchemas";

describe("content workflow limits and rubric", () => {
  it("cannot be raised or rewritten through their exports", () => {
    expect(Object.isFrozen(CONTENT_WORKFLOW_LIMITS)).toBe(true);
    expect(Object.isFrozen(CONTENT_WORKFLOW_RUBRIC)).toBe(true);
    expect(Object.isFrozen(CONTENT_WORKFLOW_RUBRIC.dimensions)).toBe(true);
    expect(Object.isFrozen(CONTENT_WORKFLOW_RUBRIC.dimensions[0])).toBe(true);
    expect(Object.isFrozen(CONTENT_WORKFLOW_RUBRIC.anchors)).toBe(true);
    expect(() =>
      (CONTENT_WORKFLOW_LIMITS as { workflowsPerRoom: number }).workflowsPerRoom = 999_999,
    ).toThrow();
    expect(() =>
      (CONTENT_WORKFLOW_RUBRIC.dimensions as unknown as unknown[]).push({}),
    ).toThrow();
    expect(CONTENT_WORKFLOW_LIMITS.workflowsPerRoom).toBe(100);
    expect(CONTENT_WORKFLOW_RUBRIC.dimensions).toHaveLength(5);
    expect(CONTENT_WORKFLOW_RUBRIC.anchors[4]).toBe("Exceeds brief");
  });
});
