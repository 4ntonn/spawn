import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { RoomCapabilityName } from "../../api/roomTypes";
import {
  buildCreationPlan,
  creationPlanDigest,
  inspectCreationDraft,
  parseCreationDraft,
} from "../creation/creationPlan";
import {
  creationCompleted,
  createCreationProgress,
  nextCreationStep,
  type CreationProgress,
} from "../creation/creationProgress";
import type { CreationStepRequest } from "../creation/creationHost";
import type {
  CreationCatalogue,
  CreationDraft,
  CreationPlan,
} from "../creation/creationTypes";
import {
  IDLE_AGENT_INSTRUCTIONS,
  platformRoomSeedsV1,
  type PlatformRoomTemplate,
} from "./platformRoomSeeds.v1";

export interface PlatformSeedPacket {
  schema_version: "spawn.platform-room-seed-plan.v1";
  catalogue_id: "spawn-demo-platform-rooms";
  catalogue_version: 1;
  manifest_digest: string;
  templates: PlatformRoomTemplate[];
  draft: CreationDraft;
  plan: CreationPlan;
  bindings: {
    seed_id: string;
    template_version: number;
    room_key: string;
    contact_agent_key: string;
    contact_role: PlatformRoomTemplate["contact_role"];
  }[];
}
export interface RegisteredPlatformSeed {
  catalogue_id: PlatformSeedPacket["catalogue_id"];
  catalogue_version: PlatformSeedPacket["catalogue_version"];
  manifest_digest: string;
  plan: CreationPlan;
  progress: CreationProgress;
}
/** Unmounted trusted Core read port. Authenticate the current owner/project and
 * return the atomically registered original operation. No writes or replacement
 * keys on a miss. Registration must bind the manifest and whole plan, and must
 * reject same-version configuration substitution. This interface is not a grant. */
export interface PlatformSeedRegistry {
  getRegisteredSeed(
    input: {
      catalogue_id: PlatformSeedPacket["catalogue_id"];
      catalogue_version: PlatformSeedPacket["catalogue_version"];
      scope: string;
    },
    signal: AbortSignal,
  ): Promise<RegisteredPlatformSeed | null>;
}
export class PlatformSeedError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = "PlatformSeedError";
  }
}
function requireValue(value: unknown, code: string): asserts value {
  if (!value) throw new PlatformSeedError(code);
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value !== null && typeof value === "object") {
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map(
          (key) =>
            JSON.stringify(key) +
            ":" +
            canonical((value as Record<string, unknown>)[key]),
        )
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}
/** Templates are a set of seed identities, not an ordered list: the same
 * edited catalogue supplied in a different order is the same manifest and
 * must produce the same digest, draft and plan. Normalise to catalogue
 * order (unknown identities keep their relative order at the end, where
 * packet preparation refuses them) instead of letting caller ordering mint
 * a second manifest identity for identical content. */
function inCatalogueOrder(
  templates: PlatformRoomTemplate[],
): PlatformRoomTemplate[] {
  const order = new Map(
    platformRoomSeedsV1.templates.map((template, index) => [
      template.seed_id,
      index,
    ]),
  );
  return [...templates].sort(
    (a, b) =>
      (order.get(a.seed_id) ?? Number.MAX_SAFE_INTEGER) -
      (order.get(b.seed_id) ?? Number.MAX_SAFE_INTEGER),
  );
}
export function platformSeedManifestDigest(
  templates = platformRoomSeedsV1.templates,
): string {
  return bytesToHex(
    sha256(
      new TextEncoder().encode(
        canonical({
          ...platformRoomSeedsV1,
          templates: inCatalogueOrder(templates),
        }),
      ),
    ),
  );
}
export function platformSeedAgentKey(
  seedId: string,
  role: PlatformRoomTemplate["contact_role"],
): string {
  return `${seedId}_${role}`;
}

/** Pure inert preparation. Route IDs must be supplied explicitly; this function
 * does not choose a provider, prove model authority or contact any backend. Edit
 * a copy of defaults before preparing; existing registered versions cannot be
 * reconfigured through preparation. Names/descriptions remain source-exact. */
