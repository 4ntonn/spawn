import { describe, expect, it } from "vitest";
import { comfyGraphInspection } from "../../src/api/contentWorkflowSchemas";

function makeInspection(
  issues: Array<{ severity: "error" | "warning"; code: string; message: string }>,
) {
  return {
    inspection_version: "comfy-inspection-v1" as const,
    format: "comfy-api" as const,
    structurally_valid: true,
    execution_status: "not_admitted" as const,
    node_count: 1,
    link_count: 0,
    signature_snapshot: "sig-1",
    classes: [
      {
        class_type: "KSampler",
        node_count: 1,
        dependency_status: "unverified" as const,
        output_count: 1,
      },
    ],
    issues,
    limitations: ["Offline inspection only."],
  };
}

describe("comfyGraphInspection.issues code and message", () => {
  it("accepts issues with non-empty code and message", () => {
    expect(
      comfyGraphInspection.safeParse(
        makeInspection([{ severity: "warning", code: "missing-link", message: "Link 3 has no target." }]),
      ).success,
    ).toBe(true);
  });

  it("rejects empty or whitespace-only issue code", () => {
    for (const blank of ["", "   "]) {
      const parsed = comfyGraphInspection.safeParse(
        makeInspection([{ severity: "warning", code: blank, message: "Link 3 has no target." }]),
      );
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual(["issues", 0, "code"]);
      }
    }
  });

  it("rejects empty or whitespace-only issue message", () => {
    for (const blank of ["", "   "]) {
      const parsed = comfyGraphInspection.safeParse(
        makeInspection([{ severity: "warning", code: "missing-link", message: blank }]),
      );
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual(["issues", 0, "message"]);
      }
    }
  });
});
