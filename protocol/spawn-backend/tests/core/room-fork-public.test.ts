import { afterEach, describe, expect, it, vi } from "vitest";
import catalogue from "../../../catalogue/backroom-manifests.v1.json";
import { hash, rows } from "../../src/common";
import { roomDefinitionCommand } from "../../src/core/room-definition";
import { roomDefinitionRequest, roomLifecycleRequest } from "../../src/core/room-lifecycle-request";
import { power } from "../../src/core/room-lifecycle-observation";
import { parseBackroomCatalogue, sha256Hex, type BackroomManifest } from "../../src/core/platform-room-seed-manifest";
import { forkDependencies, resolveForkManifest } from "../../src/core/room-fork-manifest";
import { verifiedSkillsHash } from "../../src/core/room-skills";
import { backroomsFixture } from "./backrooms-host.fixture";

const all: ReturnType<typeof backroomsFixture>[] = [];
const fixture = (id = "fixture_project") => { const f = backroomsFixture(id); all.push(f); return f; };
afterEach(() => { for (const f of all.splice(0)) f.close(); });
const source = catalogue.manifests.find((m) => m.source_kind === "blueprint")!;
const cloneCommand = (id = source.room_id, key = "clone") =>
  roomDefinitionCommand.parse({ action: "clone", room_id: id, key, body: {} });
const request = (f: ReturnType<typeof fixture>, command: Parameters<typeof roomDefinitionRequest>[4],
  fence: Parameters<typeof roomDefinitionRequest>[6] = async (commit) => commit()) =>
  roomDefinitionRequest(f.sql, f.workspace, f.rooms, f.session, command, async () => {}, fence);