export function buildPlatformRoomSeedPacket(input: {
  scope: string;
  model_route_ids: Record<string, string>;
  templates?: PlatformRoomTemplate[];
}): PlatformSeedPacket {
  const templates = inCatalogueOrder(
    structuredClone(input.templates ?? platformRoomSeedsV1.templates),
  );
  requireValue(
    templates.length === platformRoomSeedsV1.templates.length,
    "SEED_IDENTITIES_REQUIRED",
  );
  const defaults = new Map(
    platformRoomSeedsV1.templates.map((template) => [
      template.seed_id,
      template,
    ]),
  );
  requireValue(
    new Set(templates.map((template) => template.seed_id)).size ===
      templates.length,
    "SEED_IDENTITIES_REQUIRED",
  );
  const draft: CreationDraft = {
    schema_version: "spawn.creation-draft.v1",
    draft_id: "spawn_platform_rooms_v1",
    revision: 1,
    agents: [],
    rooms: [],
    lineage: [],
  };
  const bindings: PlatformSeedPacket["bindings"] = [];
  const selectedRoutes = new Set<string>();
  for (const template of templates) {
    const original = defaults.get(template.seed_id);
    requireValue(
      original &&
        original.name === template.name &&
        original.description === template.description &&
        Number.isSafeInteger(template.template_version) &&
        template.template_version > 0 &&
        template.mapping_status === "editable_proposed_default",
      "SEED_IDENTITY_CHANGED",
    );
    requireValue(
      template.roles.some((role) => role.role === template.contact_role),
      "SEED_CONTACT_ROLE_MISSING",
    );
    for (const role of template.roles) {
      const key = platformSeedAgentKey(template.seed_id, role.role);
      const route = input.model_route_ids[key];
      requireValue(
        typeof route === "string" && route.trim().length > 0,
        "SEED_MODEL_SELECTION_REQUIRED",
      );
      selectedRoutes.add(key);
      draft.agents.push({
        key,
        input: {
          name:
            role.role === template.contact_role
              ? template.name
              : `${template.name} / ${role.role}`,
          model_route_id: route,
          visibility: "private",
          backstory: template.description,
          system_instructions: `${IDLE_AGENT_INSTRUCTIONS}\n\nRoom purpose: ${template.purpose}\n\n${role.instructions}`,
        },
      });
    }
    draft.rooms.push({
      key: template.seed_id,
      input: {
        kind: template.kind,
        name: template.name,
        description: template.description,
        visibility: "private",
        brief: template.input_brief,
        config: template.config,
      },
      roles: template.roles.map((role) => ({
        role: role.role,
        agent_key: platformSeedAgentKey(template.seed_id, role.role),
      })),
    });
    bindings.push({
      seed_id: template.seed_id,
      template_version: template.template_version,
      room_key: template.seed_id,
      contact_agent_key: platformSeedAgentKey(
        template.seed_id,
        template.contact_role,
      ),
      contact_role: template.contact_role,
    });
  }
  requireValue(
    Object.keys(input.model_route_ids).every((key) => selectedRoutes.has(key)),
    "SEED_MODEL_SELECTION_INVALID",
  );
  const parsed = parseCreationDraft(draft);
  return {
    schema_version: "spawn.platform-room-seed-plan.v1",
    catalogue_id: platformRoomSeedsV1.catalogue_id,
    catalogue_version: platformRoomSeedsV1.catalogue_version,
    manifest_digest: platformSeedManifestDigest(templates),
    templates,
    draft: parsed,
    plan: buildCreationPlan(parsed, input.scope),
    bindings,
  };
}

/** Catalogue presentation only: a live adapter does not authorize work. Missing
 * or injected-test capabilities remain unavailable; commissioning is always
 * unconfigured until separate current Core/S2/S4 authority supplies real terms. */
