import { z } from "zod";
import { hash } from "../common";
import type { BullServiceRegistry } from "./bull-services";

const name = z.string().min(1);
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const stage = z
  .object({
    id: name,
    contributor: z.enum(["agent", "human"]),
    evidence: z.enum(["text", "record", "image", "video"]),
  })
  .strict();
const room = z
  .object({
    id: name,
    definition_hash: digest,
    input: name,
    deliverable: name,
    acceptance: name,
    stages: z.array(stage).min(1),
    exchanges: z.array(z.object({ target: name, request: name }).strict()),
  })
  .strict();
export const bullCoverageCatalogue = z
  .object({
    version: z.literal(1),
    rooms: z.array(room).min(1),
    native_targets: z.array(z.object({ id: name, room_id: name }).strict()),
  })
  .strict()
  .superRefine((value, ctx) => {
    function unique(ids: string[]) {
      if (new Set(ids).size !== ids.length)
        ctx.addIssue({
          code: "custom",
          message: "Duplicate catalogue identity",
        });
    }
    const ids = [...value.rooms, ...value.native_targets].map(
      (item) => item.id,
    );
    unique(ids);
    unique(value.native_targets.map((item) => item.room_id));
    const known = new Set(ids);
    for (const item of value.rooms) {
      unique(item.stages.map((s) => s.id));
      unique(item.exchanges.map((edge) => edge.target));
      if (item.exchanges.some((edge) => !known.has(edge.target)))
        ctx.addIssue({
          code: "custom",
          message: "Unknown exchange target in " + item.id,
        });
    }
  });
type Room = z.infer<typeof room>;
type Availability =
  | "directory_not_checked"
  | "no_visible_installation"
  | "operator_withheld"
  | "no_available_offer"
  | "work_sample_unverified"
  | "qualified_offer";
type Assistance = "specialist_assisted" | "human_assisted" | "agent_work";
type OfferPage = ReturnType<BullServiceRegistry["list"]>;
type Offer = OfferPage["offers"][number];
type InstalledOffer = Offer & {
  target_template_id: string;
  room_id: string;
  definition_hash: string;
  room_source: "materialized_blueprint" | "published_native_room";
  enrollment_revision: string;
};

/** Read inside the caller's visibility boundary. Only return bindings from an
 * installed, current registry and reviews from its authenticated evidence store. */
export interface BullCoverageReader {
  bindings(
    blueprintId: string,
    definitionHash: string,
  ): Promise<readonly string[]>;
  page(roomId: string, after: string): Promise<OfferPage>;
  acceptedQualification(evidenceHash: string): Promise<unknown>;
  /** Optional owner-visible statement for the whole blueprint. Never infer withdrawal from absence. */
  operatorWithheld?(
    blueprintId: string,
    definitionHash: string,
  ): Promise<boolean>;
}

/** The hosted owner discovery endpoint accepts a template ID. Its installed room,
 * publication and opt-in generation have separate identities. */
export interface BullInstalledCoverageReader extends Pick<
  BullCoverageReader,
  "acceptedQualification" | "operatorWithheld"
> {
  discover(
    targetTemplateId: string,
    after: string,
  ): Promise<{ offers: InstalledOffer[]; next_cursor: string | null }>;
}

export const bullServiceQualification = z
  .object({
    schema: z.literal("bull_service_qualification.v1"),
    definition_hash: digest,
    service_card_hash: digest,
    reviewer_id: name,
    input_hash: digest,
    artifact_hash: digest,
    review_hash: digest,
    stages: z.array(stage.extend({ receipt_hash: digest })).min(1),
  })
  .strict();

async function collectPages<T extends Offer>(
  pageFor: (
    after: string,
  ) => Promise<{ offers: T[]; next_cursor: string | null }>,
  belongs: (offer: T) => boolean,
) {
  const offers: T[] = [];
  let after = "";
  for (;;) {
    const page = await pageFor(after);
    for (const offer of page.offers) {
      if (
        !belongs(offer) ||
        offer.card.availability !== "available" ||
        !Number.isSafeInteger(offer.available_slots) ||
        offer.available_slots <= 0 ||
        offer.currency !== "USDC" ||
        offer.chain !== "base"
      )
        throw new Error("Invalid Bull discovery response");
      offers.push(offer);
    }
    if (page.next_cursor === null) return offers;
    if (!page.next_cursor || page.next_cursor <= after)
      throw new Error("Bull directory cursor failed to advance");
    after = page.next_cursor;
  }
}

function matchesSample(raw: unknown, blueprint: Room, offer: Offer) {
  const parsed = bullServiceQualification.safeParse(raw);
  if (!parsed.success) return false;
  const record = parsed.data;
  if (
    hash(record) !== offer.qualification_evidence_hash ||
    record.definition_hash !== blueprint.definition_hash ||
    record.service_card_hash !== hash(offer.card) ||
    record.reviewer_id !== offer.reviewer_id ||
    record.stages.length !== blueprint.stages.length
  )
    return false;
  const byStage = new Map(record.stages.map((s) => [s.id, s]));
  return blueprint.stages.every((expected) => {
    const seen = byStage.get(expected.id);
    return (
      seen?.contributor === expected.contributor &&
      seen.evidence === expected.evidence
    );
  });
}

