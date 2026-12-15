import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { creationPlanDigest, freshCreationStepInputValid } from "./creationPlan";
import type { CreationPlan, CreationStep } from "./creationTypes";

export type CreationStepState =
  "pending" | "inflight" | "unknown" | "succeeded" | "failed";

/** Receipts contain identity only. They never retain API response content. */
export type CreationReceipt =
  | { kind: "agent"; agent_id: string; version: number }
  | { kind: "room"; room_id: string; revision: number }
  | {
      kind: "role";
      room_id: string;
      revision: number;
      role_id: string;
      agent_id: string;
      agent_version: number;
    };

export interface CreationStepProgress {
  step_id: string;
  idempotency_key: string;
  state: CreationStepState;
  receipt: CreationReceipt | null;
}

/** Inert receipt journal, not server authority or a persisted creation record. */
export interface CreationProgress {
  schema_version: "spawn.creation-progress.v1";
  scope: string;
  plan_digest: string;
  steps: CreationStepProgress[];
}

export class CreationProgressError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = "CreationProgressError";
  }
}

function requireValue(value: unknown, code: string): asserts value {
  if (!value) throw new CreationProgressError(code);
}

function object(value: unknown): Record<string, unknown> {
  requireValue(
    value !== null && typeof value === "object" && !Array.isArray(value),
    "CREATION_RECEIPT_INVALID",
  );
  return value as Record<string, unknown>;
}

function exactKeys(value: object, keys: string[]): boolean {
  const actual = Object.keys(value).sort();
  return JSON.stringify(actual) === JSON.stringify([...keys].sort());
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(value);
}

function revision(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0;
}

/** A replay always addresses the same scoped, immutable step intent. */
function stepKey(plan: CreationPlan, stepId: string): string {
  return (
    "creation_" +
    bytesToHex(
      sha256(
        new TextEncoder().encode(
          JSON.stringify([
            "spawn.creation-step.v1",
            plan.scope,
            plan.digest,
            stepId,
          ]),
        ),
      ),
    )
  );
}

function validatePlan(plan: CreationPlan): void {
  requireValue(
    plan.schema_version === "spawn.creation-plan.v1" &&
      typeof plan.scope === "string" &&
      plan.scope.length > 0 &&
      plan.digest === creationPlanDigest(plan) &&
      plan.activation === "requires_separate_authorization" &&
      Array.isArray(plan.steps) &&
      plan.steps.length > 0,
    "CREATION_PLAN_MISMATCH",
  );
  const seen = new Set<string>();
  const agentKeys = new Set<string>();
  const roomKeys = new Set<string>();
  const roleAssignments = new Map<string, Set<string>>();
  const roleCounts = new Map<string, Map<string, number>>();
  for (const step of plan.steps) {
    requireValue(
      typeof step.step_id === "string" &&
        step.step_id.length > 0 &&
        !seen.has(step.step_id) &&
        ["agent", "room", "role"].includes(step.kind) &&
        Array.isArray(step.depends_on) &&
        new Set(step.depends_on).size === step.depends_on.length &&
        step.depends_on.every((dependency) => seen.has(dependency)),
      "CREATION_PLAN_INVALID",
    );
    // A role step names its room and agent by key, not by step_id, so the
    // depends_on check above cannot see those references: a retained plan
    // whose role step comes first (or names a room/agent no step creates)
    // passed this gate, was offered by nextCreationStep as ready, and only
    // failed in recordCreationStepSuccess after the host had dispatched it,
    // leaving the journal retrying a step that can never succeed. The
    // builder emits agent and room steps before the roles that use them
    // and never repeats an agent or room key (validateProgress already
    // refuses a second success under one key), so require the same here.
    if (step.kind === "role") {
      requireValue(
        roomKeys.has(step.room_key) && agentKeys.has(step.agent_key),
        "CREATION_PLAN_INVALID",
      );
      // The builder assigns each agent once per room and caps each role
      // name per room (researcher at two, every other role at one), so a
      // retained plan repeating either was never builder-emitted.
      const assigned =
        roleAssignments.get(step.room_key) ?? new Set<string>();
      requireValue(!assigned.has(step.agent_key), "CREATION_PLAN_INVALID");
      assigned.add(step.agent_key);
      roleAssignments.set(step.room_key, assigned);
      const counts =
        roleCounts.get(step.room_key) ?? new Map<string, number>();
      const count = (counts.get(step.role) ?? 0) + 1;
      requireValue(
        count <= (step.role === "researcher" ? 2 : 1),
        "CREATION_PLAN_INVALID",
      );
      counts.set(step.role, count);
      roleCounts.set(step.room_key, counts);
    } else {
      const keys = step.kind === "agent" ? agentKeys : roomKeys;
      requireValue(
        typeof step.key === "string" &&
          step.key.length > 0 &&
          !keys.has(step.key),
        "CREATION_PLAN_INVALID",
      );
      keys.add(step.key);
    }
    seen.add(step.step_id);
  }
}