export function platformRoomSeedAvailability(
  packet: PlatformSeedPacket,
  catalogue: CreationCatalogue,
) {
  validatePacket(packet);
  const issues = inspectCreationDraft(packet.draft, catalogue);
  return packet.bindings.map((binding) => {
    const agentKeys = new Set(
      packet.draft.rooms
        .find((room) => room.key === binding.room_key)!
        .roles.map((role) => role.agent_key),
    );
    const agentIssues = issues.filter((issue) =>
      [...agentKeys].some((key) => issue.path.startsWith(`agents.${key}.`)),
    );
    const roomIssues = issues.filter((issue) =>
      issue.path.startsWith(`rooms.${binding.room_key}.`),
    );
    const template = packet.templates.find(
      (template) => template.seed_id === binding.seed_id,
    )!;
    const required = new Set(template.required_work_capabilities);
    for (const name of required) {
      const capability = catalogue.room_capabilities.find(
        (capability) => capability.name === name,
      );
      if (
        (!capability?.available || capability.execution_mode !== "live") &&
        !roomIssues.some(
          (issue) => issue.path === `rooms.${binding.room_key}.${name}`,
        )
      ) {
        roomIssues.push({
          path: `rooms.${binding.room_key}.${name}`,
          code: "CAPABILITY_UNAVAILABLE",
          message: `${name} is not qualified for live execution in this catalogue.`,
          blocks: "activation",
        });
      }
    }
    return {
      seed_id: binding.seed_id,
      lifecycle: "idle" as const,
      work_capability_status:
        roomIssues.length === 0
          ? ("qualified_in_catalogue" as const)
          : ("unavailable" as const),
      unavailable_capabilities: roomIssues
        .filter((issue) => issue.code === "CAPABILITY_UNAVAILABLE")
        .map(
          (issue) =>
            issue.path.slice(
              `rooms.${binding.room_key}.`.length,
            ) as RoomCapabilityName,
        ),
      issues: roomIssues,
      agent_creation_issues: agentIssues,
      commissioning_status: "unconfigured" as const,
    };
  });
}

/** READ ONLY. No progress reset, automatic retry, dispatch, Save or provider work.
 * A request returned here still requires current authenticated host validation,
 * a durable before-dispatch intent and an explicit provisioning action. */
export async function nextRegisteredPlatformSeedStep(
  packet: PlatformSeedPacket,
  registry: PlatformSeedRegistry,
  signal: AbortSignal,
): Promise<
  | {
      status:
        | "registration_required"
        | "reconciliation_required"
        | "failed_step_blocked"
        | "complete";
    }
  | { status: "prepared"; request: CreationStepRequest }
> {
  requireValue(!signal.aborted, "SEED_PREPARATION_ABORTED");
  const callerPacket = packet;
  packet = structuredClone(packet);
  validatePacket(packet);
  const captured = canonical(packet);
  const registered = await registry.getRegisteredSeed(
    {
      catalogue_id: packet.catalogue_id,
      catalogue_version: packet.catalogue_version,
      scope: packet.plan.scope,
    },
    signal,
  );
  requireValue(!signal.aborted, "SEED_PREPARATION_ABORTED");
  requireValue(
    canonical(callerPacket) === captured,
    "SEED_PREPARATION_CHANGED",
  );
  if (!registered) return { status: "registration_required" };
  requireValue(
    registered.catalogue_id === packet.catalogue_id &&
      registered.catalogue_version === packet.catalogue_version &&
      registered.manifest_digest === packet.manifest_digest &&
      registered.plan.scope === packet.plan.scope &&
      registered.plan.digest === packet.plan.digest &&
      registered.plan.digest === creationPlanDigest(registered.plan),
    "SEED_REGISTRATION_MISMATCH",
  );
  // Existing progress validation checks prefix ordering, dependencies and keys.
  if (creationCompleted(registered.plan, registered.progress))
    return { status: "complete" };
  const entry = registered.progress.steps.find(
    (step) => step.state !== "succeeded",
  )!;
  if (entry.state === "inflight" || entry.state === "unknown")
    return { status: "reconciliation_required" };
  if (entry.state === "failed") return { status: "failed_step_blocked" };
  const step = nextCreationStep(registered.plan, registered.progress);
  requireValue(step && entry.state === "pending", "SEED_PROGRESS_INVALID");
  return {
    status: "prepared",
    request: {
      plan: structuredClone(registered.plan),
      step,
      progress: structuredClone(registered.progress),
      idempotencyKey: entry.idempotency_key,
    },
  };
}

