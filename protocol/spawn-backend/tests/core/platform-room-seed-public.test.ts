import { afterEach, describe, expect, it } from "vitest";
import catalogue from "../../../catalogue/backroom-manifests.v1.json";
import { hash, rows } from "../../src/common";
import { CorePlatformRoomSeeder } from "../../src/core/platform-room-seed";
import { parsePlatformSeedConfiguration, platformSeedScope } from "../../src/core/platform-room-seed-contracts";
import { discoveryRooms } from "../../../src/features/backrooms/discovery/catalog";
import { backroomsFixture } from "./backrooms-host.fixture";

const all: ReturnType<typeof backroomsFixture>[] = [];
const fixture = (id = "fixture_project") => { const f = backroomsFixture(id); all.push(f); return f; };
afterEach(() => { for (const f of all.splice(0)) f.close(); });
const seeder = (f: ReturnType<typeof fixture>, c: unknown = f.configuration) =>
  new CorePlatformRoomSeeder(f.sql, f.workspace, f.rooms, c);
const request = (f: ReturnType<typeof fixture>) => ({ catalogue_id: f.configuration.packet.catalogue_id,
  catalogue_version: f.configuration.packet.catalogue_version, manifest_digest: f.configuration.packet.manifest_digest,
  plan_digest: f.configuration.packet.plan.digest });

