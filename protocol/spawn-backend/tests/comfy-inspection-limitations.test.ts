import { describe, expect, it } from "vitest";
import { comfyGraphInspection } from "../../src/api/contentWorkflowSchemas";

function makeInspection(limitations: string[]) {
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
    issues: [],
    limitations,
  };
}

describe("comfyGraphInspection.limitations uniqueness", () => {
  it("accepts distinct limitations", () => {
    expect(
      comfyGraphInspection.safeParse(
        makeInspection(["Offline inspection only.", "Custom nodes unverified."]),
      ).success,
    ).toBe(true);
  });

  it("rejects duplicate limitations", () => {
    const parsed = comfyGraphInspection.safeParse(
      makeInspection(["Offline inspection only.", "Offline inspection only."]),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues[0]?.path).toEqual(["limitations"]);
    }
  });
    it("rejects empty or whitespace-only limitations", () => {
      for (const blank of ["", "   "]) {
        const parsed = comfyGraphInspection.safeParse(makeInspection([blank]));
        expect(parsed.success).toBe(false);
        if (!parsed.success) {
          expect(parsed.error.issues[0]?.path).toEqual(["limitations", 0]);
        }
      }
    });
});
