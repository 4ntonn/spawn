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

describe("contentWorkflowCatalog provider non-empty field validation", () => {
  it("accepts providers with non-empty trimmed id, name, and summary", () => {
    expect(contentWorkflowCatalog.safeParse(baseCatalog).success).toBe(true);
  });

  it("rejects providers with empty or whitespace-only id, name, or summary", () => {
    for (const field of ["id", "name", "summary"] as const) {
      for (const blank of ["", "   "]) {
        const result = contentWorkflowCatalog.safeParse({
          ...baseCatalog,
          providers: [{ ...validProvider, [field]: blank }],
        });
        expect(result.success).toBe(false);
      }
    }
  });
    it("rejects providers with empty or whitespace-only source labels", () => {
      for (const blank of ["", "   "]) {
        const result = contentWorkflowCatalog.safeParse({
          ...baseCatalog,
          providers: [
            {
              ...validProvider,
              sources: [{ ...validProvider.sources[0], label: blank }],
            },
            ],
        });
        expect(result.success).toBe(false);
      }
    });
});
