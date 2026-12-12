import { describe, expect, it } from "vitest";
import { publishedMetaTemplate } from "../../src/api/roomSchemas";

function makeTemplate(
  roles: Array<{
    role: "researcher" | "artist" | "builder" | "reviewer";
    instruction: string;
  }>,
) {
  return {
    template_id: "meta-00" as const,
    template_version: 2 as const,
    name: "META-00",
    launch_profile: "dbc-spl-metaplex-dfs-v2" as const,
    required_capabilities: ["coding"],
    source_identity: { name: "Spawn", symbol: "SPWN" },
    configuration: {
      kind: "coding" as const,
      description: "Test template",
      brief: "Build something",
      config: {
        kind: "coding" as const,
        language: null,
        repository_label: null,
      },
    },
    roles,
    examples: ["example-1"],
    export_hash: `sha256:${"a".repeat(64)}`,
  };
}

describe("publishedMetaTemplate.roles uniqueness", () => {
  it("accepts distinct role entries", () => {
    const parsed = publishedMetaTemplate.safeParse(
      makeTemplate([
        { role: "researcher", instruction: "Gather context" },
        { role: "builder", instruction: "Implement solution" },
      ]),
    );
    expect(parsed.success).toBe(true);
  });

  it("rejects duplicate role entries", () => {
    const parsed = publishedMetaTemplate.safeParse(
      makeTemplate([
        { role: "builder", instruction: "First instruction" },
        { role: "builder", instruction: "Conflicting instruction" },
      ]),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["roles"],
            message: "Duplicate role in publishedMetaTemplate.roles",
          }),
        ]),
      );
    }
  });
});
