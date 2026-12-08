import { describe, expect, it } from "vitest";
import {
  CONTENT_WORKFLOW_LIMITS,
  contentWorkflowInspectCommand,
} from "../../src/api/contentWorkflowSchemas";

describe("contentWorkflowInspectCommand graph_json validation", () => {
  it("accepts non-empty graph_json within the UTF-8 byte limit", () => {
    const result = contentWorkflowInspectCommand.safeParse({
      format: "api",
      graph_json: '{"1":{"class_type":"KSampler","inputs":{}}}',
    });
    expect(result.success).toBe(true);
  });

  it("rejects whitespace-only graph_json and multi-byte payloads exceeding graphBytes", () => {
    expect(
      contentWorkflowInspectCommand.safeParse({
        format: "api",
        graph_json: "   \n\t  ",
      }).success,
    ).toBe(false);

    // 3-byte UTF-8 character repeated so string.length <= graphBytes but UTF-8 bytes > graphBytes
    const multiByteCharCount =
      Math.floor(CONTENT_WORKFLOW_LIMITS.graphBytes / 3) + 1;
    const oversizedUtf8 = "中".repeat(multiByteCharCount);
    expect(oversizedUtf8.length).toBeLessThanOrEqual(
      CONTENT_WORKFLOW_LIMITS.graphBytes,
    );
    expect(new TextEncoder().encode(oversizedUtf8).length).toBeGreaterThan(
      CONTENT_WORKFLOW_LIMITS.graphBytes,
    );
    expect(
      contentWorkflowInspectCommand.safeParse({
        format: "api",
        graph_json: oversizedUtf8,
      }).success,
    ).toBe(false);
  });
});
