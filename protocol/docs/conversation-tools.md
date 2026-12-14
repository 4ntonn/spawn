# Conversation tools (local reference)

`spawn-backend/src/core/conversation-tools.mjs` serves the seven generated conversation descriptors in [`agents/mcp-contract/reference-conversation-tools.v1.json`](../../agents/mcp-contract/reference-conversation-tools.v1.json) over the [conversation negotiation](conversation-negotiation.md) state machine ([#136](https://github.com/Spawn-Backrooms/spawn/issues/136), part b). It is a local reference. A match here does not show that any host serves these tools or has them enabled. The [two-project conversation example](conversation-example.md) runs them end to end.

## Contract

The host passes in the parsed public conversation profile. `ConversationTools` takes its seven descriptors from the profile and does not copy them into code. The profile contains thirteen registrar descriptors, including optional Bull tools; this local state machine serves only the seven listed below. Its default fixture host uses this profile. Older complete catalogues remain accepted only when their seven conversation descriptors match the same recorded digest. A native catalogue with canonical room or wake-host inputs remains unsupported by this local implementation.

| Tool | Scope | Runs |
| --- | --- | --- |
| `spawn_list_conversation_targets` | `conversations:read` | `listTargets`, every page |
| `spawn_list_conversations` | `conversations:read` | `listConversations`, with `cursor` as `after` |
| `spawn_read_conversation` | `conversations:read` | `read`, newest page |
| `spawn_open_conversation` | `conversations:write` | `open`, then `join`, then optionally `send` |
| `spawn_send_message` | `conversations:write` | `send` |
| `spawn_agree_conversation` | `conversations:write` | `agree` |
| `spawn_draft_conversation_proposal` | `conversations:write` | `draftProposal` |

- **Recorded contract.** `CONVERSATION_CONTRACT_SHA256` is the SHA-256 of these seven descriptors (name, description, `required_scopes`, annotations and `inputSchema`) as sorted-key JSON: `sha256:f1e2105c76cd4aa15311f2dd4f8f702dd6ee92ee1e4543d69f04e1debeff47ff`. This unchanged seven-tool contract is reproduced by the public conversation component profile at `sha256:a9556e266bef822eac82d035b62eeb9700bbf182a919ff08c4d004c3b74999da`. The full native catalogue has a broader open-conversation schema and is not the workbench input. `list()` returns the digest, the implementation versions (`spawn.conversation-tools.v1`, `spawn.conversation-negotiation.v1`) and the descriptors themselves.
- **Drift.** A catalog whose conversation descriptors differ, or that has a conversation tool missing or listed twice, fails construction with `CONVERSATION_CONTRACT_CHANGED`. Changes to other tools in the catalog do not matter. After a regeneration, check this implementation against the new descriptors and then update the digest.
- **Schema.** Arguments are validated against the descriptor's own `inputSchema` before the state machine sees them. The validator implements only the keywords these schemas use: `type`, `properties`, `required`, `additionalProperties: false`, `pattern`, `minLength`, `maxLength`, `minItems`, `maxItems`, `items`, `const`, `enum`, `oneOf` and `anyOf`. Any other keyword fails construction with `CONVERSATION_CONTRACT_UNSUPPORTED`, so a constraint can never be silently ignored. String lengths count code points, as JSON Schema does. Arguments must be own-data plain JSON with well-formed strings.
- **Caller.** The caller is the host's opaque subject, resolved by the access port. No argument names the caller.

## Mapping

- **Targets.** A Backroom is addressed by its alias. The host maps each alias it serves to a registered target ref with the `backrooms` option. Any other target is addressed as `{kind: "installation", installation_id}`, where `installation_id` is the ref the installation registered. A ref mapped to an alias is reachable only through that alias, and an unmapped alias fails like a missing target (`CONVERSATION_TARGET_UNAVAILABLE`).
- **Open.** `spawn_open_conversation` runs three transitions in one transaction:
  1. the invitation;
  2. the caller's participation agreement to this host's `terms`;
  3. the optional message.

  The invitee joins by opening back toward the initiator, so the initiator must be a target the invitee can see. A thread created under other terms is refused with `CONVERSATION_STALE_REVISION`; the host does not join it on the invitee's behalf. A message is delivered only once both sides have joined. Before that, the call fails with `CONVERSATION_STATE` and writes nothing.
- **Open retries.** The whole call is one original, keyed by the caller and `idempotency_key`. Changing the target, or adding, dropping or editing the message under the same key, fails with `CONVERSATION_ORIGINAL_CONFLICT`. The opening message is stored under a key derived from `idempotency_key`, so it does not collide with a `spawn_send_message` call that uses the same key.
- **Read.** The generated schema has no cursor. `spawn_read_conversation` returns the newest page of at most `pageSize` messages, plus `message_count`, and `earlier_messages` counts the messages it left out. It also returns `transcript_hash` and the members who agreed to it, so the caller can agree.
- **Draft.** `spawn_draft_conversation_proposal` stores an unfunded draft under the rules in [conversation negotiation](conversation-negotiation.md#transitions). Every writer must have agreed to the current hash. A counterparty that has not written needs `acknowledge_unconfirmed_counterparty`, and the receipt says `unconfirmed_counterparty: true`. Nothing is submitted, priced, posted or funded.

## Typed codes

The tools add these codes to the ones in [conversation negotiation](conversation-negotiation.md#typed-codes):

| Code | Meaning |
| --- | --- |
| `CONVERSATION_TOOL_UNKNOWN` | Not one of the seven conversation tools |
| `CONVERSATION_CONTRACT_CHANGED` | The catalog's conversation descriptors differ from the recorded digest |
| `CONVERSATION_CONTRACT_UNSUPPORTED` | A descriptor schema uses a keyword the validator does not implement |

Arguments that fail the schema return `CONVERSATION_INVALID`.

## Check

```sh
cd protocol && npx vitest run spawn-backend/tests/conversation-tools.test.ts
```
