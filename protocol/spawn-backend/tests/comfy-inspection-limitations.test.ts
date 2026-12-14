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
  it("rejects limitations that differ only in rendering", () => {
    // Limitations are display text, so two spellings that render as one
    // entry are one entry — the same rule workflow tags and room
    // questions already apply. Exact-string comparison let an internal
    // whitespace run, a tab, a decomposed accent, an embedded
    // zero-width space, or a fullwidth spelling sit beside the
    // original as a second, identical-looking limitation.
    for (const variant of [
      "Offline  inspection only.",
      "Offline\tinspection only.",
      "Offline inspection only.\u200b",
      "\uFF2Fffline inspection only.",
      "Cafe\u0301 nodes unverified.",
    ]) {
      const original = variant.startsWith("Cafe")
        ? "Caf\u00e9 nodes unverified."
        : "Offline inspection only.";
      const parsed = comfyGraphInspection.safeParse(
        makeInspection([original, variant]),
      );
      expect(parsed.success, variant).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual(["limitations"]);
      }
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

  it("rejects fraction and keycap respellings of a limitation", () => {
    for (const [original, variant] of [
      ["Covers 1/2 of nodes.", "Covers \u00bd of nodes."],
      ["Step 1 only.", "Step 1\ufe0f\u20e3 only."],
    ]) {
      const parsed = comfyGraphInspection.safeParse(
        makeInspection([original, variant]),
      );
      expect(parsed.success, variant).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual(["limitations"]);
      }
    }
  });
});