function receiptValid(
  receipt: CreationReceipt,
  kind: CreationStep["kind"],
): boolean {
  if (!receipt || receipt.kind !== kind) return false;
  if (receipt.kind === "agent") {
    return (
      exactKeys(receipt, ["kind", "agent_id", "version"]) &&
      identifier(receipt.agent_id) &&
      revision(receipt.version)
    );
  }
  if (receipt.kind === "room") {
    return (
      exactKeys(receipt, ["kind", "room_id", "revision"]) &&
      identifier(receipt.room_id) &&
      revision(receipt.revision)
    );
  }
  return (
    exactKeys(receipt, [
      "kind",
      "room_id",
      "revision",
      "role_id",
      "agent_id",
      "agent_version",
    ]) &&
    identifier(receipt.room_id) &&
    revision(receipt.revision) &&
    identifier(receipt.role_id) &&
    identifier(receipt.agent_id) &&
    revision(receipt.agent_version)
  );
}

function validateProgress(
  plan: CreationPlan,
  progress: CreationProgress,
): void {
  validatePlan(plan);
  requireValue(
    exactKeys(progress, ["schema_version", "scope", "plan_digest", "steps"]) &&
      progress.schema_version === "spawn.creation-progress.v1" &&
      progress.scope === plan.scope &&
      progress.plan_digest === plan.digest &&
      Array.isArray(progress.steps) &&
      progress.steps.length === plan.steps.length,
    "CREATION_PLAN_MISMATCH",
  );
  let unfinished = false;
  const createdIds = new Set<string>();
  const roleIds = new Set<string>();
  const agents = new Map<string, Extract<CreationReceipt, { kind: "agent" }>>();
  const rooms = new Map<string, Extract<CreationReceipt, { kind: "room" }>>();
  const roomRevisions = new Map<string, number>();
  progress.steps.forEach((entry, index) => {
    const step = plan.steps[index];
    requireValue(
      exactKeys(entry, ["step_id", "idempotency_key", "state", "receipt"]) &&
        entry.step_id === step.step_id &&
        entry.idempotency_key === stepKey(plan, step.step_id) &&
        ["pending", "inflight", "unknown", "succeeded", "failed"].includes(
          entry.state,
        ) &&
        (entry.state === "succeeded"
          ? receiptValid(entry.receipt!, step.kind)
          : entry.receipt === null) &&
        (!unfinished || entry.state === "pending"),
      "CREATION_PROGRESS_INVALID",
    );
    if (entry.state !== "succeeded") {
      unfinished = true;
      return;
    }
    const receipt = entry.receipt!;
    if (receipt.kind === "agent") {
      requireValue(
        !createdIds.has(receipt.agent_id) && !agents.has(step.key),
        "CREATION_PROGRESS_INVALID",
      );
      createdIds.add(receipt.agent_id);
      agents.set(step.key, receipt);
    } else if (receipt.kind === "room") {
      requireValue(
        !createdIds.has(receipt.room_id) && !rooms.has(step.key),
        "CREATION_PROGRESS_INVALID",
      );
      createdIds.add(receipt.room_id);
      rooms.set(step.key, receipt);
      roomRevisions.set(receipt.room_id, receipt.revision);
    } else {
      requireValue(step.kind === "role", "CREATION_PROGRESS_INVALID");
      const room = rooms.get(step.room_key),
        agent = agents.get(step.agent_key);
      requireValue(
        room &&
          agent &&
          receipt.room_id === room.room_id &&
          receipt.agent_id === agent.agent_id &&
          receipt.agent_version === agent.version &&
          receipt.revision === roomRevisions.get(room.room_id)! + 1 &&
          !roleIds.has(receipt.role_id),
        "CREATION_PROGRESS_INVALID",
      );
      roleIds.add(receipt.role_id);
      roomRevisions.set(room.room_id, receipt.revision);
    }
  });
}

