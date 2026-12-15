import { describe, expect, it } from "vitest";
import { contentWorkflowCatalog } from "../../../src/api/contentWorkflowSchemas";
import { getContentWorkflowCatalog } from "../../src/core/content-workflow-catalog";

describe("content workflow catalog source hosts", () => {
  it("refuses a provider source that names a private or local host", () => {
    const base = getContentWorkflowCatalog();
    expect(contentWorkflowCatalog.safeParse(base).success).toBe(true);
    for (const badUrl of [
      "https://localhost/docs",
      "https://docs.localhost/guide",
      "https://127.0.0.1/docs",
      "https://10.0.0.5/docs",
      "https://[::1]/docs",
      "https://wiki.internal/docs",
      "https://printer.local/docs",
      "https://example/docs",
    ]) {
      const candidate = structuredClone(base);
      candidate.providers[0]!.sources[0]!.url = badUrl;
      expect(contentWorkflowCatalog.safeParse(candidate).success, badUrl).toBe(
        false,
      );
    }
  });
});
