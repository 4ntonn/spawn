import { z } from "zod";
import { assert, hash } from "../common";
import type { PlatformRoomPublicServiceProjection } from "./platform-room-public-service";
import { validatePixelGridService } from "./pixel-grid-service";

import {
  roomRoutingCapability,
  type RoomRoutingCapability,
} from "./native-work-requirement";
export { roomRoutingCapability, type RoomRoutingCapability };
const roomId = /^[A-Za-z0-9_-]{1,160}(?![\s\S])/;
const maxRoutingBatchSize = 256;

/** Bound each native lookup, including the directory approval list before it
 * enters a workspace. Reject ambiguous IDs even if a filter would hide them. */
export function validRoomRoutingBatch(rooms: readonly { room_id: string }[]) {
  if (!Array.isArray(rooms) || rooms.length > maxRoutingBatchSize) return false;
  const seen = new Set<string>();
  for (const room of rooms) {
    const id = room?.room_id;
    if (typeof id !== "string" || !roomId.test(id) || seen.has(id))
      return false;
    seen.add(id);
  }
  return true;
}

export const roomRoutingRequest = z
  .object({
    required_capabilities: z
      .array(roomRoutingCapability)
      .min(1)
      .max(5)
      .refine((values) => new Set(values).size === values.length),
    exclude_room_ids: z
      .array(z.string().regex(roomId))
      .max(16)
      .refine((values) => new Set(values).size === values.length)
      .default([]),
  })
  .strict()
  // Both lists are sets (duplicates are refused above): canonicalize their
  // order so the same selection requested in another order is the same
  // request, with the same selection_hash.
  .transform((request) => ({
    required_capabilities: [...request.required_capabilities].sort(),
    exclude_room_ids: [...request.exclude_room_ids].sort(),
  }));
export type RoomRoutingRequest = z.infer<typeof roomRoutingRequest>;

/** Only the primary service. Variants need their own identity and readiness. */
export function supportedRoomCapabilities(
  room: PlatformRoomPublicServiceProjection,
): RoomRoutingCapability[] {
  const service = room.public_service;
  if (
    service.commission.status !== "quote_required" ||
    service.commission.blockers.length ||
    !service.contact ||
    !service.registered_roles.length ||
    service.registered_roles.some((role) => role.registration !== "registered")
  )
    return [];
  if (room.kind === "research") return ["research.cited_findings"];
  if (room.kind === "coding") return ["coding.diff_review"];
  const kinds = service.commission.media_output_kinds ?? [];
  const recipes = service.commission.media_recipes ?? [];
  const result: RoomRoutingCapability[] = [];
  if (
    kinds.includes("image") &&
    recipes.some(
      (recipe) => recipe.available && recipe.request.kind === "image",
    )
  )
    result.push("art.image_generate");
  if (
    kinds.includes("video") &&
    recipes.some(
      (recipe) => recipe.available && recipe.request.kind === "video",
    )
  )
    result.push("video.render");
  return result;
}

/** Public projections must come from the existing native directory. This is a
 * read-only candidate selector, never a quote, consent or dispatch authority. */
export function selectRoomRoutes(
  raw: unknown,
  rooms: readonly PlatformRoomPublicServiceProjection[],
) {
  const parsed = roomRoutingRequest.safeParse(raw);
  assert(parsed.success, "INVALID_ROOM_ROUTING_REQUEST", 422);
  const request = parsed.data;
  assert(validRoomRoutingBatch(rooms), "ROOM_ROUTING_DIRECTORY_INVALID", 503);
  const serviceIds = new Set(
    rooms.map((room) => room.public_service.service_id),
  );
  assert(
    serviceIds.size === rooms.length,
    "ROOM_ROUTING_DIRECTORY_INVALID",
    503,
  );
  const candidates = rooms
    .flatMap((room) => {
      const service = room.public_service;
      const variants = (service.native_text_services ?? []).map((raw) => {
        const value = validatePixelGridService(raw);
        assert(
          value.source_service_id === service.service_id &&
            value.source_service_hash === service.service_hash &&
            value.source_room_id === room.room_id &&
            !serviceIds.has(value.service_id),
          "ROOM_ROUTING_DIRECTORY_INVALID",
          503,
        );
        serviceIds.add(value.service_id);
        return value;
      });
      if (request.exclude_room_ids.includes(room.room_id)) return [];
      const capabilities = supportedRoomCapabilities(room);
      const pixelCandidates = variants
        .filter(
          (value) =>
            value.available &&
            value.blockers.length === 0 &&
            request.required_capabilities.every(
              (capability) => capability === "art.pixel_grid",
            ) &&
            capabilities.includes("research.cited_findings"),
        )
        .map((value) => ({
          room_id: room.room_id,
          name: room.name,
          service_id: value.service_id,
          service_hash: value.service_hash,
          capabilities: ["art.pixel_grid" as const],
          quote_required: true as const,
        }));
      if (
        !request.required_capabilities.every((capability) =>
          capabilities.includes(capability),
        )
      )
        return pixelCandidates;
      return [
        {
          room_id: room.room_id,
          name: room.name,
          service_id: service.service_id,
          service_hash: service.service_hash,
          capabilities,
          quote_required: true as const,
        },
        ...pixelCandidates,
      ];
    })
    .sort((a, b) =>
      a.service_id < b.service_id ? -1 : a.service_id > b.service_id ? 1 : 0,
    );
  return {
    schema_version: "spawn.room-routing.v1" as const,
    status: candidates.length
      ? ("candidates_available" as const)
      : ("no_eligible_service" as const),
    request,
    candidates,
    selection_hash: hash({ request, candidates }),
  };
}

export function roomRoutingQuery(search: URLSearchParams): RoomRoutingRequest {
  assert(
    [...search.keys()].every(
      (key) => key === "capability" || key === "exclude_room_id",
    ),
    "INVALID_ROOM_ROUTING_REQUEST",
    422,
  );
  const result = roomRoutingRequest.safeParse({
    required_capabilities: search.getAll("capability"),
    exclude_room_ids: search.getAll("exclude_room_id"),
  });
  assert(result.success, "INVALID_ROOM_ROUTING_REQUEST", 422);
  return result.data;
}
