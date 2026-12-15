import { describe, expect, it } from "vitest";
import catalogue from "../../../catalogue/backroom-manifests.v1.json";
import { rows } from "../../src/common";
import {
  capabilityCompanion,
  createCapabilityCompanion,
} from "../../src/core/capability-companion";
import { CorePlatformRoomSeeder } from "../../src/core/platform-room-seed";
import { backroomsFixture } from "./backrooms-host.fixture";

function companionFixture() {
  const host = backroomsFixture("fixture_C01");
  const seeder = new CorePlatformRoomSeeder(
    host.sql,
    host.workspace,
    host.rooms,
    host.configuration,
  );
  const manifest = catalogue.manifests.find((m) => m.room_id === "INDEX-09")!;
  seeder.seedCampusWithSession(host.session, "C01");
  const companion = host.workspace.readWithSession(host.session, () =>
    createCapabilityCompanion(
      host.sql,
      host.workspace,
      {
        assertDiscoveryScope(workspace) {
          workspace.assertSqlAuthority(host.sql);
          host.rooms.assertDiscoveryScope(host.workspace);
        },
        create: (input) => host.rooms.create(input),
      },
      "companion",
      {
        visibility: "public",
        capability_manifest_sha256: manifest.manifest_sha256,
      },
    ),
  );
  const readBody = () =>
    rows<{ body: string }>(
      host.sql,
      "SELECT body FROM room_workspaces WHERE room_id=? AND owner=? AND project=?",
      companion.room_id,
      host.principal.owner_id,
      host.principal.project_id,
    )[0]!.body;
  const writeBody = (body: string) => {
    host.sql.exec(
      "UPDATE room_workspaces SET body=? WHERE room_id=? AND owner=? AND project=?",
      body,
      companion.room_id,
      host.principal.owner_id,
      host.principal.project_id,
    );
  };
  return { host, companion, manifest, readBody, writeBody };
}

describe("capability companion with a corrupt retained room body", () => {
  it("reports a malformed room body as a stale binding, not a raw SQLite error", () => {
    const { host, companion, writeBody } = companionFixture();
    try {
      expect(
        capabilityCompanion(host.sql, host.principal, companion.room_id),
      ).not.toBeNull();
      writeBody("not-json");
      expect(() =>
        capabilityCompanion(host.sql, host.principal, companion.room_id),
      ).toThrow("CAPABILITY_BINDING_STALE");
    } finally {
      host.sql.db.close();
    }
  });

  it("reads a duplicated visibility member last-wins, like JSON.parse", () => {
    const { host, companion, readBody, writeBody } = companionFixture();
    try {
      const parsed = JSON.parse(readBody()) as Record<string, unknown>;
      delete parsed.visibility;
      writeBody(
        `{"visibility":"public","visibility":"private",${JSON.stringify(parsed).slice(1)}`,
      );
      expect(
        capabilityCompanion(host.sql, host.principal, companion.room_id),
      ).toBeNull();
    } finally {
      host.sql.db.close();
    }
  });
});
