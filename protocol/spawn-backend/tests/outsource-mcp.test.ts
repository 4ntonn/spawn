import {
  McpServer,
  WebStandardStreamableHTTPServerTransport,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { hash } from "../src/common";
import { outsourceProposalId } from "../src/core/owner-approved-outsource";
import type { ExternalPrincipal } from "../src/external-work/contracts";
import type { McpNamespacePort, OutsourceMcpEnvironment } from "../src/external-work/mcp-ports";
import { createExternalMcpToolRegistry } from "../src/external-work/mcp-auth";
import { registerOutsourceTools } from "../src/external-work/outsource-mcp";
import { registerPublicCustodian } from "../src/external-work/public-custodian-mcp";

vi.mock("@cloudflare/workers-oauth-provider", () => ({
  OAuthError: class extends Error {
    constructor(readonly code: string) {
      super(code);
    }
  },
}));

const origin = "https://spawn.example";
const room_id = "room_source";
const principal: ExternalPrincipal = {
  owner_id: "owner_fixture", project_id: "project_fixture", bot_id: "bot_fixture",
  installation_id: "installation_fixture", grant_id: "installation_fixture", grant_epoch: 1,
  scopes: ["commissions:request", "rooms:read_selected"], room_ids: [room_id],
  job_ids: [], expires_at_ms: 4102444800000,
};
const request = {
  room_id: "room_receiver", service_id: "review", service_hash: hash("revision"),
  capability: "coding.diff_review", origin_goal_id: "goal_fixture", commission_id: "commission_fixture",
  quote_hash: hash("quote"), brief_hash: hash("brief"), idempotency_key: "proposal_fixture",
};
const proposal_id = outsourceProposalId({ ...principal, room_id }, request.idempotency_key);
const pending = {
  schema_version: "spawn.outsource-status.v1", proposal_id, revision: 1,
  request_hash: hash("request"), status: "approval_required", authorizes_charge: false,
  expires_at_ms: principal.expires_at_ms, service_id: request.service_id,
  service_hash: request.service_hash, capability: request.capability,
};
type Options = {
  mounted?: boolean;
  agent?: ExternalPrincipal;
  env?: Partial<OutsourceMcpEnvironment>;
  data?: unknown;
  responseStatus?: number;
  after?: ExternalPrincipal;
  publicDirectory?: boolean;
};

async function rpc(tool?: string, input: unknown = {}, options: Options = {}) {
  const { mounted = true, agent = principal, data = pending, responseStatus = 200 } = options;
  // A fresh bounded server/transport belongs to each request, never a shared
  // cross-installation session. These are the same limits expected of hosts.
  const server = new McpServer({ name: "SPAWN test", version: "1" }, {
    capabilities: { tools: {} }, maxToolInputElements: 4096,
  });
  const fetch = vi.fn(async (_request: Request) =>
    Response.json({ data, request_id: "request_fixture" }, { status: responseStatus }));
  const auth = async () => (fetch.mock.calls.length ? options.after ?? agent : agent);
  const idFromName = vi.fn((name: string) => name);
  const workspace = { idFromName, get: () => ({ fetch }) } as McpNamespacePort;
  const env = {
    WORKSPACES: workspace, delegationOverride: null, EXTERNAL_NATIVE_REQUESTS_ENABLED: "true",
    EXTERNAL_CONNECTIONS_ENABLED: "true", EXTERNAL_WORK_ENABLED: "true",
    EXTERNAL_OAUTH_ENABLED: "true", ...options.env,
  };
  const { registerTool, publish } = createExternalMcpToolRegistry(server, origin, auth, agent);
  if (options.publicDirectory) registerPublicCustodian(registerTool, workspace, agent, auth);
  registerOutsourceTools(registerTool, env, agent, auth, "Bearer example-only",
    mounted ? "external-backroom-outsource" : undefined);
  publish();
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true, maxRequestBodySize: 65_536,
  });
  await server.connect(transport);
  try {
    const response = await transport.handleRequest(new Request(origin + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: tool ? "tools/call" : "tools/list",
        params: tool ? { name: tool, arguments: input } : {},
      }),
    }));
    expect(response.status).toBe(200);
    const payload = await response.json() as { result: CallToolResult & { tools: Tool[] }; error?: unknown };
    expect(payload.error).toBeUndefined();
    return { result: payload.result, fetch, idFromName };
  } finally {
    await server.close();
  }
}

