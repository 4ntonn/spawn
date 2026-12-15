import { z } from "zod";
import { assert, hasVisibleLabel } from "../common";
import { microUsd } from "../compute-credit-contracts";
import type { PlatformRoomPublicServiceProjection } from "./platform-room-public-service";
import {
  backroomManifestSchema,
  campusIdSchema,
} from "./platform-room-seed-manifest";
import {
  custodianManifest,
  custodianRoomId,
  custodianView,
} from "./room-custodian";
import { supportedRoomCapabilities } from "./room-routing";

const numberParameter = z
  .union([
    z.int().nonnegative(),
    z
      .string()
      .max(16)
      .regex(/^(0|[1-9][0-9]*)$/)
      .transform(Number),
  ])
  .pipe(z.int().nonnegative());
const identifier = z
  .string()
  .max(160)
  .regex(/^[a-z0-9][a-z0-9._-]*$/);
const { archetype, declared_capabilities } = backroomManifestSchema.shape;
const maxPageSize = 20;
const filters = z.strictObject({
  skill: identifier.optional(),
  service: identifier.optional(),
  capability: declared_capabilities.element.optional(),
  campus_id: campusIdSchema.optional(),
  archetype: archetype.optional(),
  modality: archetype.optional(),
  max_price_micro_usd: microUsd.optional(),
  verified_portfolio_count: numberParameter.optional(),
  min_verified_portfolio_count: numberParameter.optional(),
  availability: z.enum(["available", "unavailable"]).optional(),
  cursor: numberParameter
    .pipe(z.int().max(Number.MAX_SAFE_INTEGER - maxPageSize))
    .default(0),
  limit: numberParameter.pipe(z.int().min(1).max(maxPageSize)).default(10),
});
export const capabilityQuerySchema = filters.refine(
  (query) =>
    !(query.archetype && query.modality) &&
    !(
      query.verified_portfolio_count !== undefined &&
      query.min_verified_portfolio_count !== undefined
    ),
);
export type CapabilityQuery = z.infer<typeof capabilityQuerySchema>;

export function capabilityQuery(search: URLSearchParams): CapabilityQuery {
  const params: Record<string, string> = {};
  for (const [key, value] of search) {
    assert(
      Object.hasOwn(filters.shape, key) && !Object.hasOwn(params, key),
      "INVALID_CAPABILITY_QUERY",
      422,
    );
    params[key] = value;
  }
  const result = capabilityQuerySchema.safeParse(params);
  assert(result.success, "INVALID_CAPABILITY_QUERY", 422);
  return result.data;
}

/** Internal inputs from the current public directory and receiver. Never bind
 * this structure from an HTTP body or enumerate private seed identities. */
export interface CapabilitySource {
  snapshot: unknown;
  publication?: { room_id: string; name: string };
  platform?: PlatformRoomPublicServiceProjection;
  acceptsRequests?: boolean;
  admission_revision?: number;
}

export function capabilityItem(id: string, source: CapabilitySource) {
  const { publication, platform, snapshot } = source;
  if (
    !custodianRoomId.safeParse(id).success ||
    (publication && publication.room_id !== id) ||
    (platform && platform.room_id !== id)
  )
    return null;

  // An ordinary published room can accept an inquiry without a catalogue
  // binding. Never infer its services from its name, description or local tags.
  const view = snapshot === null ? null : custodianView(id, snapshot);
  const manifest = view && custodianManifest(view.manifest_sha256);
  if (!manifest && !publication) return null;
  const name = publication?.name ?? manifest?.room_id;
  if (
    !name ||
    typeof name !== "string" ||
    Array.from(name).length > 100 ||
    !hasVisibleLabel(name)
  )
    return null;

  const revision = source.admission_revision;
  const available =
    source.acceptsRequests === true &&
    revision !== undefined &&
    Number.isSafeInteger(revision) &&
    revision > 0;
  const quoteReady =
    manifest?.source_kind === "nativeTarget" &&
    platform?.name === manifest.room_id &&
    platform.kind === manifest.archetype &&
    platform.public_service.readiness.status === "ready" &&
    supportedRoomCapabilities(platform).length > 0;

  return {
    room_id: id,
    name,
    manifest_sha256: manifest?.manifest_sha256 ?? null,
    campus_id: manifest?.campus_id ?? null,
    archetype: manifest?.archetype ?? null,
    declared_capabilities: [...(manifest?.declared_capabilities ?? [])],
    skills: view?.skills ?? [],
    services: (view?.services ?? []).map(
      ({ service_id, title, base_price_micro_usd, currency }) => ({
        service_id,
        title,
        base_price_micro_usd,
        currency,
        terms: "planning_defaults" as const,
      }),
    ),
    // Count only the Custodian's current, dual-consented evidence window.
    verified_portfolio_count: new Set(
      view?.portfolio.map((item) => item.entry_sha256),
    ).size,
    availability: available ? ("available" as const) : ("unavailable" as const),
    admission_revision: available ? revision : null,
    commission: quoteReady
      ? ("quote_required" as const)
      : ("unavailable" as const),
    authorizes_charge: false as const,
  };
}
export type CapabilityItem = NonNullable<ReturnType<typeof capabilityItem>>;

function matches(item: CapabilityItem, query: CapabilityQuery) {
  const kind = query.archetype ?? query.modality;
  if (
    (query.campus_id && item.campus_id !== query.campus_id) ||
    (kind && item.archetype !== kind) ||
    (query.capability &&
      !item.declared_capabilities.includes(query.capability)) ||
    (query.availability && item.availability !== query.availability) ||
    (query.verified_portfolio_count !== undefined &&
      item.verified_portfolio_count !== query.verified_portfolio_count) ||
    item.verified_portfolio_count < (query.min_verified_portfolio_count ?? 0)
  )
    return false;
  if (!query.skill && !query.service && query.max_price_micro_usd === undefined)
    return true;
  // A cheap service may not satisfy a different skill on the same room.
  return item.services.some(
    (offer) =>
      (!query.service || offer.service_id === query.service) &&
      (query.max_price_micro_usd === undefined ||
        BigInt(offer.base_price_micro_usd) <=
          BigInt(query.max_price_micro_usd)) &&
      (!query.skill ||
        item.skills.some(
          (skill) =>
            skill.skill_id === query.skill &&
            skill.service_id === offer.service_id,
        )),
  );
}

/** ids is an ordered window of up to limit + 1 publication candidates, already
 * offset by cursor. A bounded scan may have no matches and still return a
 * continuation. Never encode a rejected room identity in a public cursor. */
export async function capabilityPage(
  query: CapabilityQuery,
  ids: readonly string[],
  read: (id: string) => Promise<CapabilitySource | null>,
  current: (id: string) => boolean = () => true,
) {
  const validated = capabilityQuerySchema.parse(query);
  const { limit, cursor } = validated;
  const batch = ids.slice(0, limit);
  assert(
    new Set(batch).size === batch.length,
    "INVALID_CAPABILITY_DIRECTORY",
    503,
  );
  const observed = await Promise.all(
    batch.map(async (id) => {
      const source = await read(id);
      return source && capabilityItem(id, source);
    }),
  );
  const items = observed.filter(
    (item): item is CapabilityItem =>
      item !== null && current(item.room_id) && matches(item, validated),
  );
  return {
    schema_version: "spawn.public-capabilities.v1" as const,
    items,
    next_cursor: ids.length > limit ? String(cursor + limit) : null,
  };
}
