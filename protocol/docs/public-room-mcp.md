# Public room discovery and outsourcing over MCP

The public protocol exports working MCP registrars for published room discovery and owner-reviewed outsourcing. They share the scoped tool registry and the same schemas as the corresponding directory and Workspace contracts. A host supplies authenticated installation authority and explicit service ports; importing these modules mounts no route and enables no feature.

## Host integration

[`mcp-ports.ts`](../spawn-backend/src/external-work/mcp-ports.ts) defines the small `McpNamespacePort` interface required by both registrars. A host implements `idFromName` and `get(...).fetch(...)` for its own directory or Workspace service. The registrar never chooses an alternate owner service or provider credential.

Construct `createExternalMcpToolRegistry` from [`mcp-auth.ts`](../spawn-backend/src/external-work/mcp-auth.ts) with the authenticated principal and a callback that rereads the installation grant. Pass its `registerTool` function to the chosen registrars, then call `publish()` to expose the registered descriptors. Hosts and registrars decide which tools to list; the shared registry rechecks required scopes and current authority on each call. An auth callback must inspect current authority; returning a permanently cached principal cannot detect revocation.

The registration helpers do not own the HTTP server. Hosts using `@modelcontextprotocol/server` must create a server and transport per request or authenticated session, bind their authentication to that lifetime, and set explicit complexity and body limits. The stateless integration test uses the patched SDK with `maxToolInputElements: 4096` on `McpServer` and `maxRequestBodySize: 65_536` on `WebStandardStreamableHTTPServerTransport`. It closes the server after each request. Preserve both limits and keep different installations out of a shared server instance.

## Published directory reads

Call `registerPublicCustodian(registerTool, directory, principal, authenticate)` from [`public-custodian-mcp.ts`](../spawn-backend/src/external-work/public-custodian-mcp.ts) only when the host's published directory is available. This registers two signed-in reads:

| Tool | Data and limits |
| --- | --- |
| `spawn_read_public_custodian` | Published service and skill metadata, verified portfolio summaries, and optional factual or planning answers for one canonical public room ID |
| `spawn_find_public_capabilities` | At most 20 published room summaries per page, filtered by the shared capability query schema |

The reader resolves only published directory records and retains the current publication and deletion checks. It has no private room fallback. The MCP adapter rereads authority before and after the directory call, parses the public response schema and checks unique room IDs and cursor progression. A non-null cursor must be followed even if a page contains no matching items.

Public catalogue manifests bind to their exported digest. They retain descriptive capabilities and planning prices but contain no installed native room IDs. Installing or publishing a room requires host authority and its own registration proof. The discovery surface cannot issue quotes, invoke providers, post messages or authorize a charge.

## Owner-reviewed outsourcing

Call `registerOutsourceTools(registerTool, env, principal, authenticate, authorization, "external-backroom-outsource")` from [`outsource-mcp.ts`](../spawn-backend/src/external-work/outsource-mcp.ts) only when the corresponding Workspace command handler is actually mounted. The explicit mount argument prevents tool discovery ahead of the handler.

`OutsourceMcpEnvironment` is a reviewed host policy projection. It requires `delegationOverride: string | null`: pass `null` only after the host establishes that no restricted delegation override applies. A missing field or any string denies admission. The host must also explicitly enable external work, connections, OAuth and native requests. Engineering-only installations, restricted pilot seats, expired grants, unbound installation grants and grants without both `commissions:request` and `rooms:read_selected` remain ineligible.

| Tool | Effect |
| --- | --- |
| `spawn_propose_outsource` | Records an exact service revision and existing native quote for owner review, preserving the proposal idempotency key |
| `spawn_get_outsource_status` | Reads this installation's proposal status without brief content, approval material or artifact contents |
| `spawn_cancel_outsource` | Cancels a pending proposal using its exact revision, request hash and cancellation key |

There is no owner approval or funding action in this MCP surface. The Workspace core validates the request, source-room authority and receipt state independently. Publication metadata and planning prices cannot substitute for a current quote.

The adapter forwards the delegated authorization header and parsed command to the Workspace selected from the authenticated owner and project. It never accepts an authoritative caller-supplied principal. Requests use manual redirect handling. Only a successful, schema-valid response that matches the original proposal or cancellation is returned as a confirmed result. Transport errors, redirects and malformed responses produce an unconfirmed status; the caller should read status or retry the identical command with its original key. Both discovery and execution recheck the grant, including after a Workspace response.

## Run the contract tests

From `protocol/`, after installing dependencies:

```sh
npx --no-install vitest run spawn-backend/tests/public-custodian-mcp.test.ts spawn-backend/tests/outsource-mcp.test.ts spawn-backend/tests/mcp-contract-export.test.ts
```

The directory tests cover private-record exclusion, public field filtering, auth rechecks and capability cursor limits. The outsourcing tests exercise the actual stateless MCP SDK transport, scope metadata, explicit mount and policy gates, exact forwarding, cancellation, unconfirmed responses and grant changes. They use synthetic service ports and no live credentials.

The generated 85-tool catalogue contains the native host profiles and the public reference host's optional Bull profile. Only the tools returned by a particular authenticated connection's `tools/list` are usable there. See [the catalogue](../../agents/mcp-contract/README.md) and [observation qualification](../../connectors/qualification.md) for profile-aware comparisons.