export async function assessBullRoomCoverage(
  raw: unknown,
  reader?: BullCoverageReader | BullInstalledCoverageReader,
) {
  const catalogue = bullCoverageCatalogue.parse(raw);
  const rooms = [];
  const publicDirectory = new Map<string, Promise<Offer[]>>();
  const nativeDirectory = new Map<string, Promise<InstalledOffer[]>>();
  function publicOffers(id: string, source: BullCoverageReader) {
    let found = publicDirectory.get(id);
    if (!found) {
      found = collectPages(
        (after) => source.page(id, after),
        (offer) => offer.card.room_id === id,
      );
      publicDirectory.set(id, found);
    }
    return found;
  }
  function installedOffers(
    target: string,
    source: BullInstalledCoverageReader,
  ) {
    let found = nativeDirectory.get(target);
    if (!found) {
      found = collectPages(
        (after) => source.discover(target, after),
        (o) =>
          o.card.room_id === target &&
          o.target_template_id === target &&
          !!o.room_id &&
          digest.safeParse(o.enrollment_revision).success &&
          digest.safeParse(o.definition_hash).success,
      );
      nativeDirectory.set(target, found);
    }
    return found;
  }
  for (const blueprint of catalogue.rooms) {
    const requiresSpecialist = blueprint.stages.some(
      (s) => s.evidence !== "text",
    );
    const requiresHuman = blueprint.stages.some(
      (s) => s.contributor === "human",
    );
    const assistance: Assistance = requiresSpecialist
      ? "specialist_assisted"
      : requiresHuman
        ? "human_assisted"
        : "agent_work";
    const candidates: {
      offer: Offer;
      room_id: string;
      enrollment_revision?: string;
    }[] = [];
    let hasVisibleBinding: boolean | undefined;
    if (reader && "discover" in reader) {
      for (const offer of await installedOffers(blueprint.id, reader)) {
        if (
          offer.room_source === "materialized_blueprint" &&
          offer.definition_hash === blueprint.definition_hash
        ) {
          candidates.push({
            offer,
            room_id: offer.room_id,
            enrollment_revision: offer.enrollment_revision,
          });
        }
      }
    } else if (reader) {
      const bindings = new Set(
        await reader.bindings(blueprint.id, blueprint.definition_hash),
      );
      hasVisibleBinding = bindings.size > 0;
      for (const room_id of bindings)
        for (const offer of await publicOffers(room_id, reader))
          candidates.push({ room_id, offer });
    }
    const qualified = [];
    for (const { room_id, offer, enrollment_revision } of candidates) {
      if (
        matchesSample(
          await reader!.acceptedQualification(
            offer.qualification_evidence_hash,
          ),
          blueprint,
          offer,
        )
      )
        qualified.push({
          room_id,
          service_id: offer.card.service_id,
          service_revision: offer.service_revision,
          ...(enrollment_revision ? { enrollment_revision } : {}),
          qualification_evidence_hash: offer.qualification_evidence_hash,
        });
    }
    const withheld = reader?.operatorWithheld
      ? await reader.operatorWithheld(blueprint.id, blueprint.definition_hash)
      : false;
    const status: Availability = !reader
      ? "directory_not_checked"
      : withheld
        ? "operator_withheld"
        : hasVisibleBinding === false
          ? "no_visible_installation"
          : !candidates.length
            ? "no_available_offer"
            : !qualified.length
              ? "work_sample_unverified"
              : "qualified_offer";
    rooms.push({
      id: blueprint.id,
      definition_hash: blueprint.definition_hash,
      assistance,
      status,
      qualified: withheld ? [] : qualified,
    });
  }
  const byRoom = new Map(rooms.map((item) => [item.id, item]));
  const native = new Map(
    catalogue.native_targets.map((item) => [item.id, item.room_id]),
  );
  const directions = [];
  for (const source of catalogue.rooms) {
    for (const edge of source.exchanges) {
      const target = byRoom.get(edge.target);
      let recipientStatus: Availability | "listed_native_offer" | undefined =
        target?.status;
      if (!target) {
        const nativeId = native.get(edge.target)!;
        const offers =
          reader && "discover" in reader
            ? (await installedOffers(edge.target, reader)).filter(
                (o) =>
                  o.room_source === "published_native_room" &&
                  o.room_id === nativeId,
              )
            : reader
              ? await publicOffers(nativeId, reader)
              : [];
        recipientStatus = !reader
          ? "directory_not_checked"
          : offers.length
            ? "listed_native_offer"
            : "no_available_offer";
      }
      directions.push({
        from: source.id,
        to: edge.target,
        target_kind: target ? "blueprint" : "native",
        request_hash: hash(edge.request),
        recipient_status: recipientStatus,
        exchange_status: "requires_peer_receipt",
      });
    }
  }
  return { catalogue_hash: hash(catalogue), rooms, directions };
}
