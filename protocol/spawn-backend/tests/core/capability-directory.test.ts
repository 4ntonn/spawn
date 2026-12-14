import { describe, expect, it, vi } from "vitest";
import catalogue from "../../../catalogue/backroom-manifests.v1.json";
import {
  capabilityItem,
  capabilityPage,
  capabilityQuery,
  type CapabilityItem,
  type CapabilitySource,
} from "../../src/core/capability-directory";
import type { PlatformRoomPublicServiceProjection } from "../../src/core/platform-room-public-service";
import { CapabilityPublication } from "../../src/core/capability-publication";
import { hash } from "../../src/common";
import { PlatformRoomDirectoryStore } from "../../src/core/platform-room-directory";
import { PLATFORM_ROOM_SEED_CONFIGURATION, fixtureRoomId } from "../fixtures/backrooms-public";
import { parseBackroomCatalogue } from "../../src/core/platform-room-seed-manifest";
import { currentCustodian } from "../../src/core/room-custodian";
import { platformBackroomMetadata } from "../../src/public-backroom-reader";
import { TestSql } from "../sql";

const { manifests } = parseBackroomCatalogue(catalogue);
const query = (s = "") => capabilityQuery(new URLSearchParams(s));
const index = manifests.find((m) => m.room_id === "INDEX-09")!;
const id = fixtureRoomId(index);
const snapshot = {
  room_id: id,
  manifest_sha256: index.manifest_sha256,
  portfolio: [],
};
const source = { snapshot, acceptsRequests: true, admission_revision: 7 };
const published = {
  room_id: "room_owner",
  name: "INDEX-09",
  description: "not in the capability projection",
};
const custom = {
  snapshot: null,
  publication: published,
  acceptsRequests: true,
  admission_revision: 2,
};

