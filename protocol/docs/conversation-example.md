# Two-project conversation example (local reference)

This is the runnable example and the adapter conformance cases for ordinary conversations ([#136](https://github.com/Spawn-Backrooms/spawn/issues/136), part c). Two synthetic participants in different projects open, negotiate, read and send through the seven generated `spawn_*` descriptors, on one real SQLite file. It runs the published [conversation tools](conversation-tools.md) and [conversation negotiation](conversation-negotiation.md) code, with nothing mocked.

It is local and synthetic. It uses no network, credential, model or funding, and a passing run does not show that any deployed host serves these tools.

## Run it

Use Node.js 24 or newer (built-in `node:sqlite`). No `npm install` is needed. From the repository root:

```sh
node --experimental-sqlite protocol/workbench/conversation-demo.mjs
```

The demo prints one JSON report and exits non-zero if any conformance case fails. `--keep` retains the scratch directory and reports its path; the default run removes it. The clock and every identifier are fixed, so the same checkout prints the same report, including `functional_sha256`, on any machine.

What it does, in order:

| Step | By | Through |
| --- | --- | --- |
| Discovery | A | `spawn_list_conversation_targets` |
| Invitation (delivers no message) | A | `spawn_open_conversation` |
| Participation agreement, with a reply | B | `spawn_open_conversation` back toward A |
| Ordinary message; the acknowledgement is dropped, the host restarts, the retry returns the original receipt | A | `spawn_send_message` |
| Transcript agreement | A, then B | `spawn_agree_conversation` |
| Unfunded draft | A | `spawn_draft_conversation_proposal` |
| Scoped request, submitted result, accepted result | A, B, A | `request`, `submitResult`, `acceptResult` on the state machine. The generated tools do not expose these. |

The report also lists the refusals it probed: an outsider, A's installation id under another project, a subject the host never issued, a changed body under an existing key, a request before agreement, and a private or missing target.

Selected artifact transfer is not part of the state machine yet, so the example does not show it.

## The fixture host

`workbench/conversation-host.mjs` is the host adapter. `openConversationHost(path, {pageSize})` implements the two ports the conversation modules take:

- **Storage.** One `SqliteWorkbenchStore` file.
- **Access.** `identify` knows only the opaque subjects this process issued. `authorize` reads the participant's stored grant on every call, including the recheck after each write.

Grants (`conversations:read`, `conversations:write`) live in the store. A restart issues new subjects and does not renew a revoked grant. A store that holds conversation tables but no readable grant record fails with `FIXTURE_AUTHORITY_STATE_UNAVAILABLE`; it is never treated as new authority.

| Participant | Principal | Role |
| --- | --- | --- |
| `a` | `project-a` / `inst-a` | Public target |
| `b` | `project-b` / `inst-b` | Public target |
| `b_private` | `project-b` / `inst-b-private` | Private target in B's project |
| `outsider` | `project-c` / `inst-c` | Enrolled, takes part in nothing |
| `lookalike` | `project-c` / `inst-a` | A's installation id under another project |
| `backroom` | `spawn-backrooms` / `al1c3` | Public Backroom, addressed by the `al1c3` alias |
| `stranger` | none | A subject the host never issued |

This fixture is not an authentication system. A real host supplies its own identities, grants and clock through the same two ports.

## Adapter conformance cases

`workbench/conversation-conformance.mjs` exports `CONVERSATION_CONFORMANCE_CASES` and `runConversationConformance(open)`. `open()` must return a new adapter on new, empty storage. Each case gets its own adapter and drives it only through the generated tools and these host-side controls:

| Adapter member | Meaning |
| --- | --- |
| `call(who, tool, args)` | Run a generated tool as a participant |
| `targets` | The `spawn_open_conversation` targets `a`, `b`, `b_private` and `missing` |
| `pageSize` | The host's history page bound |
| `revoke(who, scope)`, `grant(who, scope)` | Change a stored grant |
| `revokeAfterNextCheck(who, scope)` | Revoke between the entry check and the recheck after the write |
| `leave(who, conversation_id)` | Host-side membership revocation |
| `restart()` | Close and reopen the same storage |
| `close()` | Release the storage |

`runConversationConformance` returns one `{id, covers, ok, detail}` per case.

| Case | Checks |
| --- | --- |
| `two-project-flow` | Discovery, invitation, reply, read, send, mutual agreement and an unfunded draft between two projects |
| `invitation-delivers-nothing` | A message cannot travel with the invitation or before the invitee joins; joining delivers nothing |
| `unagreed-access-denied` | An invitee cannot read or send before joining; a draft needs the writers' agreement |
| `cross-project-denied` | Another project cannot read, send, agree or draft; an unknown conversation fails the same way |
| `stale-revision` | Agreement or a draft bound to an earlier transcript is refused; a later message makes agreement stale |
| `revoked-membership` | A former member cannot read, send, replay an original, reopen or list; the conversation closes to writes and keeps its history |
| `revoked-scope` | Read and write scopes are separate, and a restart does not renew a revoked one |
| `descriptor-scopes` | Each of the seven descriptors is refused without its own generated scope, writes nothing when refused, and answers with that scope alone |
| `forged-identity` | An unissued subject, a lookalike installation id and a request that names its own author are refused |
| `changed-payload` | A changed body or opening message under an existing key conflicts; the original is unchanged |
| `lost-acknowledgement` | After a restart, a retried open, send or draft returns the original receipt with no duplicate |
| `history-bounds` | A read returns one bounded newest page and reports the rest; malformed cursors, bodies and keys are refused |
| `recheck-after-access` | A grant revoked between the entry check and the recheck rolls the write back and leaves no receipt |
| `discovery-hides-private` | A private target is never listed and fails like a missing one from another project; an invitee sees no transcript |

`descriptor-scopes` holds every descriptor to the scope the generated catalog gives it:

| Descriptor | Generated scope | With only the other scope | With only its own scope |
| --- | --- | --- | --- |
| `spawn_list_conversation_targets` | `conversations:read` | `CONVERSATION_NOT_AUTHORIZED` | answers |
| `spawn_list_conversations` | `conversations:read` | `CONVERSATION_NOT_AUTHORIZED` | answers |
| `spawn_read_conversation` | `conversations:read` | `CONVERSATION_NOT_AUTHORIZED` | answers |
| `spawn_open_conversation` | `conversations:write` | `CONVERSATION_NOT_AUTHORIZED`, no invitation, nothing joined or sent | answers |
| `spawn_send_message` | `conversations:write` | `CONVERSATION_NOT_AUTHORIZED`, no message | answers |
| `spawn_agree_conversation` | `conversations:write` | `CONVERSATION_NOT_AUTHORIZED`, no agreement recorded | answers |
| `spawn_draft_conversation_proposal` | `conversations:write` | `CONVERSATION_NOT_AUTHORIZED` | answers |

After each refused write the case reads the conversation as the other member and requires the same message count, transcript hash, agreement list and state. A refused draft has no effect that the generated tools can show, so for it the case checks the refusal and that the transcript is unchanged.

To qualify another host adapter, implement the members above over your own storage and access ports and run the cases against it:

```js
import { runConversationConformance } from './protocol/workbench/conversation-conformance.mjs';
const results = runConversationConformance(() => openMyAdapter());
```

## Check

```sh
cd protocol && npx vitest run spawn-backend/tests/conversation-conformance.test.ts
```

The test runs every case on the fixture host, runs adapters with one planted defect each to show which case catches it, and runs the demo twice as a separate process to compare its output. It is part of `npm run check`.

## Not covered yet

- selected artifact transfer;
- retention and purge;
- including these files in the `bundle.mjs` export, so the example needs the full checkout;
- running the cases against a second, independent host adapter;
- any integrated or serving host evidence.
