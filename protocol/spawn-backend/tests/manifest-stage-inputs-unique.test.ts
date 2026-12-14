import { describe, expect, it } from "vitest";
import { backroomManifestSchema } from "../src/core/platform-room-seed-manifest";

const digest = (ch: string) => ch.repeat(64);
function manifest(inputStepIds: string[]) {
  return {
    schema_version: "spawn.public-backroom-manifest.v1",
    room_id: "ABC-01",
    site: "F01-01-01",
    campus_id: "C01",
    source_kind: "blueprint",
    native_target_room_id: null,
    source_manifest_sha256: digest("a"),
    definition_sha256: digest("b"),
    registry_room_sha256: digest("c"),
    archetype: "research",
    visibility_default: "private",
    automatic_runs: false,
    custodian: { name: "Custodian", persona: "Persona", duties: ["Duty"] },
    services: [
      {
        service_id: "svc-1",
        title: "Service",
        required_inputs_schema: {
          type: "object",
          properties: {
            brief: { type: "string", minLength: 1, description: "Brief" },
            materials_and_permissions: {
              type: "string",
              minLength: 1,
              description: "Materials",
            },
          },
          required: ["brief", "materials_and_permissions"],
          additionalProperties: false,
        },
        permitted_outputs_and_rights: {
          outputs: ["report"],
          rights_scope: "private_review_only",
        },
        expected_turnaround_sec: 60,
        base_price_micro_usd: "100",
        currency: "USDC",
        verification_predicate: {
          type: "review_against_evidence",
          acceptance: "Accepted",
          required_stage_ids: ["step-01", "step-02"],
        },
      },
    ],
    skills: [
      {
        skill_id: "skill-1",
        version: 1,
        service_id: "svc-1",
        dependency_digests: [digest("d"), digest("e")],
      },
    ],
    native_stages: [
      {
        id: "step-01",
        contributor: "agent",
        evidence: "text",
        roleId: "researcher",
        action: "Research",
        roleName: "Researcher",
      },
      {
        id: "step-02",
        contributor: "agent",
        evidence: "text",
        roleId: "synthesizer",
        action: "Synthesize",
        inputStepIds,
        roleName: "Synthesizer",
      },
    ],
    declared_capabilities: ["research.cited_findings"],
    manifest_sha256: digest("f"),
  };
}

describe("backroom manifest stage inputs", () => {
  it("accepts distinct input steps", () => {
    expect(backroomManifestSchema.safeParse(manifest(["step-01"])).success).toBe(true);
  });

  it("refuses the same input step twice", () => {
    expect(
      backroomManifestSchema.safeParse(manifest(["step-01", "step-01"])).success,
    ).toBe(false);
  });
});