describe("portable native platform seeding", () => {
  it("requires an explicitly supplied trusted configuration and exact regenerated packet", () => {
    const f = fixture();
    expect(seeder(f, null).previewWithSession(f.session)).toMatchObject({ configured: false, activation: "none", offers_enabled: false });
    expect(() => seeder(f, null).seedCampusWithSession(f.session, "C01")).toThrow("PLATFORM_SEED_NOT_CONFIGURED");
    const changed = structuredClone(f.configuration); changed.packet.draft.agents[0].input.name += " changed";
    expect(() => parsePlatformSeedConfiguration(changed)).toThrow("PLATFORM_SEED_PACKET_CHANGED");
    expect(f.counts()).toEqual({ rooms: 0, agents: 0, commands: 0 });
  });

  it("seeds the six registered templates and preserves every original step receipt across reconstruction", () => {
    const f = fixture(), core = seeder(f);
    const receipt = core.seedWithSession(f.session, "seed", request(f));
    expect(receipt).toMatchObject({ activation: "none", offers_enabled: false });
    expect(receipt.identities).toHaveLength(6);
    const counts = f.counts();
    expect(counts.rooms).toBe(6);
    expect(counts.agents).toBe(f.configuration.packet.draft.agents.length);
    expect(seeder(f).seedWithSession(f.session, "seed", request(f))).toEqual(receipt);
    expect(seeder(f).registeredWithSession(f.session)).toEqual(receipt.registration);
    expect(f.counts()).toEqual(counts);
    for (const step of receipt.registration.progress.steps) {
      expect(core.originalResponseWithSession(f.session, step.step_id, step.idempotency_key)).toBeTruthy();
      expect(() => core.originalResponseWithSession(f.session, step.step_id, "different-key")).toThrow("PLATFORM_SEED_ORIGINAL_RECEIPT_REQUIRED");
    }
    const projections = core.publicationsWithSession(f.session);
    expect(projections).toHaveLength(6);
    expect(JSON.stringify(projections)).not.toContain(f.principal.owner_id);
    expect(JSON.stringify(projections)).not.toContain(f.principal.wallet_public_key);
    for (const p of projections) {
      expect(p.projection).toMatchObject({ agents: [], tasks: [], public_contact: null,
        seed_state: "idle", service: { availability: "unconfigured", customer_price: null } });
      expect(p.projection_hash).toBe(hash(p.projection));
      core.acknowledgePublicationWithSession(f.session, p.publication_id, p.projection_hash);
    }
    expect(core.publicationsWithSession(f.session)).toEqual([]);
    expect(f.effects).toEqual({ provider_calls: 0, spend_micro_usd: 0, dispatches: 0 });
  });

  it("refuses operator, scope and same-version configuration substitution", () => {
    const f = fixture();
    const wrong = structuredClone(f.configuration); wrong.operator.owner_id = "different_owner";
    expect(() => seeder(f, wrong).seedWithSession(f.session, "seed", request(f))).toThrow("PLATFORM_SEED_OPERATOR_REQUIRED");
    seeder(f).seedWithSession(f.session, "seed", request(f));
    const reconfigured = structuredClone(f.configuration); reconfigured.publish_catalogue = false;
    expect(() => seeder(f, reconfigured).seedWithSession(f.session, "seed", request(f))).toThrow("PLATFORM_SEED_VERSION_CONFLICT");
    expect(platformSeedScope(f.principal)).not.toBe(platformSeedScope({ ...f.principal, project_id: "different_project" }));
  });

  it("seeds all 111 rooms in eleven authorized campus scopes with complete fresh definitions and idempotent replay", () => {
    const campuses = [...new Set(catalogue.manifests.map((m) => m.campus_id))];
    let rooms = 0, agents = 0;
    for (const campus of campuses) {
      const f = fixture("seed_" + campus), core = seeder(f);
      const result = core.seedCampusWithSession(f.session, campus);
      const expected = catalogue.manifests.filter((m) => m.campus_id === campus);
      expect(result.identities.map((x) => x.room_id)).toEqual(expected.map((x) => x.room_id));
      expect(result).toMatchObject({ automatic_runs: false, offers_enabled: false });
      const before = f.counts();
      expect(seeder(f).seedCampusWithSession(f.session, campus)).toEqual(result);
      expect(f.counts()).toEqual(before);
      expect(before.rooms).toBeLessThanOrEqual(50);
      for (const item of result.identities) {
        const room = f.rooms.get(item.workspace_room_id);
        expect(room.visibility).toBe("private");
        expect(room.linked_tasks).toEqual([]); expect(room.artifacts).toEqual([]); expect(room.session).toBeNull();
        expect(item.manifest_sha256).toBe(expected.find((m) => m.room_id === item.room_id)!.manifest_sha256);
        if (room.discovery) {
          expect(room.discovery.steps.every((step) => step.taskIds.length === 0 && step.accepted === null)).toBe(true);
          expect(room.discovery.agentRoles.filter((role) => role.kind === "agent").every((role) => role.agentId !== null)).toBe(true);
        }
      }
      rooms += before.rooms; agents += before.agents;
      expect(f.effects).toEqual({ provider_calls: 0, spend_micro_usd: 0, dispatches: 0 });
    }
    expect(rooms).toBe(111);
    expect(agents).toBe(discoveryRooms.flatMap((d) => d.residents.filter((r) => r.kind === "agent")).length);
  });

  it("refuses unknown campuses, revoked sessions and unconfigured provider routes without partial writes", () => {
    const f = fixture(), core = seeder(f);
    expect(() => core.seedCampusWithSession(f.session, "C12")).toThrow("INVALID_SEED_CAMPUS");
    const blueCampus = catalogue.manifests.find((m) => m.source_kind === "blueprint")!.campus_id;
    Object.assign(f.workspace.routes[0], { provider: "direct_provider" });
    expect(() => core.seedCampusWithSession(f.session, blueCampus)).toThrow("MODEL_UNAVAILABLE");
    expect(f.counts()).toEqual({ rooms: 0, agents: 0, commands: 0 });
    f.revoke();
    expect(() => core.seedCampusWithSession(f.session, "C01")).toThrow("SESSION_REVOKED");
    expect(rows(f.sql, "SELECT * FROM room_workspaces")).toEqual([]);
  });

  it("keeps service publication authority independently installed after seed completion", () => {
    const f = fixture(), core = seeder(f);
    core.seedWithSession(f.session, "seed", request(f));
    expect(() => core.serviceDefinitionsWithSession(f.session)).toThrow("PLATFORM_SERVICE_BINDING_REQUIRED");
    expect(f.effects.spend_micro_usd).toBe(0);
  });
});