/** For Core's NEW registration only, never for an existing or uncertain seed. */
export function initialPlatformSeedProgress(
  packet: PlatformSeedPacket,
): CreationProgress {
  validatePacket(packet);
  return createCreationProgress(packet.plan);
}

/** Identity-only completed bindings for Core/S2. Authenticate original scope
 * and receipts before using. These are private IDs, not public agent identities,
 * RoomServiceCards, offers, permissions or authority to accept a commission. */
export function completedPlatformSeedBindings(
  packet: PlatformSeedPacket,
  registered: RegisteredPlatformSeed,
) {
  validatePacket(packet);
  requireValue(
    registered.catalogue_id === packet.catalogue_id &&
      registered.catalogue_version === packet.catalogue_version &&
      registered.manifest_digest === packet.manifest_digest &&
      registered.plan.scope === packet.plan.scope &&
      registered.plan.digest === packet.plan.digest &&
      registered.plan.digest === creationPlanDigest(registered.plan) &&
      creationCompleted(packet.plan, registered.progress),
    "SEED_NOT_COMPLETE",
  );
  return packet.bindings.map((binding) => {
    const room = registered.progress.steps.find(
      (step) => step.step_id === `room:${binding.room_key}`,
    )?.receipt;
    const contact = registered.progress.steps.find(
      (step) => step.step_id === `agent:${binding.contact_agent_key}`,
    )?.receipt;
    const roleStep = registered.plan.steps.find(
      (step) =>
        step.kind === "role" &&
        step.room_key === binding.room_key &&
        step.agent_key === binding.contact_agent_key &&
        step.role === binding.contact_role,
    );
    const role = registered.progress.steps.find(
      (step) => step.step_id === roleStep?.step_id,
    )?.receipt;
    requireValue(
      room?.kind === "room" &&
        contact?.kind === "agent" &&
        role?.kind === "role" &&
        role.room_id === room.room_id &&
        role.agent_id === contact.agent_id &&
        role.agent_version === contact.version,
      "SEED_CONTACT_RECEIPT_MISSING",
    );
    const finalRoomRevision = Math.max(
      room.revision,
      ...registered.progress.steps
        .map((step) => step.receipt)
        .filter(
          (receipt) =>
            receipt?.kind === "role" && receipt.room_id === room.room_id,
        )
        .map((receipt) => (receipt!.kind === "role" ? receipt!.revision : 0)),
    );
    return {
      seed_id: binding.seed_id,
      template_version: binding.template_version,
      scope: packet.plan.scope,
      room_id: room.room_id,
      room_revision: finalRoomRevision,
      role_id: role.role_id,
      role: binding.contact_role,
      private_agent_id: contact.agent_id,
      agent_version: contact.version,
      public_contact_identity: null,
      commissioning_status: "unconfigured" as const,
    };
  });
}

function validatePacket(packet: PlatformSeedPacket): void {
  const expected = buildPlatformRoomSeedPacket({
    scope: packet.plan.scope,
    templates: packet.templates,
    model_route_ids: Object.fromEntries(
      packet.draft.agents.map((agent) => [
        agent.key,
        agent.input.model_route_id,
      ]),
    ),
  });
  requireValue(
    packet.schema_version === expected.schema_version &&
      packet.catalogue_id === expected.catalogue_id &&
      packet.catalogue_version === expected.catalogue_version &&
      packet.manifest_digest === expected.manifest_digest &&
      packet.plan.digest === creationPlanDigest(packet.plan) &&
      packet.plan.digest === expected.plan.digest &&
      canonical(packet.draft) === canonical(expected.draft) &&
      canonical(packet.bindings) === canonical(expected.bindings),
    "SEED_PLAN_INVALID",
  );
}
