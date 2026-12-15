import { describe, expect, it } from "vitest";
import { hash } from "../../src/common";
import { PlatformRoomDirectoryStore } from "../../src/core/platform-room-directory";
import { PLATFORM_ROOM_SEED_CONFIGURATION } from "../fixtures/backrooms-public";
import { TestSql } from "../sql";

describe("platform room directory stored rows", () => {
  it("refuses a stored projection that no longer matches the approved packet", () => {
    const sql = new TestSql();
    const directory = new PlatformRoomDirectoryStore(
      sql,
      PLATFORM_ROOM_SEED_CONFIGURATION,
    );
    const { packet, operator, source_artifact_sha256 } =
      PLATFORM_ROOM_SEED_CONFIGURATION;
    const template = packet.templates[0];
    const projection = {
      room_id: "room_plat_0",
      name: template.name,
      description: template.description,
      kind: template.kind,
      owned_by: "platform" as const,
      seed_state: "idle" as const,
      state_observed_at: "2026-12-01T00:00:00Z",
      agents: [],
      tasks: [],
      public_contact: null,
      service: { availability: "unconfigured" as const, customer_price: null },
      provenance: {
        catalogue_id: packet.catalogue_id,
        catalogue_version: packet.catalogue_version,
        seed_id: template.seed_id,
        template_version: template.template_version,
        manifest_digest: packet.manifest_digest,
        plan_digest: packet.plan.digest,
        source_artifact_sha256,
      },
    };
    directory.publish({
      principal: operator,
      publication_id: hash({
        domain: "spawn.platform-room-seed-publication.v1",
        owner: operator.owner_id,
        project: operator.project_id,
        plan_digest: packet.plan.digest,
        seed_id: template.seed_id,
      }),
      projection_hash: hash(projection),
      projection,
    });
    expect(directory.list()).toEqual([projection]);
    const renamed = { ...projection, name: "Renamed platform room" };
    sql.exec(
      "UPDATE platform_room_directory SET body=?,projection_hash=?",
      JSON.stringify(renamed),
      hash(renamed),
    );
    expect(() => directory.list()).toThrow("PLATFORM_DIRECTORY_CORRUPT");
    const reseeded = {
      ...projection,
      provenance: { ...projection.provenance, seed_id: "unknown-seed" },
    };
    sql.exec(
      "UPDATE platform_room_directory SET body=?,projection_hash=?",
      JSON.stringify(reseeded),
      hash(reseeded),
    );
    expect(() => directory.list()).toThrow("PLATFORM_DIRECTORY_CORRUPT");
  });
});
