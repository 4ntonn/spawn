import { describe, expect, it } from "vitest";
import { contentWorkflowCatalog } from "../../src/api/contentWorkflowSchemas";

function makeCatalog(
  providers: Array<{
    id: string;
    name: string;
    sources: Array<{ label: string; url: string }>;
  }>,
) {
  return {
    catalog_version: "content-workflows-v1" as const,
    checked_at: "2026-12-08T00:00:00.000Z",
    native_presets: ["preset-1"],
    providers: providers.map((provider) => ({
      ...provider,
      delivery: "hosted" as const,
      status: "inspect_only" as const,
      summary: "Provider summary",
    })),
    modules: [],
  };
}

describe("contentWorkflowCatalog provider source labels", () => {
  it("accepts distinct source labels, including the same label under different providers", () => {
    const parsed = contentWorkflowCatalog.safeParse(
      makeCatalog([
        {
          id: "provider-1",
          name: "Example Provider",
          sources: [
            { label: "Docs", url: "https://example.com/docs" },
            { label: "API", url: "https://example.com/api" },
          ],
        },
        {
          id: "provider-2",
          name: "Other Provider",
          sources: [{ label: "Docs", url: "https://other.example.com/docs" }],
        },
      ]),
    );
    expect(parsed.success).toBe(true);
  });

  it("rejects one provider listing the same source label twice for different URLs", () => {
    const parsed = contentWorkflowCatalog.safeParse(
      makeCatalog([
        {
          id: "provider-1",
          name: "Example Provider",
          sources: [
            { label: "Docs", url: "https://example.com/docs" },
            { label: "Docs", url: "https://example.com/guides" },
          ],
        },
      ]),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(
        parsed.error.issues.some(
          (issue) => issue.path.join(".") === "providers.0.sources",
        ),
      ).toBe(true);
    }
  });

  it("rejects source labels that only differ by rendering", () => {
    for (const label of [
      "Ｄｏｃｓ",
      "Docs\u200b",
      " Docs ",
      "API  reference",
    ]) {
      const first = label === "API  reference" ? "API reference" : "Docs";
      const parsed = contentWorkflowCatalog.safeParse(
        makeCatalog([
          {
            id: "provider-1",
            name: "Example Provider",
            sources: [
              { label: first, url: "https://example.com/docs" },
              { label, url: "https://example.com/guides" },
            ],
          },
        ]),
      );
      expect(parsed.success, label).toBe(false);
    }
  });
  it("keeps distinct quantities and superscript positions in source labels", () => {
    for (const [first, second] of [
      ["1½", "11/2"],
      ["x²", "x2"],
      ["x²", "x₂"],
    ]) {
      const value = makeCatalog([
        {
          id: "provider-1",
          name: "Provider",
          sources: [
            { label: first!, url: "https://example.com/first" },
            { label: second!, url: "https://example.com/second" },
          ],
        },
      ]);
      expect(contentWorkflowCatalog.parse(value)).toEqual(value);
    }
  });
});
