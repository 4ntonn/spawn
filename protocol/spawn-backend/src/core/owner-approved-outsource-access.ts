import { assert, hash } from "../common";
import {
  requestSchema,
  approvalSchema,
  outsourceOwnerCommand,
  type OutsourceOwnerCommand,
} from "./owner-approved-outsource-contracts";
import type {
  OutsourceActor,
  OutsourceGrant,
} from "./owner-approved-outsource-journal";

export const outsourceOwnerPath =
  /^\/api\/v1\/rooms\/(room_[A-Za-z0-9_-]{1,155})\/outsource(?:\/(outsource_[a-f0-9]{64})(?:\/(approve|cancel))?)?(?![\s\S])/;
const proposalInput = requestSchema.omit({ idempotency_key: true });
const approvalInput = approvalSchema.omit({
  action: true,
  proposal_id: true,
  idempotency_key: true,
});
const cancellationInput = approvalInput.pick({
  expected_revision: true,
  request_hash: true,
});

/** Public transport cannot override an action, room, proposal or request key. */
export function outsourceOwnerInput(
  match: RegExpExecArray,
  method: string,
  idempotency_key: string,
  raw: unknown,
): OutsourceOwnerCommand {
  const [, room_id, proposal_id, action] = match;
  const reading = !!proposal_id && !action;
  assert(
    reading ? method === "GET" && raw === null : method === "POST",
    "INVALID_OUTSOURCE_COMMAND",
    422,
  );
  if (reading) return { action: "status", room_id, proposal_id };
  const payload = (
    !proposal_id
      ? proposalInput
      : action === "approve"
        ? approvalInput
        : cancellationInput
  ).safeParse(raw);
  assert(payload.success, "INVALID_OUTSOURCE_COMMAND", 422);
  const parsed = outsourceOwnerCommand.safeParse(
    !proposal_id
      ? {
          action: "propose",
          room_id,
          request: { ...payload.data, idempotency_key },
        }
      : { action, room_id, proposal_id, ...payload.data, idempotency_key },
  );
  assert(parsed.success, "INVALID_OUTSOURCE_COMMAND", 422);
  return parsed.data;
}

type Access = {
  owner_id: string;
  project_id: string;
  installation_id: string;
  bot_id: string;
  grant_epoch: number;
  room_policy_revision?: number;
  room_ids: readonly string[];
  room_access?: "selected" | "all_owned";
  scopes: readonly string[];
  expires_at_ms: number;
};
type Agent = Access & { grant_id: string; engineering_assignment_only?: true };
type Installation = Access & {
  state: string;
  client_id: string;
  acceptance_policy: string;
};
const valid = (a: Access, id: string, now: number) =>
  a.expires_at_ms > now &&
  a.scopes.includes("commissions:request") &&
  a.scopes.includes("rooms:read_selected") &&
  (a.room_access === "all_owned" || a.room_ids.includes(id));

function grantFor(i: Installation): OutsourceGrant {
  return {
    installation_id: i.installation_id,
    bot_id: i.bot_id,
    grant_epoch: i.grant_epoch,
    grant_hash: hash([
      "spawn.outsource-installation.v1",
      i.owner_id,
      i.project_id,
      i.client_id,
      i.installation_id,
      i.bot_id,
      i.grant_epoch,
      i.room_policy_revision ?? null,
      i.room_access ?? "selected",
      i.expires_at_ms,
    ]),
    room_policy_revision: i.room_policy_revision ?? null,
    expires_at_ms: i.expires_at_ms,
  };
}

/** Called after the identity host has rechecked client policy and pilot exclusions.
 * Compare the durable installation rather than retaining any bearer material. */
export function assertOutsourceInstallation(
  actor: OutsourceActor,
  installation: Installation,
  now: number,
) {
  assert(
    actor.owner_id === installation.owner_id &&
      actor.project_id === installation.project_id &&
      installation.state === "active" &&
      installation.acceptance_policy === "owner_approval" &&
      valid(installation, actor.room_id, now) &&
      hash(actor.grant) === hash(grantFor(installation)),
    "EXTERNAL_AUTHORITY_CHANGED",
    403,
  );
}

export function outsourceActor(
  principal: Agent,
  installation: Installation,
  client: string,
  room_id: string,
  now: number,
): OutsourceActor {
  assert(
    !principal.engineering_assignment_only &&
      valid(principal, room_id, now) &&
      principal.grant_id === installation.installation_id &&
      principal.installation_id === installation.installation_id &&
      principal.bot_id === installation.bot_id &&
      client === installation.client_id &&
      principal.grant_epoch === installation.grant_epoch &&
      (principal.room_policy_revision ?? null) ===
        (installation.room_policy_revision ?? null),
    "EXTERNAL_AUTHORITY_DENIED",
    403,
  );
  const actor = {
    owner_id: principal.owner_id,
    project_id: principal.project_id,
    room_id,
    grant: grantFor(installation),
  };
  assertOutsourceInstallation(actor, installation, now);
  return actor;
}
