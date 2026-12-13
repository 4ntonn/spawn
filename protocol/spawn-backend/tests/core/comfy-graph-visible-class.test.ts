import { describe, expect, it } from "vitest";
import { inspectComfyGraph } from "../../src/core/comfy-graph-inspection";

describe("inspectComfyGraph visible class_type", () => {
  it("accepts a visible class_type", () => {
    const report = inspectComfyGraph(JSON.stringify({ a: { class_type: "SaveImage", inputs: {} } }));
    expect(report.issues.map((i) => i.code)).not.toContain("INVALID_NODE");
  });
  it("rejects a class_type of only control or format characters", () => {
    for (const classType of ["\u0007", "\uFFF9", "\u{13430}"]) {
      const report = inspectComfyGraph(JSON.stringify({ a: { class_type: classType, inputs: {} } }));
      expect(report.structurally_valid).toBe(false);
      expect(report.issues.map((i) => i.code)).toContain("INVALID_NODE");
    }
  });
});
