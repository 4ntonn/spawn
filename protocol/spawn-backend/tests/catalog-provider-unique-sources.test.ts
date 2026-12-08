import { describe, expect, it } from "vitest";
import { contentWorkflowCatalog } from "../../src/api/contentWorkflowSchemas";

function makeCatalog(sources: Array<{ label: string; url: string }>) {
  return {
    catalog_version: "content-workflows-v1" as const,
    checked_at: "2026-12-08T00:00:00.000Z",
    native_presets: ["preset-1"],
    providers: [
      {
        id: "provider-1",
        name: "Example Provider",
        delivery: "hosted" as const,
        status: "inspect_only" as const,
        summary: "Provider summary",
        sources,
      },
    ],
    modules: [],
  };
}

describe("contentWorkflowCatalog provider sources uniqueness", () => {
  it("accepts distinct source URLs for a provider", () => {
    const parsed = contentWorkflowCatalog.safeParse(
      makeCatalog([
        { label: "Docs", url: "https://example.com/docs" },
        { label: "API", url: "https://example.com/api" },
      ]),
    );
    expect(parsed.success).toBe(true);
  });

  it("rejects duplicate source URLs within a provider", () => {
    const parsed = contentWorkflowCatalog.safeParse(
      makeCatalog([
        { label: "Docs", url: "https://example.com/docs" },
        { label: "Docs Mirror", url: "https://example.com/docs" },
      ]),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues[0]?.path).toEqual(["providers", 0, "sources"]);
    }
  });
});