function copy(progress: CreationProgress): CreationProgress {
  return {
    ...progress,
    steps: progress.steps.map((entry) => ({
      ...entry,
      receipt: entry.receipt ? { ...entry.receipt } : null,
    })),
  };
}

export function createCreationProgress(plan: CreationPlan): CreationProgress {
  validatePlan(plan);
  return {
    schema_version: "spawn.creation-progress.v1",
    scope: plan.scope,
    plan_digest: plan.digest,
    steps: plan.steps.map((step) => ({
      step_id: step.step_id,
      idempotency_key: stepKey(plan, step.step_id),
      state: "pending",
      receipt: null,
    })),
  };
}

/** Returns a retryable step, or null while a request is in flight or all are done. */
export function nextCreationStep(
  plan: CreationPlan,
  progress: CreationProgress,
): CreationStep | null {
  validateProgress(plan, progress);
  const index = progress.steps.findIndex(
    (entry) => entry.state !== "succeeded",
  );
  if (index < 0 || progress.steps[index].state === "inflight") return null;
  const step = plan.steps[index];
  requireValue(
    step.depends_on.every((dependency) =>
      progress.steps.some(
        (entry) => entry.step_id === dependency && entry.state === "succeeded",
      ),
    ),
    "CREATION_DEPENDENCY_PENDING",
  );
  // A fresh pending step must satisfy today's write rules. Recovery of an
  // already-attempted command keeps the original intent/key so a response
  // lost under the previous policy remains recoverable by the host.
  if (progress.steps[index].state === "pending") {
    requireValue(freshCreationStepInputValid(step), "CREATION_ROOM_CONFIG_INVALID");
  }
  return structuredClone(step);
}

/** Beginning an unknown/failed step reuses its existing key; no reset is exposed. */
export function beginCreationStep(
  plan: CreationPlan,
  progress: CreationProgress,
  stepId: string,
): CreationProgress {
  const step = nextCreationStep(plan, progress);
  requireValue(step?.step_id === stepId, "CREATION_STEP_NOT_READY");
  const next = copy(progress);
  next.steps.find((entry) => entry.step_id === stepId)!.state = "inflight";
  return next;
}

function endUnsuccessful(
  plan: CreationPlan,
  progress: CreationProgress,
  stepId: string,
  state: "unknown" | "failed",
): CreationProgress {
  validateProgress(plan, progress);
  const entry = progress.steps.find((entry) => entry.step_id === stepId);
  requireValue(entry?.state === "inflight", "CREATION_STEP_TRANSITION_INVALID");
  const next = copy(progress);
  next.steps.find((entry) => entry.step_id === stepId)!.state = state;
  return next;
}

/** Use when a transport outcome does not establish whether creation committed. */
export function markCreationStepUnknown(
  plan: CreationPlan,
  progress: CreationProgress,
  stepId: string,
): CreationProgress {
  return endUnsuccessful(plan, progress, stepId, "unknown");
}

/** A known failed command remains retryable with the same immutable intent/key. */
export function markCreationStepFailed(
  plan: CreationPlan,
  progress: CreationProgress,
  stepId: string,
): CreationProgress {
  return endUnsuccessful(plan, progress, stepId, "failed");
}

