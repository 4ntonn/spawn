import { z } from "zod";

const identity = z.string().min(1);
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const resident = z
  .object({
    id: identity,
    name: identity,
    instruction: identity,
    kind: z.enum(["agent", "human"]),
    agentId: identity.nullable(),
    agentVersion: z.number().int().positive().nullable(),
  })
  .strict()
  .refine((role) =>
    role.kind === "agent"
      ? !!role.agentId && role.agentVersion !== null
      : role.agentId === null && role.agentVersion === null,
  );
const checkpoint = z
  .object({
    artifactId: identity,
    artifactRevision: z.number().int().positive(),
    contentHash: digest,
    title: identity,
    acceptedAt: identity,
  })
  .strict();
const step = z
  .object({
    id: identity,
    roleId: identity,
    action: identity,
    manualEvidence: z.enum(["record", "image", "video"]).optional(),
    inputStepIds: z.array(identity),
    taskIds: z.array(identity),
    attemptInputs: z.array(z.object({
      taskId: identity,
      inputs: z.array(z.object({ artifactId: identity, artifactRevision: z.number().int().positive(), contentHash: digest }).strict()),
    }).strict()).optional(),
    accepted: checkpoint.nullable(),
  })
  .strict();
export const discoveryWorkspace = z
  .object({
    templateId: identity,
    definitionVersion: z.literal(1),
    definitionHash: digest,
    method: identity,
    requestedCapabilities: z.array(identity),
    capability: identity,
    requiredTools: z.string(),
    output: identity,
    acceptance: identity,
    exchanges: z.array(
      z.object({ target: identity, description: identity }).strict(),
    ),
    agentRoles: z.array(resident),
    steps: z.array(step).min(1),
  })
  .strict()
  .refine(
    (plan) => {
      const roles = new Set(plan.agentRoles.map((role) => role.id));
      const prior = new Set<string>();
      let unfinished = false;
      for (const step of plan.steps) {
        if (
          prior.has(step.id) ||
          !roles.has(step.roleId) ||
          new Set(step.inputStepIds).size !== step.inputStepIds.length ||
          new Set(step.taskIds).size !== step.taskIds.length ||
          step.inputStepIds.some((id) => !prior.has(id)) ||
          (step.attemptInputs && (step.attemptInputs.some((attempt) => !step.taskIds.includes(attempt.taskId) || new Set(attempt.inputs.map((input) => input.artifactId)).size !== attempt.inputs.length) || new Set(step.attemptInputs.map((attempt) => attempt.taskId)).size !== step.attemptInputs.length)) ||
          (unfinished && (step.accepted || step.taskIds.length > 0))
        )
          return false;
        prior.add(step.id);
        if (!step.accepted) unfinished = true;
      }
      const residentAgents = plan.agentRoles
        .map((role) => role.agentId)
        .filter((agentId) => agentId !== null);
      return (
        roles.size === plan.agentRoles.length &&
        new Set(residentAgents).size === residentAgents.length
      );
    },
    { message: "Invalid discovery workflow or dependencies" },
  );
export type DiscoveryWorkspace = z.infer<typeof discoveryWorkspace>;
export type DiscoveryStep = DiscoveryWorkspace["steps"][number];
export type DiscoveryRoomCreate = {
  discovery: { id: string; version: 1; definition_hash: string };
  name: string;
  description: string;
  brief: string;
};

/** Historical receipts are immutable; current validity follows exact evidence and dependencies. */
export function discoveryEvidenceValidity(
  plan: DiscoveryWorkspace,
  artifacts: readonly { artifact_id: string; status: string; revision: number; content_hash: string }[],
): Map<string, "pending" | "valid" | "invalid"> {
  const validity = new Map<string, "pending" | "valid" | "invalid">();
  for (const step of plan.steps) {
    const receipt = step.accepted;
    if (!receipt) {
      validity.set(step.id, "pending");
      continue;
    }
    const evidence = artifacts.find((artifact) => artifact.artifact_id === receipt.artifactId);
    validity.set(step.id, evidence && evidence.status === "accepted" &&
      evidence.revision >= receipt.artifactRevision && evidence.content_hash === receipt.contentHash &&
      step.inputStepIds.every((id) => validity.get(id) === "valid") ? "valid" : "invalid");
  }
  return validity;
}
