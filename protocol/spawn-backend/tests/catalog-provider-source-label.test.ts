import { describe, expect, it } from "vitest";
import { contentWorkflowCatalog } from "../../src/api/contentWorkflowSchemas";

const validProvider = {
  id: "comfyui",
  name: "ComfyUI",
  delivery: "open_source" as const,
  status: "inspect_only" as const,
  summary: "Study editable node graphs and inspect bounded API exports.",
  sources: [
    {
      label: "API export format",
      url: "https://docs.comfy.org/development/api-development/workflow-api-format",
    },
  ],
};

const baseCatalog = {
  catalog_version: "content-workflows-v1" as const,
  checked_at: "2026-12-08",
  native_presets: ["clip_highlights"],
  providers: [validProvider],
  modules: [],
};

describe("contentWorkflowCatalog provider source label validation", () => {
  it("accepts provider sources with a non-empty label", () => {
    expect(contentWorkflowCatalog.safeParse(baseCatalog).success).toBe(true);
  });

  it("rejects provider sources with an empty or whitespace-only label", () => {
    for (const blank of ["", "   "]) {
      const result = contentWorkflowCatalog.safeParse({
        ...baseCatalog,
        providers: [
          {
            ...validProvider,
            sources: [{ label: blank, url: validProvider.sources[0].url }],
          },
        ],
      });
      expect(result.success).toBe(false);
    }
  });
});