describe("public capabilities", () => {
  it("resolves each approved ID by publication and drops withdrawals during the admission check", async () => {
    const sql = new TestSql();
    try {
      sql.exec(
        "CREATE TABLE owner_room_directory(room_id TEXT PRIMARY KEY, principal TEXT, revision INTEGER, projection TEXT)",
      );
      sql.exec("CREATE TABLE projections(id TEXT,kind TEXT,body TEXT)");
      const proofs = new Map(
        manifests.map((m, n) => {
          const room_id = "room_" + String(n).padStart(3, "0");
          const principal = {
            owner_id: "owner_" + n,
            project_id: "project_" + n,
            wallet_public_key: "1".repeat(32),
          };
          const projection = {
            room_id,
            name: "shared alias",
            description: "",
            agents: [],
            tasks: [],
          };
          sql.exec(
            "INSERT INTO owner_room_directory VALUES (?,?,1,?)",
            room_id,
            JSON.stringify(principal),
            JSON.stringify(projection),
          );
          return [
            room_id,
            {
              revision: 1,
              projection,
              snapshot: {
                room_id,
                manifest_sha256: m.manifest_sha256,
                portfolio: [],
              },
            },
          ];
        }),
      );
      let withdraw = false;
      const directory = new CapabilityPublication({
        sql,
        transaction: (fn) => sql.transaction(fn),
        configuration: PLATFORM_ROOM_SEED_CONFIGURATION,
        readOwned: async (_principal, roomId) => proofs.get(roomId) ?? null,
        readPlatform: async () => [],
        platform: async () => [],
        approvals: async (pins) => {
          if (withdraw)
            sql.exec(
              "UPDATE owner_room_directory SET projection=NULL, revision=2 WHERE room_id='room_000'",
            );
          return pins.map(() => 1);
        },
      });
      const visible: CapabilityItem[] = [];
      let cursor: string | null = "0";
      while (cursor !== null) {
        const page = await directory.page(
          query("availability=available&limit=20&cursor=" + cursor),
        );
        visible.push(...page.items);
        cursor = page.next_cursor;
      }
      expect(visible.map((item) => item.room_id)).toEqual([...proofs.keys()]);
      for (const item of visible) {
        expect(await directory.resolve(item.room_id)).toMatchObject({
          room_id: item.room_id,
          services: item.services.map((s) => s.service_id),
          manifest_sha256: item.manifest_sha256,
        });
      }
      withdraw = true;
      const refreshed = await directory.page(query("availability=available"));
      expect(refreshed.items.map((item) => item.room_id)).not.toContain(
        "room_000",
      );
      expect(await directory.resolve("room_000")).toBeNull();
    } finally {
      sql.db.close();
    }
  });

  it("paginates all 111 current public bindings across 11 campuses and never lists a seed on its own", async () => {
    // Synthetic publication of each manifest under a separate Workspace identity.
    const approvals = new Map<string, CapabilitySource>(
      manifests.map((m, i) => {
        const room_id = "room_" + i.toString().padStart(3, "0");
        return [
          room_id,
          {
            snapshot: {
              room_id,
              manifest_sha256: m.manifest_sha256,
              portfolio: [],
            },
          },
        ];
      }),
    );
    const ids = [...approvals.keys()];
    const seen: CapabilityItem[] = [];
    let offset = 0;
    do {
      const page = await capabilityPage(
        query("limit=10&cursor=" + offset),
        ids.slice(offset, offset + 11),
        async (key) => approvals.get(key) ?? null,
      );
      seen.push(...page.items);
      if (page.next_cursor === null) break;
      expect(Number(page.next_cursor)).toBe(offset + 10);
      offset += 10;
    } while (offset < ids.length);
    expect(seen.map((item) => item.room_id)).toEqual(ids);
    expect(new Set(seen.map((item) => item.campus_id)).size).toBe(11);
    expect(
      seen.every(
        (item) =>
          item.availability === "unavailable" && !item.authorizes_charge,
      ),
    ).toBe(true);
    expect(
      (await capabilityPage(query(), [], async () => source)).items,
    ).toEqual([]);
    expect(
      (await capabilityPage(query(), ids.slice(0, 10), async () => null)).items,
    ).toEqual([]);
  });

  it("requires affirmative receiver readiness and uses independent platform qualification", () => {
    const platform = {
      room_id: id,
      name: index.room_id,
      kind: index.archetype,
      public_service: {
        contact: { name: "hidden-contact" },
        readiness: { status: "ready" },
        registered_roles: [{ registration: "registered" }],
        commission: { status: "quote_required", blockers: [] },
      },
    } as unknown as PlatformRoomPublicServiceProjection;
    const item = capabilityItem(id, { snapshot, platform });
    expect(item).toMatchObject({
      availability: "unavailable",
      admission_revision: null,
      commission: "quote_required",
      authorizes_charge: false,
    });
    expect(JSON.stringify(item)).not.toMatch(
      /hidden-contact|system_instructions|dependency_digests/,
    );
    platform.public_service.contact = null;
    expect(capabilityItem(id, { ...source, platform })).toMatchObject({
      availability: "available",
      admission_revision: 7,
      commission: "unavailable",
    });
    expect(
      capabilityItem(id, { snapshot, acceptsRequests: true })?.availability,
    ).toBe("unavailable");
    expect(capabilityItem("room_foreign", { ...source, platform })).toBeNull();
    expect(() => capabilityItem("room_foreign", source)).toThrow(
      "CUSTODIAN_UNAVAILABLE",
    );
  });

  it("never grants a copied name the matching template or advertises unknown pricing as zero", async () => {
    const item = capabilityItem(published.room_id, custom);
    expect(item).toMatchObject({
      name: "INDEX-09",
      manifest_sha256: null,
      services: [],
      skills: [],
      campus_id: null,
      declared_capabilities: [],
      availability: "available",
      commission: "unavailable",
    });
    expect(JSON.stringify(item)).not.toContain(published.description);
    expect(capabilityItem(id, custom)).toBeNull();
    expect(capabilityItem(id, { snapshot: null })).toBeNull();
    const page = await capabilityPage(
      query("max_price_micro_usd=0"),
      [id, published.room_id],
      async (key) => (key === id ? source : custom),
    );
    expect(page.items.map((row) => row.room_id)).toEqual([id]);
    expect(page.items[0].services[0]).toMatchObject({
      base_price_micro_usd: "0",
      currency: "USDC",
      terms: "planning_defaults",
    });
  });

  it("intersects filters on one verified offer, preserving exact decimal bounds", async () => {
    const search = async (s: string) =>
      (await capabilityPage(query(s), [id], async () => source)).items;
    const f = new URLSearchParams({
      campus_id: index.campus_id,
      skill: index.skills[0].skill_id,
      service: index.services[0].service_id,
      max_price_micro_usd: "9007199254740993123456",
      modality: index.archetype,
      availability: "available",
      capability: index.declared_capabilities[0],
      verified_portfolio_count: "0",
    });
    expect(await search(f.toString())).toHaveLength(1);
    expect(await search("archetype=" + index.archetype)).toHaveLength(1);
    for (const [key, value] of Object.entries({
      campus_id: index.campus_id === "C01" ? "C02" : "C01",
      skill: "other",
      service: "other",
      modality: "video",
      availability: "unavailable",
      capability: "media.upload",
      verified_portfolio_count: "1",
    })) {
      const modified = new URLSearchParams(f);
      modified.set(key, value);
      expect(await search(modified.toString()), key).toEqual([]);
    }
  });

  it("counts only currently confirmed receipts, without exposing any artifact identifiers", async () => {
    const evidence = {
      room_id: id,
      manifest_sha256: index.manifest_sha256,
      service_id: index.services[0].service_id,
      modality: index.archetype,
      specialist_contribution_id: "artifact_" + "a".repeat(32),
      final_integrated_artifact_id: "artifact_" + "b".repeat(32),
      artifact_digest_sha256: "c".repeat(64),
      verification_predicate_passed: true as const,
      verification_receipt_sha256: "d".repeat(64),
      acceptance_receipt_sha256: "e".repeat(64),
      settlement_receipt_sha256: "f".repeat(64),
      customer_grant_sha256: "1".repeat(64),
      seller_grant_sha256: "2".repeat(64),
      entry_sha256: "3".repeat(64),
    };
    const read = async (confirmed: string[]) => ({
      snapshot: await currentCustodian(
        { owner_id: "seller", project_id: "project" },
        () => ({ ...snapshot, portfolio: [evidence] }),
        async () => confirmed,
      ),
    });
    const filter = query("min_verified_portfolio_count=1");
    const page = await capabilityPage(filter, [id], () =>
      read([evidence.entry_sha256]),
    );
    expect(page.items[0].verified_portfolio_count).toBe(1);
    expect(JSON.stringify(page)).not.toMatch(
      /artifact_|grant_sha256|receipt_sha256/,
    );
    expect((await capabilityPage(filter, [id], () => read([]))).items).toEqual(
      [],
    );
  });

  it("checks tombstones after the last read and advances even with an empty filtered page", async () => {
    let visible = true;
    const read = vi.fn(async (key: string) => {
      if (key === id) return source;
      await Promise.resolve();
      visible = false;
      return null;
    });
    const page = await capabilityPage(
      query("limit=2"),
      [id, "room_private", "room_later"],
      read,
      () => visible,
    );
    expect(read).toHaveBeenCalledTimes(2);
    expect(page).toEqual({
      schema_version: "spawn.public-capabilities.v1",
      items: [],
      next_cursor: "2",
    });
  });

  it("rejects unknown fields, ambiguous selectors, oversized windows and noncanonical amounts", () => {
    for (const s of [
      "limit=0",
      "limit=21",
      "limit=01",
      "cursor=-1",
      "cursor=99999999999999999",
      "verified_portfolio_count=2.1",
      "skill=x&skill=x",
      "modality=art&archetype=art",
      "availability=private",
      "campus_id=C12",
      "max_price_micro_usd=1e3",
      "max_price_micro_usd=00",
      "max_price_micro_usd=" + "9".repeat(31),
      "owner_id=x",
      "__proto__=x",
      "private=true",
    ])
      expect(() => query(s), s).toThrow("INVALID_CAPABILITY_QUERY");
  });

  it("batches plain platform reads, overlaps platform metadata, and honors tombstones", async () => {
    const sql = new TestSql();
    try {
      sql.exec(
        "CREATE TABLE owner_room_directory(room_id TEXT PRIMARY KEY, principal TEXT, revision INTEGER, projection TEXT)",
      );
      sql.exec("CREATE TABLE projections(id TEXT,kind TEXT,body TEXT)");
      const directory = new PlatformRoomDirectoryStore(
        sql,
        PLATFORM_ROOM_SEED_CONFIGURATION,
      );
      const { packet, operator, source_artifact_sha256 } =
        PLATFORM_ROOM_SEED_CONFIGURATION;
      const templates = packet.templates.slice(0, 3);
      const approved = templates.map((t, idx) => {
        const room_id = "room_plat_" + idx;
        const projection = {
          room_id,
          name: t.name,
          description: t.description,
          kind: t.kind,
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
            seed_id: t.seed_id,
            template_version: t.template_version,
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
            seed_id: t.seed_id,
          }),
          projection_hash: hash(projection),
          projection,
        });
        return projection;
      });
      // Third platform room has an active token marker (projection=NULL, revision>=2).
      sql.exec(
        "INSERT INTO owner_room_directory VALUES (?,?,2,NULL)",
        approved[2].room_id,
        JSON.stringify(operator),
      );
      let platformStartedDuringRead = false;
      let releaseRead!: () => void;
      const readGate = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      const readPlatformCalls: Array<{
        ids: string[];
        tokenMarkerRevision: number | undefined;
      }> = [];
      const readPlatform = vi.fn(
        async (
          rooms: Array<{ room_id: string; name: string; description: string }>,
          tokenMarkerRevision?: number,
        ) => {
          readPlatformCalls.push({
            ids: rooms.map((r) => r.room_id),
            tokenMarkerRevision,
          });
          if (tokenMarkerRevision === undefined) await readGate;
          return rooms.map((r) => platformBackroomMetadata(r));
        },
      );
      const platform = vi.fn(async () => {
        platformStartedDuringRead = true;
        releaseRead();
        return approved.map((r) => ({
          room_id: r.room_id,
          name: r.name,
          kind: r.kind,
          public_service: {
            contact: { name: "desk" },
            readiness: { status: "ready" },
            registered_roles: [{ registration: "registered" }],
            commission: {
              status: "quote_required",
              blockers: [],
              media_output_kinds: ["image", "video"],
              media_recipes: [
                { available: true, request: { kind: "image" } },
                { available: true, request: { kind: "video" } },
              ],
            },
          },
        })) as unknown as PlatformRoomPublicServiceProjection[];
      });
      const publication = new CapabilityPublication({
        sql,
        transaction: (fn) => sql.transaction(fn),
        configuration: PLATFORM_ROOM_SEED_CONFIGURATION,
        readOwned: async () => null,
        readPlatform,
        platform,
        approvals: async () => [],
      });
      const page = await publication.page(query("limit=10"));
      expect(platformStartedDuringRead).toBe(true);
      expect(platform).toHaveBeenCalledTimes(1);
      // One batched call for plain platform rooms [0, 1], one single-room call for token-marked [2].
      expect(readPlatformCalls).toEqual([
        {
          ids: [approved[0].room_id, approved[1].room_id],
          tokenMarkerRevision: undefined,
        },
        { ids: [approved[2].room_id], tokenMarkerRevision: 2 },
      ]);
      expect(page.items.map((item) => item.room_id)).toEqual([
        "backrooms_main",
        ...approved.map((r) => r.room_id),
      ]);
      expect(
        page.items.find((item) => item.room_id === approved[0].room_id)
          ?.commission,
      ).toBe("quote_required");

      // Mid-read withdrawal/tombstone on room 1 removes it without breaking remaining items.
      const tombstonePublication = new CapabilityPublication({
        sql,
        transaction: (fn) => sql.transaction(fn),
        configuration: PLATFORM_ROOM_SEED_CONFIGURATION,
        readOwned: async () => null,
        readPlatform: async (rooms, rev) => {
          await Promise.resolve();
          if (rev === undefined)
            sql.exec(
              "INSERT INTO owner_room_directory VALUES (?,?,1,NULL)",
              approved[1].room_id,
              JSON.stringify(operator),
            );
          return rooms.map((r) => platformBackroomMetadata(r));
        },
        platform: async () => [],
        approvals: async () => [],
      });
      const after = await tombstonePublication.page(query("limit=10"));
      expect(after.items.map((item) => item.room_id)).not.toContain(
        approved[1].room_id,
      );
      expect(after.items.map((item) => item.room_id)).toContain(
        approved[0].room_id,
      );
    } finally {
      sql.db.close();
    }
  });

  it("isolates per-room RPC failures and degrades fail-closed if approvals fail", async () => {
    const sql = new TestSql();
    try {
      sql.exec(
        "CREATE TABLE owner_room_directory(room_id TEXT PRIMARY KEY, principal TEXT, revision INTEGER, projection TEXT)",
      );
      sql.exec("CREATE TABLE projections(id TEXT,kind TEXT,body TEXT)");
      const entries = manifests.slice(0, 2).map((m, n) => {
        const room_id = "room_owned_" + n;
        const principal = {
          owner_id: "owner_" + n,
          project_id: "project_" + n,
          wallet_public_key: "1".repeat(32),
        };
        const projection = {
          room_id,
          name: "Room " + n,
          description: "",
          agents: [],
          tasks: [],
        };
        sql.exec(
          "INSERT INTO owner_room_directory VALUES (?,?,1,?)",
          room_id,
          JSON.stringify(principal),
          JSON.stringify(projection),
        );
        return { room_id, projection, manifest: m };
      });
      const directory = new CapabilityPublication({
        sql,
        transaction: (fn) => sql.transaction(fn),
        configuration: PLATFORM_ROOM_SEED_CONFIGURATION,
        readOwned: async (_principal, roomId) => {
          if (roomId === entries[0].room_id)
            throw new Error("PUBLIC_BACKROOM_UNAVAILABLE");
          const entry = entries[1];
          return {
            revision: 1,
            projection: entry.projection,
            snapshot: {
              room_id: entry.room_id,
              manifest_sha256: entry.manifest.manifest_sha256,
              portfolio: [],
            },
          };
        },
        readPlatform: async () => [],
        platform: async () => [],
        approvals: async () => {
          throw new Error("AUTH_TIMEOUT");
        },
      });
      const page = await directory.page(query("limit=10"));
      expect(page.items.map((i) => i.room_id)).toEqual([
        "backrooms_main",
        entries[1].room_id,
      ]);
      const healthy = page.items.find((i) => i.room_id === entries[1].room_id)!;
      expect(healthy.availability).toBe("unavailable");
      expect(healthy.admission_revision).toBeNull();
      expect(healthy.authorizes_charge).toBe(false);
    } finally {
      sql.db.close();
    }
  });
});
