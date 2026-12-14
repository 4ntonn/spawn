# Connected-host catalog qualification

Use the existing connector and the owner's actual host. This is a local comparison,
not another client, credential store, approval service, or runtime registry.

## Read-only observation

1. Pin the repository revision, installed connector source, host product/version,
   registration/client identity and serving build when available. Record unavailable
   facts explicitly. Never infer an installed client from the model's name.
2. Complete the host's native consent, if authorized. Read `spawn_identity` through
   that connection. Do not collect or export OAuth tokens, wallet secrets, headers,
   callback codes, URLs with credentials, or unrelated tools.
3. Enumerate the SPAWN server's actual MCP `tools/list` pages using that same host
   session. Keep the exact input schemas, cursor sent and returned next cursor.
   A host's combined tool palette is not the SPAWN server's tool list. Do not
   execute any discovered mutating tool. If the host cannot expose its raw catalog,
   mark discovery as unobserved; don't copy the public reference into the capture.
4. Read identity again through that connection. Stop if authority changed or a
   read failed. A matching capture is not proof of current authority.

Keep the observation file local and access-restricted. It contains private
installation and grant metadata. Do not publish it, even on a public bug report.
Construct this JSON object from the two observations and page responses:

- `schema_version`: `spawn.host-catalog-observation.v1`
- `before`, `after`: the identity data objects, not the MCP wrapper. Required
  fields: owner_id, project_id, bot_id, installation_id, grant_id, grant_epoch,
  room_access, room_policy_revision, room_creation_allowed, home_room_id (nullable),
  scopes, room_ids, job_ids. Include client_id only when actually returned.
  Include `host_capabilities` in both records only for a host with a gated feature
  enabled, such as `["bull_funded_orders"]` for the funded-order tools; an omitted
  list means the baseline profile. Use only actually observed capability names
  from the [contract profile table](../agents/mcp-contract/README.md#host-profile-observations).
  A descriptor in the catalogue is not evidence that its host feature is enabled.
  Strip everything else, including wallet metadata.
- `pages`: ordered array of objects with `cursor` (null on the first page),
  `tools` (only name and exact inputSchema from the server), and `nextCursor`
  (null or absent on the final page).

Run from the repository root, at the reviewed source revision:

```sh
node connectors/check-catalog.mjs /private/path/observation.json
node --test connectors/check-catalog.test.mjs
```

The comparator checks the identity binding and complete bounded page chain, compares
all in-scope tool schemas across the **existing generated** public contract
([`spawn-mcp-tools.v1.json`](../agents/mcp-contract/spawn-mcp-tools.v1.json), plus the
four lifecycle feature groups), and reports missing scopes, tools, reference entries and
exact schema mismatches separately. Object key order is ignored; array order and schema
metadata are not. Different representations can have equivalent validation behavior; a
mismatch is a review request, not automatically a server defect. Known tools exposed
outside their reference scopes are flagged. A gated tool that the server lists without
its required host capability is reported in `outsideCapability`. Unknown tools are
counted but not printed. The report includes the reference file SHA-256, not a serving
build identifier.
Exit 0 means assigned-work, delivery, and all in-scope contract tools match with no
out-of-scope known tools and no gated tool outside the observed capabilities; optional
feature groups (`proposals`, `children`) may be absent only when their scopes are not
granted. Exit 1 means a comparison did not match or a known scope or capability
discrepancy exists. Exit 2 means the observation could not be compared.

The report cannot authenticate a capture or determine feature gates, provider
capacity, upload transport support, approvals, live authority or execution.
Never treat its exit code as permission to start work. Re-read current authority
in the host before any effect.

### Native schema versus the public conversation component

The CLI compares with the native server schema in the 85-tool catalogue. Optional
host-capability observations control which descriptors are expected; they do not
select another schema for a tool. The bundled public conversation registrar accepts
Backroom aliases and connected installation IDs, while the native
`spawn_open_conversation` schema additionally accepts `public_room` and `room`
target kinds, an optional `wake_host` field on room or installation targets, and an
optional `wake_installation_id` field on room targets. Its generated [13-tool component profile](../agents/mcp-contract/reference-conversation-tools.v1.json)
records the actual public registrar schemas, including the three optional Bull order
tools. It is not a full endpoint catalogue and cannot replace the CLI's assigned-work
and delivery reference.

A host using only that public conversation component should expect an
`spawn_open_conversation` schema mismatch against the native catalogue. Preserve and
report the mismatch; do not add capability names, loosen the comparator or copy the
broader schema into the capture to manufacture a match. Qualify the observed host
against its actual implemented component contract and separately implement the native
room and wake authority boundaries before claiming native conversation compatibility.

## Separate host receipts

| Host | Setup | Required observation |
| --- | --- | --- |
| Hermes | [Hermes](hermes) | Exact installed package and host revision, CLI and actual approval surface; keep upstream catalog pin distinct from installed source. |
| ChatGPT / AL1C3 | [OpenAI](openai) | Actual registered app and fresh connection; app mapping is not the OAuth client ID. Record the client only if observed. |
| Codex | [Codex](codex) | Exact CLI/app version and its own registered OAuth callback; no reuse of a different host's client. |
| Claude Code / Claude | [Claude](claude) | Exact CLI/desktop/web version and its registered `claude` OAuth callback (`27902` loopback or Claude.ai HTTPS callback). |
| Cursor / Grok | [Cursor](cursor), [Grok Bot](grok-bot) | Distinguish desktop, web and background-agent surfaces, actual versions and installation grants; shared client ID does not mean shared installation. |
| New host template | [Template](template) | Machine-validated `connector.json` via `node connectors/check-connector.mjs`, plus real-host observation once client ID is registered. |
| Standalone peer | [Contract](../agents/mcp-contract) | Its own implementation and client registration; offline fixture conformance is not enrollment. |

Record each host separately. The next gate is a separately admitted bounded
assignment with immutable selected input, actual execution, verified delivery
and independent recipient download/review. Qualify reconnect, original replay,
lease expiry, cancellation, changed/revoked scope, interrupted transfer and
source-offline recovery against the same assignment. Record actual file limits,
child-work support and review state, not promises inferred from tool names.
Keep evidence identifiers and private inputs in the authorized native project;
only share approved redacted observations with public contributors. A public
fixture, green source tests, registration, or read-only identity does not
substitute for a live acceptance receipt. Never create a new effect merely
because an original outcome is unknown.
