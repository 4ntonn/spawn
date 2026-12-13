import { describe, expect, it } from "vitest";
import { publishedMetaTemplate } from "../../src/api/roomSchemas";

const BLANK = ["", "   ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];

function makeTemplate(overrides: Record<string, unknown> = {}) {
  return {
    template_id: "meta-00" as const,
    template_version: 2 as const,
    name: "META-00",
    launch_profile: "dbc-spl-metaplex-dfs-v2" as const,
    required_capabilities: ["coding"],
    source_identity: { name: "Real Token", symbol: "REAL" },
    configuration: {
      kind: "coding" as const,
      description: "Desc",
      brief: "Brief",
      config: { kind: "coding" as const, language: null, repository_label: null },
    },
    roles: [{ role: "builder" as const, instruction: "Build it" }],
    examples: ["Example"],
    export_hash: `sha256:${"a".repeat(64)}`,
    ...overrides,
  };
}

describe("publishedMetaTemplate visible text", () => {
  it("accepts a template whose text fields all render", () => {
    expect(publishedMetaTemplate.safeParse(makeTemplate()).success).toBe(true);
  });

  it("refuses blank-rendering name, capability, source identity, description, brief, instruction and example", () => {
    for (const blank of BLANK) {
      const cases: Array<Record<string, unknown>> = [
        { name: blank },
        { required_capabilities: [blank] },
        { source_identity: { name: blank, symbol: "REAL" } },
        { source_identity: { name: "Real Token", symbol: blank } },
        {
          configuration: {
            kind: "coding",
            description: blank,
            brief: "Brief",
            config: { kind: "coding", language: null, repository_label: null },
          },
        },
        {
          configuration: {
            kind: "coding",
            description: "Desc",
            brief: blank,
            config: { kind: "coding", language: null, repository_label: null },
          },
        },
        { roles: [{ role: "builder", instruction: blank }] },
        { examples: [blank] },
      ];
      for (const overrides of cases) {
        expect(
          publishedMetaTemplate.safeParse(makeTemplate(overrides)).success,
        ).toBe(false);
      }
    }
  });
});
