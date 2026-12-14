import { describe, expect, it } from "vitest";
import catalogue from "../../../catalogue/backroom-manifests.v1.json";
import { CorePlatformRoomSeeder } from "../../src/core/platform-room-seed";
import { seededCapability } from "../../src/core/room-custodian";
import { backroomsFixture } from "./backrooms-host.fixture";
import { createCapabilityCompanion, capabilityCompanion } from "../../src/core/capability-companion";

const route = "PLATFORM SEED CONSTELLATION v1";

// As in T01, each real campus lives in its own authorized Workspace.
function fixture(campus: string) {
  const host = backroomsFixture("fixture_" + campus);
  const seeder = new CorePlatformRoomSeeder(host.sql, host.workspace, host.rooms, host.configuration);
  return { db: host.sql, owner: host.scope, seeder, binding: host.session,
    packet: host.configuration.packet, host };
}

describe("server-verified public companion declarations", () => {
  it("creates an independent public companion only inside the current seed owner's command", () => {
    const { db, owner, seeder, binding, host } = fixture("C01");
    try {
      const manifest = catalogue.manifests.find(m => m.room_id === "INDEX-09")!;
      const body = { visibility: "public", capability_manifest_sha256: manifest.manifest_sha256 };
      const create = (key: string) => host.workspace.readWithSession(binding, () =>
        createCapabilityCompanion(db, host.workspace, {
          assertDiscoveryScope(workspace) {
            workspace.assertSqlAuthority(db);
            host.rooms.assertDiscoveryScope(host.workspace);
          },
          create: input => host.rooms.create(input),
        }, key, body));
      expect(() => create("unseeded")).toThrow("CAPABILITY_SEED_REQUIRED");
      seeder.seedCampusWithSession(binding, "C01");
      const companion = create("companion");
      expect(companion).toMatchObject({ visibility: "public", kind: "research", name: "INDEX-09", roles: [] });
      expect(companion.workspace_access_policy).toBeUndefined();
      expect(companion.privacy).toBeUndefined();
      expect(capabilityCompanion(db, host.principal, companion.room_id)).toEqual({
        room_id: companion.room_id, manifest_sha256: manifest.manifest_sha256, portfolio: [],
      });
      expect(create("companion")).toEqual(companion);
      expect(() => create("duplicate")).toThrow("CAPABILITY_ALREADY_BOUND");
      expect(capabilityCompanion(db, { ...host.principal, owner_id: "other" }, companion.room_id)).toBeNull();
      expect(owner).toEqual(host.scope);
      host.revoke();
      expect(() => create("revoked")).toThrow();
      expect(host.effects).toEqual({ provider_calls: 0, spend_micro_usd: 0, dispatches: 0 });
    } finally {
      db.db.close();
    }
  });

  it("resolves 111 distinct catalogue manifests without private room state or IDs", () => {
    const observed = new Set<string>();
    const campuses = new Set(catalogue.manifests.map((m) => m.campus_id));
    expect(campuses.size).toBe(11);
    for (const campus of campuses) {
      const { db, owner, seeder, binding } = fixture(campus);
      try {
        const receipt = seeder.seedCampusWithSession(binding, campus);
        db.db.exec("DROP TABLE room_workspaces; PRAGMA query_only=ON");
        for (const {
          manifest_sha256,
          workspace_room_id,
        } of receipt.identities) {
          const result = seededCapability(db, owner, manifest_sha256);
          expect(result).toEqual(
            catalogue.manifests.find(
              (m) => m.manifest_sha256 === manifest_sha256,
            ),
          );
          expect(JSON.stringify(result)).not.toContain(workspace_room_id);
          observed.add(manifest_sha256);
        }
      } finally {
        db.db.close();
      }
    }
    expect(observed.size).toBe(111);
  }, 30_000);

  it("rejects other scopes, unseeded campuses and ambiguous commands", () => {
    const { db, owner, seeder, binding } = fixture("C01");
    try {
      const digest = catalogue.manifests.find(
        (m) => m.campus_id === "C01",
      )!.manifest_sha256;
      expect(seededCapability(db, owner, digest)).toBeNull();
      const receipt = seeder.seedCampusWithSession(binding, "C01");
      expect(
        seededCapability(db, { ...owner, owner_id: "other" }, digest),
      ).toBeNull();
      expect(
        seededCapability(db, { ...owner, project_id: "other" }, digest),
      ).toBeNull();
      expect(
        seededCapability(
          db,
          owner,
          catalogue.manifests.find((m) => m.campus_id === "C02")!
            .manifest_sha256,
        ),
      ).toBeNull();
      expect(seededCapability(db, owner, "0".repeat(64))).toBeNull();
      db.exec(
        "INSERT INTO commands SELECT route,'copied',body_hash,result FROM commands WHERE route=?",
        route,
      );
      expect(seededCapability(db, owner, digest)).toBeNull();
      db.exec(
        "UPDATE commands SET result=? WHERE route=? AND key='copied'",
        JSON.stringify({ ...receipt, identities: [receipt.identities[0]] }),
        route,
      );
      expect(seededCapability(db, owner, digest)).toBeNull();
      db.exec(
        "UPDATE commands SET result=? WHERE route=? AND key='copied'",
        JSON.stringify(receipt),
        route,
      );
      db.exec("DELETE FROM commands WHERE route=? AND key<>'copied'", route);
      expect(seededCapability(db, owner, digest)).toBeNull();
    } finally {
      db.db.close();
    }
  });

  it("rejects changed, duplicate or incomplete T01 identities and stale metadata", () => {
    const { db, owner, seeder, binding } = fixture("C01");
    try {
      const receipt = seeder.seedCampusWithSession(binding, "C01");
      const [first, second, ...rest] = receipt.identities;
      const read = () => seededCapability(db, owner, first.manifest_sha256);
      expect(read()).not.toBeNull();
      for (const change of [
        { registry_sha256: "0".repeat(64) },
        { campus_id: "C02" },
        { automatic_runs: true },
        { offers_enabled: true },
        { identities: [first] },
        { identities: [first, first, ...rest] },
        { identities: [first, "bad", ...rest] },
        ...[
          { site: second.site },
          { room_id: second.room_id },
          { manifest_sha256: second.manifest_sha256 },
          { workspace_room_id: second.workspace_room_id },
          { workspace_room_id: "missing" },
        ].map((patch) => ({
          identities: [{ ...first, ...patch }, second, ...rest],
        })),
      ]) {
        db.exec(
          "UPDATE commands SET result=? WHERE route=?",
          JSON.stringify({ ...receipt, ...change }),
          route,
        );
        expect(read()).toBeNull();
      }
      db.exec("UPDATE commands SET result='{' WHERE route=?", route);
      expect(read()).toBeNull();
      db.exec(
        "UPDATE commands SET result=?, body_hash='invalid' WHERE route=?",
        JSON.stringify(receipt),
        route,
      );
      expect(read()).toBeNull();
    } finally {
      db.db.close();
    }
  });

  it("does not authorize a legacy six-room installation", () => {
    const { db, owner, seeder, binding, packet } = fixture("C01");
    try {
      seeder.seedWithSession(binding, "legacy", {
        catalogue_id: packet.catalogue_id,
        catalogue_version: packet.catalogue_version,
        manifest_digest: packet.manifest_digest,
        plan_digest: packet.plan.digest,
      });
      for (const template of packet.templates) {
        const manifest = catalogue.manifests.find(
          (m) => m.room_id === template.name,
        )!;
        expect(
          seededCapability(db, owner, manifest.manifest_sha256),
        ).toBeNull();
      }
    } finally {
      db.db.close();
    }
  });
});
