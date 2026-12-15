import { z } from "zod";
import { DomainError, hash, hasVisibleLabel } from "../common";
import type { BullServiceRegistry } from "./bull-services";

// Catalogue ids, inputs, deliverables and acceptance text of only blank
// rendering name nothing a reviewer can read, and trim() alone lets
// them through.
const name = z
  .string()
  .min(1)
  .refine(
    hasVisibleLabel,
    "Must contain visible text",
  );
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
    if (value.native_targets.some((item) => ids.includes(item.room_id)))
      ctx.addIssue({
        code: "custom",
        message: "Native target room is a catalogue identity",
      });
    const known = new Set(ids);
    for (const item of value.rooms) {
      unique(item.stages.map((s) => s.id));
      unique(item.exchanges.map((edge) => edge.target));
      if (item.exchanges.some((edge) => !known.has(edge.target)))
        ctx.addIssue({
          code: "custom",
          message: "Unknown exchange target in " + item.id,
        });
      // An exchange direction is a peer direction (the report marks it
      // requires_peer_receipt): a room naming itself is not a peer, and
      // counting it inflates the room's peer coverage with a direction
      // no peer can ever receipt.
      if (item.exchanges.some((edge) => edge.target === item.id))
        ctx.addIssue({
          code: "custom",
          message: "Exchange target is the room itself in " + item.id,
        });
    }
  });
type Room = z.infer<typeof room>;
type Availability =
  | "directory_not_checked"
  | "census_incomplete"
  | "no_visible_installation"
  | "operator_withheld"
  | "no_available_offer"
  | "work_sample_unverified"
  | "qualified_offer";
type Assistance = "specialist_assisted" | "human_assisted" | "agent_work";
type OfferPage = ReturnType<BullServiceRegistry["list"]>;
type Offer = OfferPage["offers"][number];
type InstalledOffer = Omit<Offer, "available_slots"> & {
  available_slots: number | null;
  target_template_id: string;
  room_id: string;
  definition_hash: string;
  room_source: "materialized_blueprint" | "published_native_room";
  enrollment_revision: string;
};

/** Immutable selection for a trusted, permission-scoped evidence reader.
 * The evidence digest is integrity, not permission. Public reference readers
 * have no separate enrollment revision; installed readers must check it. */
export interface BullQualificationScope {
  target_template_id: string;
  room_id: string;
  definition_hash: string;
  service_id: string;
  service_revision: string;
  enrollment_revision: string | null;
  service_card_hash: string;
  reviewer_id: string;
  qualification_evidence_hash: string;
}

/** Read inside the caller's visibility boundary. Only return bindings from an
 * installed, current registry and reviews from its authenticated evidence store. */
export interface BullCoverageReader {
  bindings(
    blueprintId: string,
    definitionHash: string,
  ): Promise<readonly string[]>;
  page(roomId: string, after: string): Promise<OfferPage>;
  acceptedQualification(
    evidenceHash: string,
    scope: Readonly<BullQualificationScope>,
  ): Promise<unknown>;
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

export interface BullCoverageLimits {
  maxBindingReads: number;
  maxBindings: number;
  maxPages: number;
  maxOffers: number;
  maxSamples: number;
}

// Aggregate limits across the entire census, not per room or directory.
const defaultCoverageLimits: Readonly<BullCoverageLimits> = {
  maxBindingReads: 256,
  maxBindings: 1024,
  maxPages: 512,
  maxOffers: 4096,
  maxSamples: 1024,
};

class CoverageBudget {
  readonly limits: BullCoverageLimits;
  readonly used: BullCoverageLimits = {
    maxBindingReads: 0,
    maxBindings: 0,
    maxPages: 0,
    maxOffers: 0,
    maxSamples: 0,
  };
  incomplete = false;

  constructor(overrides: Partial<BullCoverageLimits>) {
    this.limits = { ...defaultCoverageLimits };
    for (const key of Object.keys(defaultCoverageLimits) as (keyof BullCoverageLimits)[]) {
      const value = overrides[key] === undefined ? defaultCoverageLimits[key] : overrides[key];
      if (!Number.isSafeInteger(value) || value < 0 || value > defaultCoverageLimits[key])
        throw new Error("Invalid Bull coverage budget: " + key);
      this.limits[key] = value;
    }
  }