describe("MCP outsourcing over the stateless SDK transport", () => {
  it("offers only public reads before the Workspace route is mounted", async () => {
    const { result } = await rpc(undefined, {}, { mounted: false, publicDirectory: true });
    expect(result.tools.map(t => t.name)).toEqual(["spawn_read_public_custodian", "spawn_find_public_capabilities"]);
    expect(result.tools.every(t => t.annotations?.readOnlyHint)).toBe(true);
  });

  it("advertises both scopes and exactly three delegated actions", async () => {
    const { result } = await rpc();
    expect(result.tools.map(t => [t.name, t.annotations?.readOnlyHint])).toEqual([
      ["spawn_propose_outsource", false], ["spawn_get_outsource_status", true],
      ["spawn_cancel_outsource", false],
    ]);
    for (const tool of result.tools) {
      expect(tool._meta?.securitySchemes).toEqual([{ type: "oauth2", scopes: principal.scopes }]);
      expect(tool.inputSchema.properties).not.toHaveProperty("action");
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }
  });

  it("keeps disabled, unmapped, restricted and incomplete grants out of discovery", async () => {
    const cases: Options[] = [
      { env: { EXTERNAL_NATIVE_REQUESTS_ENABLED: "false" } },
      { env: { delegationOverride: "{}" } },
      { env: { delegationOverride: undefined } },
      { agent: { ...principal, scopes: ["rooms:read_selected"] } },
      { agent: { ...principal, scopes: ["commissions:request"] } },
      { agent: { ...principal, engineering_assignment_only: true } },
    ];
    for (const options of cases) {
      const { result, fetch } = await rpc(undefined, {}, options);
      expect(result.tools).toEqual([]);
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it("forwards one canonical proposal with the delegated header and no caller principal", async () => {
    const args = { room_id, request };
    const { result, fetch, idFromName } = await rpc("spawn_propose_outsource", args);
    expect(idFromName).toHaveBeenCalledExactlyOnceWith("owner_fixture:project_fixture");
    expect(fetch).toHaveBeenCalledTimes(1);
    const [posted] = fetch.mock.calls[0];
    expect(posted.method).toBe("POST");
    expect(posted.url).toBe("https://internal.spawn/external-backroom-outsource");
    // Workers reject redirect:"error" before sending; the guard requires "manual".
    expect(posted.redirect).toBe("manual");
    expect(posted.headers.get("authorization")).toBe("Bearer example-only");
    expect(await posted.json()).toEqual({ command: { action: "propose", ...args } });
    expect(result.structuredContent).toEqual({ data: pending });
  });

  it("reads and cancels only the original revision in an all-owned room", async () => {
    const agent: ExternalPrincipal = { ...principal, room_ids: [], room_access: "all_owned" };
    const args = { room_id, proposal_id };
    const read = await rpc("spawn_get_outsource_status", args, { agent });
    expect(read.result.structuredContent).toEqual({ data: pending });
    const data = { ...pending, revision: 2, status: "cancelled" };
    const cancel = {
      ...args, expected_revision: 1, request_hash: pending.request_hash, idempotency_key: "cancel_fixture",
    };
    const { result, fetch } = await rpc("spawn_cancel_outsource", cancel, { agent, data });
    expect(await fetch.mock.calls[0][0].json()).toEqual({ command: { action: "cancel", ...cancel } });
    expect(result.structuredContent).toEqual({ data });
  });

  it("does not infer success or replay on unavailable or unconfirmed responses", async () => {
    for (const options of [
      { responseStatus: 503 }, { responseStatus: 302 }, { data: null }, { data: { ...pending, revision: 0 } },
    ]) {
      const { result, fetch } = await rpc("spawn_propose_outsource", { room_id, request }, options);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ error: { code: "OUTSOURCE_UNCONFIRMED" } });
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("does not return an observation after an installation grant changes", async () => {
    const { result } = await rpc("spawn_get_outsource_status", { room_id, proposal_id },
      { after: { ...principal, grant_epoch: 2 } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ error: { code: "EXTERNAL_AUTHORITY_DENIED" } });
  });
});
