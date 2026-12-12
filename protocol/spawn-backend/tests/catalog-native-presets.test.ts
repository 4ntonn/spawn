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

describe("contentWorkflowCatalog native_presets validation", () => {
  it("accepts a catalog with a non-empty preset", () => {
    expect(contentWorkflowCatalog.safeParse(baseCatalog).success).toBe(true);
  });

  it("rejects empty or whitespace-only native_presets entries", () => {
    for (const blank of ["", "   "]) {
      const result = contentWorkflowCatalog.safeParse({
        ...baseCatalog,
        native_presets: [blank],
      });
      expect(result.success).toBe(false);
    }
  });

  it("trims surrounding whitespace from native_presets entries", () => {
    const result = contentWorkflowCatalog.safeParse({
      ...baseCatalog,
      native_presets: [" clip_highlights "],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.native_presets).toEqual(["clip_highlights"]);
    }
  });

  it("rejects native_presets entries that duplicate after trimming", () => {
    const result = contentWorkflowCatalog.safeParse({
      ...baseCatalog,
      native_presets: ["clip-one", " clip-one "],
    });
    expect(result.success).toBe(false);
  });
});