  take(key: keyof BullCoverageLimits) {
    if (this.used[key] >= this.limits[key]) {
      this.incomplete = true;
      return false;
    }
    this.used[key]++;
    return true;
  }
}

type PageScan<T> = { offers: T[]; complete: boolean };
type AvailableInstalledOffer = InstalledOffer & { available_slots: number };

async function collectPages<T extends Offer | InstalledOffer>(
  pageFor: (
    after: string,
  ) => Promise<{ offers: T[]; next_cursor: string | null }>,
  belongs: (offer: T) => boolean,
  budget: CoverageBudget,
): Promise<PageScan<T & { available_slots: number }>> {
  const offers: (T & { available_slots: number })[] = [];
  const seen = new Map<string, string>();
  let after = "";
  let complete = true;
  for (;;) {
    if (!budget.take("maxPages")) return { offers, complete: false };
    const page = await pageFor(after);
    for (const offer of page.offers) {
      if (!budget.take("maxOffers")) return { offers, complete: false };
      const slots = offer.available_slots;
      if (!belongs(offer))
        throw new Error("Invalid Bull discovery response");
      // "unavailable" is a legitimate enum value, not a corrupt response:
      // skip a paused offer like a full provider (slots === 0 below)
      // instead of failing the whole census for it. Any other value is a
      // corrupt discovery response, like the belongs/slots/currency/chain
      // checks around it.
      if (offer.card.availability === "unavailable") continue;
      if (offer.card.availability !== "available")
        throw new Error("Invalid Bull discovery response");
      if (
        (slots !== null && (!Number.isSafeInteger(slots) || slots < 0)) ||
        offer.currency !== "USDC" ||
        offer.chain !== "base"
      )
        throw new Error("Invalid Bull discovery response");
      // A full provider is not a candidate; unknown capacity must not be
      // reported as proof that no available provider exists.
      if (slots === null) {
        complete = false;
        budget.incomplete = true;
      } else if (slots > 0) {
        // An installed discovery spans different rooms, so a service id is
        // scoped to its actual installation. Exact repeated snapshots are
        // harmless page overlap; conflicting snapshots are not one candidate.
        const identity = JSON.stringify(["room_id" in offer ? offer.room_id : offer.card.room_id, offer.card.service_id]);
        const observed = hash(offer);
        const prior = seen.get(identity);
        if (prior !== undefined) {
          if (prior !== observed) throw new Error("Invalid Bull discovery response");
          continue;
        }
        seen.set(identity, observed);
        // A host may reuse a mutable directory object between reads. Retain
        // this observation, not a reference to a later publication.
        offers.push({ ...structuredClone(offer), available_slots: slots });
      }
    }
    if (page.next_cursor === null) return { offers, complete };
    if (!page.next_cursor || page.next_cursor <= after)
      throw new Error("Bull directory cursor failed to advance");
    after = page.next_cursor;
  }
}

function matchedSample(raw: unknown, blueprint: Room, scope: Readonly<BullQualificationScope>) {
  const parsed = bullServiceQualification.safeParse(raw);
  if (!parsed.success) return null;
  const record = parsed.data;
  if (
    hash(record) !== scope.qualification_evidence_hash ||
    record.definition_hash !== scope.definition_hash ||
    record.service_card_hash !== scope.service_card_hash ||
    record.reviewer_id !== scope.reviewer_id ||
    record.stages.length !== blueprint.stages.length
  )
    return null;
  const byStage = new Map(record.stages.map((s) => [s.id, s]));
  return blueprint.stages.every((expected) => {
    const seen = byStage.get(expected.id);
    return (
      seen?.contributor === expected.contributor &&
      seen.evidence === expected.evidence
    );
  }) ? record : null;
}

export async function assessBullRoomCoverage(
  raw: unknown,
  reader?: BullCoverageReader | BullInstalledCoverageReader,
  limits: Partial<BullCoverageLimits> = {},
) {
  const parsed = bullCoverageCatalogue.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]?.message;
    throw new DomainError(
      "BULL_COVERAGE_CATALOGUE_INVALID",
      422,
      false,
      issue ? `BULL_COVERAGE_CATALOGUE_INVALID: ${issue}` : "BULL_COVERAGE_CATALOGUE_INVALID",
    );
  }
  const catalogue = parsed.data;
  const budget = new CoverageBudget(limits);
  const rooms = [];
  const publicDirectory = new Map<string, Promise<PageScan<Offer>>>();
  const nativeDirectory = new Map<string, Promise<PageScan<AvailableInstalledOffer>>>();
  function publicOffers(id: string, source: BullCoverageReader) {
    let found = publicDirectory.get(id);
    if (!found) {
      found = collectPages(
        (after) => source.page(id, after),
        (offer) => offer.card.room_id === id,
        budget,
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
        budget,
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
    let complete = true;
    if (reader && "discover" in reader) {
      const scan = await installedOffers(blueprint.id, reader);
      complete = scan.complete;
      for (const offer of scan.offers) {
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
      if (!budget.take("maxBindingReads")) {
        complete = false;
      } else {
        const bindings = await reader.bindings(blueprint.id, blueprint.definition_hash);
        hasVisibleBinding = bindings.length > 0;
        const seen = new Set<string>();
        for (const room_id of bindings) {
          // Dedupe before charging: a repeated binding is not extra
          // census work, so it must not consume the binding budget or
          // starve a later distinct room into census_incomplete.
          if (seen.has(room_id)) continue;
          if (!budget.take("maxBindings")) {
            complete = false;
            break;
          }
          seen.add(room_id);
          const scan = await publicOffers(room_id, reader);
          complete = complete && scan.complete;
          for (const offer of scan.offers) candidates.push({ room_id, offer });
        }
      }
    }
    const qualified: {
      reference: {
        room_id: string;
        service_id: string;
        service_revision: string;
        enrollment_revision?: string;
        qualification_evidence_hash: string;
      };
      stages: z.infer<typeof bullServiceQualification>["stages"];
    }[] = [];
    const seenCandidates = new Set<string>();
    for (const { room_id, offer, enrollment_revision } of candidates) {
      // A directory page may repeat one offer (overlapping pages, a
      // re-publication mid-census). The repeat is the same candidate, not
      // a second qualified offer: checking it again would burn the sample
      // budget and list the same reference twice, as with the repeated
      // bindings deduped above.
      const candidateKey = JSON.stringify([
        room_id,
        offer.card.service_id,
        offer.service_revision,
        enrollment_revision ?? null,
        hash(offer.card),
        offer.reviewer_id,
        offer.qualification_evidence_hash,
      ]);
      if (seenCandidates.has(candidateKey)) continue;
      seenCandidates.add(candidateKey);
      if (!budget.take("maxSamples")) {
        complete = false;
        break;
      }
      const scope: Readonly<BullQualificationScope> = Object.freeze({
        target_template_id: blueprint.id,
        room_id,
        definition_hash: blueprint.definition_hash,
        service_id: offer.card.service_id,
        service_revision: offer.service_revision,
        enrollment_revision: enrollment_revision ?? null,
        service_card_hash: hash(offer.card),
        reviewer_id: offer.reviewer_id,
        qualification_evidence_hash: offer.qualification_evidence_hash,
      });
      const sample = matchedSample(
        await reader!.acceptedQualification(scope.qualification_evidence_hash, scope),
        blueprint,
        scope,
      );
      if (sample)
        qualified.push({
          reference: {
            room_id: scope.room_id,
            service_id: scope.service_id,
            service_revision: scope.service_revision,
            ...(scope.enrollment_revision ? { enrollment_revision: scope.enrollment_revision } : {}),
            qualification_evidence_hash: scope.qualification_evidence_hash,
          },
          stages: sample.stages,
        });
    }
    const withheld = reader?.operatorWithheld
      ? await reader.operatorWithheld(blueprint.id, blueprint.definition_hash)
      : false;
    const status: Availability = !reader
      ? "directory_not_checked"
      : withheld
        ? "operator_withheld"
        : !complete
          ? "census_incomplete"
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
      qualified: withheld ? [] : qualified.map(({ reference }) => reference),
      stages: blueprint.stages.map((stage) => ({
        ...stage,
        status,
        qualification_samples: status === "qualified_offer"
          ? qualified.flatMap(({ reference, stages }) =>
              stages.filter((seen) => seen.id === stage.id).map((seen) => ({
                ...reference,
                receipt_hash: seen.receipt_hash,
              })),
            )
          : [],
      })),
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
        const scan =
          reader && "discover" in reader
            ? await installedOffers(edge.target, reader).then((result) => ({
                ...result,
                offers: result.offers.filter(
                  (o) =>
                    o.room_source === "published_native_room" &&
                    o.room_id === nativeId,
                ),
              }))
            : reader
              ? await publicOffers(nativeId, reader)
              : { offers: [], complete: true };
        recipientStatus = !reader
          ? "directory_not_checked"
          : !scan.complete
            ? "census_incomplete"
            : scan.offers.length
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
  return {
    catalogue_hash: hash(catalogue),
    rooms,
    directions,
    ...(reader ? {
      census: { complete: !budget.incomplete, limits: budget.limits, used: budget.used },
    } : {}),
  };
}