function responseReceipt(
  plan: CreationPlan,
  progress: CreationProgress,
  index: number,
  raw: unknown,
): CreationReceipt {
  const step = plan.steps[index],
    response = object(raw);
  if (step.kind === "agent") {
    requireValue(
      identifier(response.agent_id) &&
        revision(response.version) &&
        !("room_id" in response),
      "CREATION_RECEIPT_INVALID",
    );
    return {
      kind: "agent",
      agent_id: response.agent_id,
      version: response.version,
    };
  }
  requireValue(
    identifier(response.room_id) &&
      revision(response.revision) &&
      !("agent_id" in response),
    "CREATION_RECEIPT_INVALID",
  );
  if (step.kind === "room") {
    return {
      kind: "room",
      room_id: response.room_id,
      revision: response.revision,
    };
  }
  const roomIndex = plan.steps.findIndex(
    (candidate) => candidate.kind === "room" && candidate.key === step.room_key,
  );
  const agentIndex = plan.steps.findIndex(
    (candidate) =>
      candidate.kind === "agent" && candidate.key === step.agent_key,
  );
  const room = progress.steps[roomIndex]?.receipt,
    agent = progress.steps[agentIndex]?.receipt;
  requireValue(
    room?.kind === "room" &&
      agent?.kind === "agent" &&
      roomIndex < index &&
      agentIndex < index,
    "CREATION_DEPENDENCY_PENDING",
  );
  const priorRevision = progress.steps
    .slice(0, index)
    .reduce((latest, entry) => {
      const receipt = entry.receipt;
      return receipt &&
        receipt.kind !== "agent" &&
        receipt.room_id === room.room_id
        ? Math.max(latest, receipt.revision)
        : latest;
    }, room.revision);
  requireValue(
    response.room_id === room.room_id &&
      response.revision === priorRevision + 1 &&
      Array.isArray(response.roles),
    "CREATION_RECEIPT_INVALID",
  );
  const matches = response.roles.filter((candidate: unknown) => {
    if (!candidate || typeof candidate !== "object") return false;
    const role = candidate as Record<string, unknown>;
    return (
      role.agent_id === agent.agent_id &&
      role.agent_version === agent.version &&
      role.role === step.role
    );
  });
  requireValue(
    matches.length === 1 && identifier(matches[0].role_id),
    "CREATION_RECEIPT_INVALID",
  );
  return {
    kind: "role",
    room_id: room.room_id,
    revision: response.revision,
    role_id: matches[0].role_id,
    agent_id: agent.agent_id,
    agent_version: agent.version,
  };
}

/** Accept actual API DTOs but keep only receipt fields. Duplicate success is immutable. */
export function recordCreationStepSuccess(
  plan: CreationPlan,
  progress: CreationProgress,
  stepId: string,
  rawResponse: unknown,
): CreationProgress {
  validateProgress(plan, progress);
  const index = progress.steps.findIndex((entry) => entry.step_id === stepId),
    entry = progress.steps[index];
  requireValue(
    entry && ["inflight", "unknown", "succeeded"].includes(entry.state),
    "CREATION_STEP_TRANSITION_INVALID",
  );
  const receipt = responseReceipt(plan, progress, index, rawResponse);
  if (entry.state === "succeeded") {
    requireValue(
      Object.entries(receipt).every(
        ([key, value]) =>
          (entry.receipt as unknown as Record<string, unknown>)[key] === value,
      ),
      "CREATION_RECEIPT_CONFLICT",
    );
    return copy(progress);
  }
  const next = copy(progress);
  next.steps[index] = { ...entry, state: "succeeded", receipt };
  validateProgress(plan, next);
  return next;
}

/** Completion never implies activation, funding, publication or rollback. */
export function creationCompleted(
  plan: CreationPlan,
  progress: CreationProgress,
): boolean {
  validateProgress(plan, progress);
  return progress.steps.every((entry) => entry.state === "succeeded");
}
