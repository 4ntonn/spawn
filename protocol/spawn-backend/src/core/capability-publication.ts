import { hash, rows } from "../common";
import type { Principal } from "../contracts";
import { custodianPublication } from "./room-custodian";
import {
  capabilityItem,
  capabilityPage,
  type CapabilityQuery,
  type CapabilitySource,
} from "./capability-directory";
import { capabilityScope, type ReceiverPin } from "./capability-reachability";
import { PlatformRoomDirectoryStore } from "./platform-room-directory";
import type { PlatformRoomSeedProjection } from "./platform-room-seed-contracts";
import type { PlatformRoomPublicServiceProjection } from "./platform-room-public-service";

type Authority = Parameters<typeof custodianPublication>[1] & {
  approvals(pins: ReceiverPin[]): Promise<(number | null)[]>;
  platform(
    rooms: PlatformRoomSeedProjection[],
  ): Promise<PlatformRoomPublicServiceProjection[]>;
};
interface Listing {
  principal: string;
  revision: number;
  projection: string | null;
}

// The public index supplies candidates only. Membership, the room revision
// and any eligible portfolio evidence are verified at their respective sources.
export class CapabilityPublication {
  constructor(private host: Authority) {}
  private listing(id: string) {
    return rows<Listing>(
      this.host.sql,
      "SELECT principal,revision,projection FROM owner_room_directory WHERE room_id=?",
      id,
    )[0];
  }
  private async read(id: string, host: Authority = this.host) {
    const listing = this.listing(id);
    const publication = await custodianPublication({ id }, host);
    if (
      !publication ||
      hash(listing ?? null) !== hash(this.listing(id) ?? null)
    )
      return null;
    const { view, snapshot } = publication;
    const source: CapabilitySource = {
      snapshot,
      publication: { room_id: id, name: view.room.name },
    };
    const item = capabilityItem(id, source);
    if (!item) return null;
    // A catalogue metadata approval is not an owner accepting messages.
    const pin: ReceiverPin | null =
      view.source === "published_room" && listing?.projection
        ? {
            room_id: id,
            scope: capabilityScope(JSON.parse(listing.principal) as Principal),
            revision: listing.revision,
            manifest_sha256: item.manifest_sha256,
            services: item.services.length
              ? item.services.map((s) => s.service_id)
              : ["inquiry"],
          }
        : null;
    return {
      source,
      pin,
      record: hash(listing ?? null),
      platform: view.source === "platform_catalogue",
    };
  }
  async resolve(id: string) {
    const entry = await this.read(id);
    return entry?.pin ?? null;
  }
  async page(query: CapabilityQuery) {
    const { sql, configuration } = this.host;
    const approved = rows(
      sql,
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='platform_room_directory'",
    ).length
      ? new PlatformRoomDirectoryStore(sql, configuration).list()
      : [];
    // The six historically approved platform projections and the communal
    // lobby are merged with every currently published owner room, not seeds.
    const ids = rows<{ room_id: string }>(
      sql,
      `SELECT room_id FROM owner_room_directory WHERE projection IS NOT NULL
      UNION SELECT value AS room_id FROM json_each(?) ORDER BY room_id LIMIT ? OFFSET ?`,
      JSON.stringify(["backrooms_main", ...approved.map((r) => r.room_id)]),
      query.limit + 1,
      query.cursor,
    ).map((r) => r.room_id);
    const batch = ids.slice(0, query.limit);
    const batchSet = new Set(batch);
    const listings = new Map(
      batch.map((id) => [id, this.listing(id)] as const),
    );
    const plainPlatform = approved.filter(
      (room) => batchSet.has(room.room_id) && !listings.get(room.room_id),
    );
    const platformCandidates = approved.some((room) => {
      if (!batchSet.has(room.room_id)) return false;
      const listing = listings.get(room.room_id);
      return !listing || listing.projection === null;
    });
    const batchedPlatform = plainPlatform.length
      ? this.host.readPlatform(plainPlatform, undefined).then((result) => {
          if (!Array.isArray(result) || result.length !== plainPlatform.length)
            throw new Error("PUBLIC_BACKROOM_UNAVAILABLE");
          return new Map(
            plainPlatform.map((room, index) => [room.room_id, result[index]]),
          );
        })
      : null;
    const platformPromise = platformCandidates
      ? this.host.platform(approved).catch(() => [])
      : Promise.resolve([]);
    const plainPlatformIds = new Set(plainPlatform.map((room) => room.room_id));
    const pageHost: Authority = batchedPlatform
      ? {
          ...this.host,
          readPlatform: async (rooms, tokenMarkerRevision) => {
            if (
              tokenMarkerRevision === undefined &&
              rooms.length === 1 &&
              plainPlatformIds.has(rooms[0].room_id)
            ) {
              const resolved = await batchedPlatform;
              return [resolved.get(rooms[0].room_id) ?? null];
            }
            return this.host.readPlatform(rooms, tokenMarkerRevision);
          },
        }
      : this.host;
    const observed = await Promise.all(
      batch.map((id) => this.read(id, pageHost).catch(() => null)),
    );
    const pins = observed.flatMap((o) => (o?.pin ? [o.pin] : []));
    const [admissions, platform] = await Promise.all([
      pins.length
        ? this.host.approvals(pins).catch(() => pins.map(() => null))
        : [],
      observed.some((o) => o?.platform) ? platformPromise : [],
    ]);
    const byId = new Map(pins.map((p, i) => [p.room_id, admissions[i]]));
    const records = new Map(batch.map((id, i) => [id, observed[i]]));
    return capabilityPage(
      query,
      ids,
      async (id) => {
        const entry = records.get(id);
        if (!entry) return null;
        const generation = byId.get(id);
        return {
          ...entry.source,
          platform: entry.platform
            ? platform.find((p) => p.room_id === id)
            : undefined,
          acceptsRequests: !!generation,
          admission_revision: generation ?? undefined,
        };
      },
      (id) => records.get(id)?.record === hash(this.listing(id) ?? null),
    );
  }
}
