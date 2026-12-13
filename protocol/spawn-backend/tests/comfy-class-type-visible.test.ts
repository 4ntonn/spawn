import { describe, expect, it } from "vitest";
import { comfyGraphInspection } from "../../src/api/contentWorkflowSchemas";

const inspection = (classes: Array<{ class_type: string; node_count: number }>) => ({
  inspection_version: "comfy-inspection-v1" as const,
  format: "comfy-api" as const,
  structurally_valid: true,
  execution_status: "not_admitted" as const,
  node_count: classes.reduce((sum, entry) => sum + entry.node_count, 0),
  link_count: 0,
  signature_snapshot: "sig-1",
  classes: classes.map((entry) => ({
    ...entry,
    dependency_status: "unverified" as const,
    output_count: 1,
  })),
  issues: [],
  limitations: ["Offline inspection only."],
});

describe("comfyGraphInspection class_type", () => {
  it("accepts a named class", () => {
    expect(
      comfyGraphInspection.safeParse(inspection([{ class_type: "KSampler", node_count: 1 }]))
        .success,
    ).toBe(true);
  });

  it("rejects a blank or blank-rendering class_type", () => {
    for (const classType of ["", "   ", "\u200b", "\u0007", "\uFFF9", "\u{13430}"]) {
      expect(
        comfyGraphInspection.safeParse(inspection([{ class_type: classType, node_count: 1 }]))
          .success,
      ).toBe(false);
    }
  });

  it("rejects the same class written with an invisible character", () => {
    expect(
      comfyGraphInspection.safeParse(
        inspection([
          { class_type: "KSampler", node_count: 1 },
          { class_type: "KSampler\uFFF9", node_count: 1 },
        ]),
      ).success,
    ).toBe(false);
  });

  it("keeps a fullwidth class distinct from its plain spelling", () => {
    // class_type is a Comfy registry identifier, not a display label:
    // the inspector groups by the exact class key, so a compatibility
    // spelling is a different class and must stay round-trippable.
    expect(
      comfyGraphInspection.safeParse(
        inspection([
          { class_type: "KSampler", node_count: 1 },
          { class_type: "\uFF2BSampler", node_count: 1 },
        ]),
      ).success,
    ).toBe(true);
  });

  it("keeps a padded class_type stored as written", () => {
    const parsed = comfyGraphInspection.safeParse(
      inspection([{ class_type: " KSampler ", node_count: 1 }]),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.classes[0]!.class_type).toBe(" KSampler ");
  });
});
