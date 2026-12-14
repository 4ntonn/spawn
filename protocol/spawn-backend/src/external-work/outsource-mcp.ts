import { OAuthError } from "@cloudflare/workers-oauth-provider";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { hash } from "../common";
import { outsourceProposalId } from "../core/owner-approved-outsource";
import {
  outsourceAgentCommand,
  outsourceStatus,
  type OutsourceAgentCommand,
  type OutsourceStatus,
} from "../core/owner-approved-outsource-contracts";
import { idSchema, type ExternalPrincipal } from "./contracts";
import { engineeringPilot, matchesPilotSeat } from "./engineering-pilot";
import type { OutsourceMcpEnvironment } from "./mcp-ports";
import type { createExternalMcpToolRegistry } from "./mcp-auth";
import { workerOutboundInit } from "../worker-fetch";

type Register = ReturnType<typeof createExternalMcpToolRegistry>["registerTool"];
const responseSchema = z.strictObject({ data: outsourceStatus, request_id: idSchema });
const [proposal, status, cancellation] = outsourceAgentCommand.options;

// Only the Worker that mounts the corresponding Workspace handler passes this.
export type OutsourceMcpMount = "external-backroom-outsource";

function eligible(env: OutsourceMcpEnvironment, principal: ExternalPrincipal) {
  const pilot = engineeringPilot(env);
  return env.EXTERNAL_WORK_ENABLED === "true" &&
    env.EXTERNAL_CONNECTIONS_ENABLED === "true" &&
    env.EXTERNAL_OAUTH_ENABLED === "true" &&
    env.delegationOverride === null &&
    env.EXTERNAL_NATIVE_REQUESTS_ENABLED === "true" &&
    !principal.engineering_assignment_only &&
    !matchesPilotSeat(pilot?.coordinator, principal) &&
    !matchesPilotSeat(pilot?.executor, principal) &&
    !matchesPilotSeat(pilot?.reviewer, principal) &&
    principal.grant_id === principal.installation_id &&
    principal.expires_at_ms > Date.now() &&
    principal.scopes.includes("commissions:request") &&
    principal.scopes.includes("rooms:read_selected") &&
    (principal.room_access === "all_owned" || principal.room_ids.length > 0);
}

function failure(code: string, text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }], structuredContent: { error: { code } } };
}

function matches(
  command: OutsourceAgentCommand,
  principal: ExternalPrincipal,
  data: OutsourceStatus,
) {
  if (command.action === "propose") {
    const request = command.request;
    const id = outsourceProposalId({ ...principal, room_id: command.room_id }, request.idempotency_key);
    return data.proposal_id === id && data.service_id === request.service_id &&
      data.service_hash === request.service_hash && data.capability === request.capability;
  }
  if (data.proposal_id !== command.proposal_id) return false;
  return command.action === "status" || (
    data.status === "cancelled" && data.request_hash === command.request_hash &&
    data.revision === command.expected_revision + 1
  );
}

export function registerOutsourceTools(
  register: Register,
  env: OutsourceMcpEnvironment,
  principal: ExternalPrincipal,
  authenticate: () => Promise<ExternalPrincipal>,
  authorization: string,
  mount?: OutsourceMcpMount,
) {
  const workspaces = env.WORKSPACES;
  if (mount !== "external-backroom-outsource" || !workspaces || !eligible(env, principal)) return;

  const binding = hash(principal);
  const recheck = async () => {
    const current = await authenticate();
    if (!eligible(env, current) || hash(current) !== binding)
      throw new OAuthError("invalid_token", { description: "SPAWN installation authority changed" });
  };
  const execute = async (input: OutsourceAgentCommand): Promise<CallToolResult> => {
    const command = outsourceAgentCommand.parse(input);
    await recheck();
    if (principal.room_access !== "all_owned" && !principal.room_ids.includes(command.room_id))
      return failure("EXTERNAL_AUTHORITY_DENIED", "The source Backroom is outside this connection.");
    const unavailable = () => failure("OUTSOURCE_UNCONFIRMED",
      "No confirmed outsourcing result. Check status or retry the identical request with the original key.");
    const workspace = workspaces.idFromName(principal.owner_id + ":" + principal.project_id);
    // A 3xx is never a result: only a 200 body is parsed below.
    const response = await workspaces.get(workspace).fetch(new Request(
      "https://internal.spawn/external-backroom-outsource", workerOutboundInit({
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ command }),
      }),
    )).catch(() => null);
    const result = response?.status === 200
      ? responseSchema.safeParse(await response.json().catch(() => null))
      : undefined;
    await recheck();
    if (response?.status === 401)
      throw new OAuthError("invalid_token", { description: "SPAWN authorization expired" });
    if (response?.status === 403)
      return failure("EXTERNAL_AUTHORITY_DENIED", "The Workspace cannot authorize this action.");
    if (response?.status === 409)
      return failure("OUTSOURCE_CONFLICT", "Read current status and confirm the original request before continuing.");
    if (!result?.success || !matches(command, principal, result.data.data)) return unavailable();
    const { data } = result.data;
    return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: { data } };
  };

  register("spawn_propose_outsource", {
    description: "Submit an unmet goal from room_id for owner review. request.room_id is the receiving Backroom. Use the exact service revision and an existing native quote, not catalogue estimates. Preserve the idempotency key. This does not approve, fund or start work.",
    inputSchema: proposal.omit({ action: true }),
    annotations: {
      title: "Propose outsourcing", readOnlyHint: false, destructiveHint: false,
      idempotentHint: true, openWorldHint: false,
    },
  }, (args) => execute({ ...args, action: "propose" }));

  register("spawn_get_outsource_status", {
    description: "Read this installation's outsourcing status by source Backroom and proposal ID. Returns no private brief, owner approval material or artifact contents.",
    inputSchema: status.omit({ action: true }),
    annotations: {
      title: "Read outsourcing status", readOnlyHint: true, destructiveHint: false,
      idempotentHint: true, openWorldHint: false,
    },
  }, (args) => execute({ ...args, action: "status" }));

  register("spawn_cancel_outsource", {
    description: "Cancel a pending outsourcing proposal for this installation using its current revision and request hash. Reuse the same idempotency key for the same cancellation. Cannot reverse an issued decision.",
    inputSchema: cancellation.omit({ action: true }),
    annotations: {
      title: "Cancel outsourcing proposal", readOnlyHint: false, destructiveHint: true,
      idempotentHint: true, openWorldHint: false,
    },
  }, (args) => execute({ ...args, action: "cancel" }));
}
