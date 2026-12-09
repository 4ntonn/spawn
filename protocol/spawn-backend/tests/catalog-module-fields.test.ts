import { describe, expect, it } from "vitest";
import { contentWorkflowCatalog } from "../../src/api/contentWorkflowSchemas";

const validModule = {
  id: "mod-intro",
  title: "Intro storyboard",
  deliverable: "Produce a three-shot storyboard.",
  acceptance: "All shots include duration and framing notes.",
  status: "not_evaluated" as const,
};

const baseCatalog = {
  catalog_version: "content-workflows-v1" as const,
  checked_at: "2026-12-08",
  native_presets: ["clip_highlights"],
  providers: [],
  modules: [validModule],
};

describe("contentWorkflowCatalog module non-empty field validation", () => {
  it("accepts modules with non-empty trimmed metadata", () => {
    expect(contentWorkflowCatalog.safeParse(baseCatalog).success).toBe(true);
  });

  it("rejects modules with empty or whitespace-only id, title, deliverable, or acceptance", () => {
    for (const field of ["id", "title", "deliverable", "acceptance"] as const) {
      for (const blank of ["", "   "]) {
        const result = contentWorkflowCatalog.safeParse({
          ...baseCatalog,
          modules: [{ ...validModule, [field]: blank }],
        });
        expect(result.success).toBe(false);
      }
    }
  });
});
