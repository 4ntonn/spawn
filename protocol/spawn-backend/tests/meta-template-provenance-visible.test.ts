import { describe, expect, it } from "vitest";
import { metaTemplateProvenance } from "../../src/api/roomSchemas";

const BLANK = ["", "   ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];
const hash = `sha256:${"a".repeat(64)}`;

function makeSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    template_id: "meta-00" as const,
    template_version: 2 as const,
    name: "META-00",
    launch_profile: "dbc-spl-metaplex-dfs-v2" as const,
    required_capabilities: [],
    source_identity: { name: "Real Token", symbol: "REAL" },
    configuration: {
      kind: "coding" as const,
      description: "Desc",
      brief: "Brief",
      config: { kind: "coding" as const, language: null, repository_label: null },
    },
    roles: [],
    examples: [],
    export_hash: hash,
    ...overrides,
  };
}

function makeProvenance(overrides: Record<string, unknown> = {}) {
  return {
    room_id: "room-1",
    owner_id: "owner-1",
    project_id: "project-1",
    template_id: "meta-00" as const,
    template_version: 2 as const,
    export_hash: hash,
    source_identity: { name: "Real Token", symbol: "REAL" },
    launch_profile: "dbc-spl-metaplex-dfs-v2" as const,
    provisioning: "ready" as const,
    export_snapshot: makeSnapshot(),
    ...overrides,
  };
}

describe("META-00 provenance visible identity", () => {
  it("accepts visible identifiers and source identity", () => {
    expect(metaTemplateProvenance.safeParse(makeProvenance()).success).toBe(true);
  });

  it("rejects a blank-rendering room, owner or project id", () => {
    for (const blank of BLANK) {
      for (const field of ["room_id", "owner_id", "project_id"] as const) {
        expect(
          metaTemplateProvenance.safeParse(makeProvenance({ [field]: blank })).success,
        ).toBe(false);
      }
    }
  });

  it("rejects a blank-rendering source identity even when snapshot matches", () => {
    for (const blank of BLANK) {
      for (const field of ["name", "symbol"] as const) {
        const source_identity = { name: "Real Token", symbol: "REAL", [field]: blank };
        expect(
          metaTemplateProvenance.safeParse(
            makeProvenance({
              source_identity,
              export_snapshot: makeSnapshot({ source_identity }),
            }),
          ).success,
        ).toBe(false);
      }
    }
  });

});