describe("public manifest projection and native fork", () => {
  it("publishes all 111 descriptors and complete dependency graphs without live installation identities", () => {
    const parsed = parseBackroomCatalogue(catalogue);
    expect(parsed.manifests).toHaveLength(111);
    expect(new Set(parsed.manifests.map((m) => m.campus_id)).size).toBe(11);
    expect(parsed.manifests.filter((m) => m.source_kind === "blueprint")).toHaveLength(100);
    expect(parsed.manifests.filter((m) => m.source_kind === "nativeTarget")).toHaveLength(8);
    expect(parsed.manifests.flatMap((m) => m.native_stages)).toHaveLength(325);
    expect(parsed.source_catalogue_sha256).toBe("f6091dd40e2913f9eedf6d708ba4766ced1075fa3663e16aa5581f398638770c");
    expect(parsed.manifests.every((m) => m.native_target_room_id === null && m.source_manifest_sha256 !== m.manifest_sha256)).toBe(true);
    expect(JSON.stringify(catalogue)).not.toMatch(/\broom_[a-f0-9]{32}\b|\bowner_[a-f0-9]{16,}\b/);
    for (const original of parsed.manifests) {
      expect(resolveForkManifest(original.site)).toEqual(original);
      const dependencies = forkDependencies(original);
      expect(dependencies.definition ? sha256Hex(dependencies.definition) : null).toBe(original.definition_sha256);
    }
  });

  it("rejects missing stages, dependency cycles and rehashed catalogue substitutions", () => {
    const bad = structuredClone(catalogue);
    const m = bad.manifests.find((m) => m.source_kind === "blueprint")!;
    m.native_stages[0].inputStepIds = [m.native_stages[0].id];
    const { manifest_sha256: _, ...payload } = m;
    m.manifest_sha256 = sha256Hex(payload);
    expect(() => parseBackroomCatalogue(bad)).toThrow("INVALID_BACKROOM_STAGE");
    const selected = resolveForkManifest(source.room_id)!;
    selected.skills.pop();
    const { manifest_sha256: ignored, ...changed } = selected;
    selected.manifest_sha256 = sha256Hex(changed);
    expect(() => forkDependencies(selected)).toThrow("FORK_DEPENDENCY_INCOMPLETE");
  });

  it.each([...new Set(catalogue.manifests.map((m) => m.campus_id))])("clones every room in %s as private, powered off and without inherited live authority", async (campus) => {
    const f = fixture(campus);
    for (const published of catalogue.manifests.filter((m) => m.campus_id === campus)) {
      const child = await request(f, cloneCommand(published.site, "clone_" + published.site));
      expect(child).toMatchObject({ visibility: "private", owner_id: f.scope.owner_id, campus_id: campus,
        cloned_from_room_id: published.room_id, cloned_from_manifest_sha256: published.manifest_sha256,
        roles: [], context: [], linked_tasks: [], artifacts: [], capabilities: [], session: null });
      expect(power(f.sql, child.room_id)).toMatchObject({ state: "off", power_generation: 1, lease_generation: 1 });
      expect(verifiedSkillsHash(child)).toBe(child.skills_manifest_sha256);
    }
    expect(f.effects).toEqual({ provider_calls: 0, spend_micro_usd: 0, dispatches: 0 });
    expect(rows(f.sql, "SELECT name FROM sqlite_master WHERE name LIKE '%portfolio%'")).toEqual([]);
  });

  it("recovers the exact clone receipt across host reconstruction without creating anything twice", async () => {
    const f = fixture(), first = await request(f, cloneCommand()), before = f.counts();
    const reopened = backroomsFixture("fixture_project", f.sql);
    expect(await request(reopened, cloneCommand())).toEqual(first);
    expect(reopened.counts()).toEqual(before);
    f.sql.exec("UPDATE room_workspaces SET owner='different_owner' WHERE room_id=?", first.room_id);
    await expect(request(reopened, cloneCommand())).rejects.toThrow("ROOM_NOT_OWNER");
  });

  it("refuses live room selectors, bad expected hashes and poisoned dependency input", async () => {
    const f = fixture();
    expect(resolveForkManifest("room_" + "a".repeat(32))).toBeUndefined();
    const live = f.createRoom();
    await expect(request(f, cloneCommand(live.room_id))).rejects.toThrow("LIVE_WORKSPACE_FORK_FORBIDDEN");
    const selected = cloneCommand();
    if (selected.action !== "clone") throw Error("fixture");
    selected.body.expected_manifest_sha256 = "0".repeat(64);
    await expect(request(f, selected)).rejects.toThrow("FORK_DEPENDENCY_INCOMPLETE");
    const corrupted = structuredClone(resolveForkManifest(source.room_id)!) as BackroomManifest;
    corrupted.services[0].title += " changed";
    expect(() => f.rooms.forkCatalogue(corrupted, undefined, f.workspace)).toThrow("FORK_DEPENDENCY_INCOMPLETE");
    expect(f.counts().rooms).toBe(1);
  });

  it("edits only local skills, retires the prior lease, and leaves source plus live capabilities untouched", async () => {
    const f = fixture(), child = await request(f, cloneCommand());
    const sourceBefore = resolveForkManifest(source.room_id);
    const gate = vi.fn(async (commit: () => Promise<typeof child>) => commit());
    const command = roomDefinitionCommand.parse({ action: "skills", room_id: child.room_id, key: "edit",
      body: { expected_revision: child.revision, skills: [{ skill_id: "local-review", instructions: "Check original evidence." }],
        local_capability_tags: ["local-review"], stage_instructions: { [source.native_stages[0].id]: "Use owner-provided evidence." } } });
    const edited = await request(f, command, gate);
    expect(gate).toHaveBeenCalledTimes(1);
    expect(edited.revision).toBe(child.revision + 1);
    expect(edited.capabilities).toEqual([]);
    expect(edited.roles).toEqual([]);
    expect(power(f.sql, child.room_id)).toMatchObject({ state: "off", lease_generation: 2, power_generation: 1 });
    expect(resolveForkManifest(source.room_id)).toEqual(sourceBefore);
    const originalHash = hash(edited.skill_dependencies);
    const noop = roomDefinitionCommand.parse({ ...command, key: "equivalent", body: { ...command.body, expected_revision: edited.revision } });
    expect(await request(f, noop, gate)).toEqual(edited);
    expect(gate).toHaveBeenCalledTimes(1);
    expect(power(f.sql, child.room_id)?.lease_generation).toBe(2);
    expect(hash(f.rooms.get(child.room_id).skill_dependencies)).toBe(originalHash);
    expect(await request(f, command, gate)).toEqual(edited);
    expect(f.effects.spend_micro_usd).toBe(0);
  });

  it("refuses retained skills that repeat a skill_id under a recomputed manifest hash", async () => {
    const f = fixture(), child = await request(f, cloneCommand());
    const stored = f.rooms.get(child.room_id);
    stored.skills = [...stored.skills!, { ...stored.skills![0], version: stored.skills![0].version + 1,
      instructions: "A second retained entry for the same skill." }];
    stored.skills_manifest_sha256 = sha256Hex({ skills: stored.skills,
      stage_instructions: stored.stage_instructions, local_capability_tags: stored.local_capability_tags });
    expect(() => verifiedSkillsHash(stored)).toThrow("ROOM_SKILLS_CORRUPT");
    f.rooms.put(stored);
    const command = roomDefinitionCommand.parse({ action: "skills", room_id: child.room_id, key: "duplicate-retained",
      body: { expected_revision: child.revision,
        skills: [{ skill_id: "local-review", instructions: "Check original evidence." }] } });
    await expect(request(f, command)).rejects.toThrow("ROOM_SKILLS_CORRUPT");
    expect(f.rooms.get(child.room_id).revision).toBe(child.revision);
  });

  it("refuses unknown stages, duplicate skill edits and corrupt retained dependencies before restart", async () => {
    const f = fixture(), child = await request(f, cloneCommand());
    const make = (body: object) => roomDefinitionCommand.parse({ action: "skills", room_id: child.room_id, key: "invalid",
      body: { expected_revision: child.revision, ...body } });
    await expect(request(f, make({ stage_instructions: { "missing-stage": "Review." } }))).rejects.toThrow("ROOM_STAGE_NOT_FOUND");
    await expect(request(f, make({ skills: [{ skill_id: "same", instructions: "A" }, { skill_id: "same", instructions: "B" }] })))
      .rejects.toThrow("INVALID_BODY");
    const stored = f.rooms.get(child.room_id);
    stored.skill_dependencies!.services[0].title += " corrupted";
    f.rooms.put(stored);
    await expect(roomLifecycleRequest(f.sql, f.workspace, f.rooms, f.session,
      { action: "restart", room_id: child.room_id, expected_revision: child.revision, key: "restart" },
      async () => {}, async (commit) => commit())).rejects.toThrow("FORK_DEPENDENCY_INCOMPLETE");
    expect(power(f.sql, child.room_id)?.state).toBe("off");
  });
});
