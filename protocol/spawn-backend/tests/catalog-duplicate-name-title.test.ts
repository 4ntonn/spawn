import { describe, expect, it } from "vitest";
import { contentWorkflowCatalog } from "../../src/api/contentWorkflowSchemas";

const provider = (id: string, name: string) => ({
  id,
  name,
  delivery: "open_source" as const,
  status: "inspect_only" as const,
  summary: "Study editable node graphs.",
  sources: [
    {
      label: "API export format",
      url: `https://example.com/${id}`,
    },
  ],
});

const moduleEntry = (id: string, title: string) => ({
  id,
  title,
  deliverable: "Produce a checked graph.",
  acceptance: "The graph passes inspection.",
  status: "not_evaluated" as const,
});

const catalog = (overrides: Record<string, unknown> = {}) => ({
  catalog_version: "content-workflows-v1" as const,
  checked_at: "2026-12-08",
  native_presets: ["clip_highlights"],
  providers: [provider("comfyui", "ComfyUI")],
  modules: [moduleEntry("inspect", "Inspect graphs")],
  ...overrides,
});

describe("contentWorkflowCatalog provider names and module titles", () => {
  it("accepts distinct provider names and module titles", () => {
    expect(
      contentWorkflowCatalog.safeParse(
        catalog({
          providers: [
            provider("comfyui", "ComfyUI"),
            provider("runway", "Runway"),
          ],
          modules: [
            moduleEntry("inspect", "Inspect graphs"),
            moduleEntry("reuse", "Reuse a workflow"),
          ],
        }),
      ).success,
    ).toBe(true);
  });

  it("refuses two providers whose names render as one entry", () => {
    // Provider ids are already unique under the catalogue's render fold;
    // the name is the listing identity a reader picks by, so a second
    // provider respelled to render as the first is the same entry twice.
    for (const name of ["ComfyUI", " ComfyUI ", "Comfy\u200bUI", "ＣomfyUI"]) {
      const parsed = contentWorkflowCatalog.safeParse(
        catalog({
          providers: [
            provider("comfyui", "ComfyUI"),
            provider("comfyui-2", name),
          ],
        }),
      );
      expect(parsed.success, JSON.stringify(name)).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ path: ["providers"] }),
          ]),
        );
      }
    }
  });

  it("refuses two modules whose titles render as one entry", () => {
    for (const title of [
      "Inspect graphs",
      "Inspect  graphs",
      "Inspect\u2800graphs",
    ]) {
      const parsed = contentWorkflowCatalog.safeParse(
        catalog({
          modules: [
            moduleEntry("inspect", "Inspect graphs"),
            moduleEntry("inspect-2", title),
          ],
        }),
      );
      expect(parsed.success, JSON.stringify(title)).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ path: ["modules"] }),
          ]),
        );
      }
    }
  });
  it("keeps distinct mixed quantities and superscript positions in provider names and module titles", () => {
    for (const [first, second] of [
      ["1½", "11/2"],
      ["x²", "x2"],
      ["x²", "x₂"],
    ]) {
      const value = catalog({
        providers: [provider("first", first!), provider("second", second!)],
        modules: [moduleEntry("first", first!), moduleEntry("second", second!)],
      });
      expect(contentWorkflowCatalog.parse(value)).toEqual(value);
    }
  });
});
