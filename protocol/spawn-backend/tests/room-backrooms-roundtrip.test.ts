import { afterEach, describe, expect, it } from "vitest";
import catalogue from "../../catalogue/backroom-manifests.v1.json";
import { room as roomSchema } from "../../src/api/roomSchemas";
import { CorePlatformRoomSeeder } from "../src/core/platform-room-seed";
import { roomDefinitionCommand } from "../src/core/room-definition";
import { roomDefinitionRequest } from "../src/core/room-lifecycle-request";
import { verifiedSkillsHash } from "../src/core/room-skills";
import type { RoomWorkspace } from "../src/room-contracts";
import { backroomsFixture } from "./core/backrooms-host.fixture";

const fixtures: ReturnType<typeof backroomsFixture>[] = [];
function fixture(project: string) {
  const result = backroomsFixture(project);
  fixtures.push(result);
  return result;
}
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); });
const campuses = [...new Set(catalogue.manifests.map((item) => item.campus_id))];
const blueprint = catalogue.manifests.find((item) => item.source_kind === "blueprint")!;
async function clone(f: ReturnType<typeof fixture>, source = blueprint.room_id) {
  return roomDefinitionRequest(f.sql, f.workspace, f.rooms, f.session,
    roomDefinitionCommand.parse({ action: "clone", room_id: source, key: "clone_" + encodeURIComponent(source), body: {} }),
    async () => {}, async (commit) => commit());
}

describe("Backrooms room read compatibility", () => {
  it("round-trips every independently cloned catalogue definition and its retained skills", async () => {
    let count = 0;
    for (const campus of campuses) {
      const f = fixture("roundtrip_clone_" + campus);
      for (const source of catalogue.manifests.filter((item) => item.campus_id === campus)) {
        const child = await clone(f, source.room_id);
        const parsed: RoomWorkspace = roomSchema.parse(child);
        expect(parsed).toEqual(child);
        expect(verifiedSkillsHash(parsed)).toBe(child.skills_manifest_sha256);
        count++;
      }
      expect(f.effects).toEqual({ provider_calls: 0, spend_micro_usd: 0, dispatches: 0 });
    }
    expect(count).toBe(111);
  });

  it("round-trips every freshly seeded campus including specialist roles and discovery plans", () => {
    let count = 0, specialists = 0;
    for (const campus of campuses) {
      const f = fixture("roundtrip_seed_" + campus);
      const core = new CorePlatformRoomSeeder(f.sql, f.workspace, f.rooms, f.configuration);
      const seeded = core.seedCampusWithSession(f.session, campus);
      for (const identity of seeded.identities) {
        const actual = f.rooms.get(identity.workspace_room_id);
        const parsed: RoomWorkspace = roomSchema.parse(actual);
        expect(parsed).toEqual(actual);
        specialists += parsed.roles.filter((role) => role.role === "specialist").length;
        count++;
      }
    }
    expect(count).toBe(111);
    expect(specialists).toBeGreaterThan(0);
  });

  it("retains local skill edits, source dependencies and the current skills digest", async () => {
    const f = fixture("roundtrip_edit"), child = await clone(f);
    const edited = await roomDefinitionRequest(f.sql, f.workspace, f.rooms, f.session,
      roomDefinitionCommand.parse({ action: "skills", room_id: child.room_id, key: "local-edit", body: {
        expected_revision: child.revision,
        skills: [{ skill_id: "owner-review", instructions: "Review the supplied evidence." }],
        local_capability_tags: ["owner-review"],
        stage_instructions: { [blueprint.native_stages[0].id]: "Check the original source before proceeding." },
      } }), async () => {}, async (commit) => commit());
    const parsed = roomSchema.parse(edited);
    expect(parsed).toEqual(edited);
    expect(verifiedSkillsHash(parsed)).toBe(edited.skills_manifest_sha256);
    expect(parsed.capabilities).toEqual([]);
    expect(parsed.roles).toEqual([]);
  });

  it("retains the owner's typed privacy checkpoint and rejects an invalid privacy state", async () => {
    const f = fixture("roundtrip_privacy"), child = await clone(f);
    const ready = { ...child, privacy: {
      version: "spawn.room-privacy.v1", engine: "rings", profile: "spawn.private-text.v1",
      state: "ready", phase: "ready", reason: null, retryable: false,
      checkpoint: { roomId: "a".repeat(64), uniqueAddress: "b".repeat(64), stateCommitment: "c".repeat(64), revision: "1" },
    } };
    expect(roomSchema.parse(ready)).toEqual(ready);
    expect(roomSchema.safeParse({ ...ready, privacy: { ...ready.privacy, checkpoint: null } }).success).toBe(false);
    expect(roomSchema.safeParse({ ...ready, workspace_access_policy: "public" }).success).toBe(false);
  });

  it("rejects malformed retained metadata without accepting private host fields in a dependency snapshot", async () => {
    const f = fixture("roundtrip_invalid"), child = await clone(f);
    for (const change of [
      { cloned_from_manifest_sha256: "invalid" },
      { skills_manifest_sha256: "invalid" },
      { campus_id: "C12" },
      { skills: [{ ...child.skills![0], version: 0 }] },
      { skill_dependencies: { ...child.skill_dependencies, unexpected_host_state: {} } },
      { skill_dependencies: { ...child.skill_dependencies, definition: { ...child.skill_dependencies!.definition, unexpected_host_state: {} } } },
    ]) expect(roomSchema.safeParse({ ...child, ...change }).success).toBe(false);
    const core = new CorePlatformRoomSeeder(f.sql, f.workspace, f.rooms, f.configuration);
    const seeded = core.seedCampusWithSession(f.session, blueprint.campus_id);
    const discovery = seeded.identities.map((id) => f.rooms.get(id.workspace_room_id)).find((room) => room.discovery)!;
    const invalid = structuredClone(discovery);
    invalid.discovery!.steps[0].inputStepIds = [invalid.discovery!.steps[0].id];
    expect(roomSchema.safeParse(invalid).success).toBe(false);
  });

  it("keeps legacy reads unchanged and preserves public validation refinements", () => {
    const f = fixture("roundtrip_legacy"), legacy = f.createRoom();
    expect(roomSchema.parse(legacy)).toEqual(legacy);
    expect(roomSchema.parse({ ...legacy, unrelated_host_field: "private" })).toEqual(legacy);
    expect(roomSchema.safeParse({ ...legacy, config: { kind: "art", style_notes: "" } }).success).toBe(false);
    expect(roomSchema.safeParse({ ...legacy, session: {
      session_id: "session_example", state: "blocked", reason: "\u2800", adapter_id: null,
      created_at: legacy.created_at, updated_at: legacy.updated_at,
    } }).success).toBe(false);
  });
});
