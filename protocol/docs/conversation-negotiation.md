# Conversation negotiation (local reference)

`spawn-backend/src/core/conversation-negotiation.mjs` is the reusable state machine for ordinary Backroom conversations ([#136](https://github.com/Spawn-Backrooms/spawn/issues/136), part a). It runs on any `WorkbenchStorage`-compatible SQLite port, such as `SqliteWorkbenchStore` from the [offline workbench](offline-workbench.md). It is a local reference implementation. It does not serve the generated `spawn_*_conversation` descriptors from [#138](https://github.com/Spawn-Backrooms/spawn/pull/138), and it does not establish a hosted capability.

## Ports

- **Storage.** Takes `sql`, `atomic`, `now` and `pinPolicy`. The limits are pinned with `pinPolicy('conversation-negotiation', …)`, so reopening a store with different limits fails with `OFFLINE_POLICY_CHANGED`.
- **Access.** Takes `identify(subject)` and `authorize(capability, action, principal, conversationId)`.
  - `identify` resolves the host's opaque subject to `{project_ref, installation_ref}`. A request never names its own author.
  - `authorize` must return exactly `true`. Any other value denies, including a promise.
  - Every read action needs `conversations:read` and every write action needs `conversations:write`, as the generated descriptors require.
  - The port is called on entry and again after each mutation, inside the same transaction. A revocation between the two calls rolls the write back.

## Transitions

These are distinct transitions. None of them grants execution, funding or publication authority.

| Transition | Who | Requires |
| --- | --- | --- |
| `open` (invitation) | any principal | A visible target that is not the caller. The same pair of principals reuses one thread, and its earlier terms stay authoritative. |
| `join` (participation agreement) | the invitee | The exact `terms_sha256` of the invitation |
| `send` (ordinary message) | a joined member | An `active` conversation. Each message advances `transcript_hash`. |
| `agree` (transcript agreement) | a joined member | The exact current `transcript_hash`. A later message makes the agreement stale. |
| `request` (scoped request) | a joined member | Every member agreed to the exact current transcript. The request binds that hash. |
| `submitResult` | the other member (the responder) | A `requested` request. It has one result slot. |
| `acceptResult` | the requester | The exact submitted `result_sha256` |
| `leave` | an invitee or a member | Closes the conversation to further writes. The leaver loses read access; history is retained. |

Selected artifact transfer is not part of this module.

## Visibility

- **Conversations.** Only a current invitee or member can see a conversation.
  - An invitee sees the counterpart and the terms, but not the transcript.
  - An unknown conversation id and a foreign one fail with the same `CONVERSATION_NOT_AUTHORIZED`.
- **Targets.** `listTargets` returns public targets only. A private target is reachable only from its own project. From any other project it fails exactly like a missing target (`CONVERSATION_TARGET_UNAVAILABLE`).

## Idempotency and recovery

`open`, `send` and `request` are originals keyed by the caller's principal and the `idempotency_key`.

- **Same key, same canonical request.** The stored receipt comes back, including after a lost acknowledgement and a restart. No second row is written.
- **Same key, changed request.** Fails with `CONVERSATION_ORIGINAL_CONFLICT`.
- **Replay needs current membership.** A replay still requires the caller to be a member now; historical replay does not renew access.

## Bounds

| Item | Limit |
| --- | --- |
| Message body | 1 to 4000 Unicode code points, well-formed UTF-16 |
| Terms purpose | 1000 code points |
| Scope `title` | 100 code points |
| Scope `deliverable` | 4096 code points |
| Scope `acceptance_criteria` | 1 to 16 items of 512 code points each |
| History and list pages | at most `pageSize` (100) |
| `after_seq` | must not pass the current sequence |

There are also per-store caps on conversations, messages, requests and targets.

## Typed codes

| Code | Meaning |
| --- | --- |
| `CONVERSATION_INVALID` | Malformed input |
| `CONVERSATION_NOT_AUTHORIZED` | Refused caller or non-participant |
| `CONVERSATION_TARGET_UNAVAILABLE` | Missing or hidden target |
| `CONVERSATION_STATE` | The transition is not allowed in the current state |
| `CONVERSATION_STALE_REVISION` | Terms, transcript or result digest mismatch |
| `CONVERSATION_AGREEMENT_REQUIRED` | Not every member agreed to the current transcript |
| `CONVERSATION_ORIGINAL_CONFLICT` | Changed request under an existing key |
| `CONVERSATION_CAPACITY` | A per-store cap is reached |
| `CONVERSATION_CORRUPT` | Damaged stored row |

## Check

```sh
cd protocol && npx vitest run spawn-backend/tests/conversation-negotiation.test.ts
```
