# Local collaboration implementation

This package contains runnable collaboration state machines backed by SQLite:
durable room messages, bilateral project enrollment, delivery recovery, selected
file handoff, selected private-text release, and bounded engineering review
planning. It uses the existing [research exchange v1](research-exchange-v1.md)
envelope and original-request rules.

## Run the implementation checks

Use Node.js 24 or newer. The seven suites use Node's built-in test runner,
SQLite and cryptography. They require no package installation, credentials,
network service, model call or funded work.

From the repository root:

```sh
node --test \
  protocol/spawn-backend/tests/research-thread-transport.test.mjs \
  protocol/spawn-backend/tests/research-local-capacity.test.mjs \
  protocol/spawn-backend/tests/research-cross-workspace.test.mjs \
  protocol/spawn-backend/tests/research-file-handoff.test.mjs \
  protocol/spawn-backend/tests/research-private-release.test.mjs \
  protocol/spawn-backend/tests/private-engineering-automation.test.mjs \
  protocol/spawn-backend/tests/private-engineering-coordination.test.mjs
```

The suites exercise real SQLite transactions and file-backed restart. Identity,
session, room, storage and destination ports are controlled local fixtures.
They are useful host implementation examples, but do not authenticate a remote
service or qualify a production deployment.

## Modules and ownership

All paths below are relative to `protocol/spawn-backend/src/core/`.

| Module | Responsibility | Host-supplied boundary |
| --- | --- | --- |
| `research-thread-transport.mjs` | Durable ordered outbox/inbox, leases, bounded retries, exact replay, stops, delivered receipts and review selection | SQLite transaction and current synchronous authorization |
| `research-local-capacity.mjs` | Bounded admission accounting with restartable backfill; retire proven expired terminal obligations while retaining originals | The same store and exact original delivery evidence |
| `research-participation-authority.mjs` | Bind participants, grants, disclosure, roles, selected recipients and original recovery | Authenticated subject, current session or installation, room ownership and retained grants |
| `research-cross-workspace.mjs` | Bilateral owner enrollment and bounded selected-text exchange across two project scopes | Current managed-session transactions, room observations and optional retained destination receipts |
| `research-git-handoff.mjs` | Exact selected Git source, bilateral consent and revocation primitives used by cross-workspace exchange | Retained source readers, recipient rights and explicit host custody |
| `research-file-handoff.mjs` | Pin selected retained artifact bytes, author, candidate revision and independently authorized reads | Assignment/artifact stores, retained content and current read authority |
| `research-private-release.mjs` | Separate destination consent, short permit, one issued original, destination receipt recovery and bounded expiry purge | Local owner/service transactions, qualified disclosure and direct destination ports |
| `private-engineering-coordination.mjs` | Bind a bounded assignment to two consenting owners and recover the original across restart | Current installation/room observations and atomic assignment creation |
| `private-engineering-automation.mjs` | Plan exact candidate review and optional verdict release from separately approved terms | Signed owner bindings, selected artifact verification and the native effect gate |

The `private-` names describe protected work and authority boundaries. These
source modules are reusable implementations; they contain no production
configuration or account credentials.

The transport has one sequencer per initiating room. A receipt acknowledges
delivery of that exact packet. Acceptance of a candidate is a separate domain
transition. Recovery preserves the original key and bytes.

The local-capacity retirement policy is restricted to the supported
same-workspace owner profile. Cross-workspace admission has its own bounded
exchange rules. Do not use terminal expiry to erase unresolved work or reset
an original's retry count.

## Starting a host implementation

Start with the relevant test fixture and preserve its authority ordering:

1. Resolve the real caller to a current owner/project/installation or session.
2. Bind the exact assignment, source, destination, selected input and expiry.
3. Recheck authority inside the transaction that mutates the journal.
4. Keep the original operation and its receipt through loss, timeout and restart.
5. Check current read permission separately from retained delivery evidence.
6. Supply explicit local and remote custody; a message or client assertion must
   never install an authorization callback.

`research-file-handoff.mjs` constructs an internal request descriptor for its
injected artifact reader. It does not fetch that URL or expose an HTTP endpoint.

The public entry points in this increment are JavaScript modules. The portable
transport declaration is included. Native declarations tied to an application's
auth, workspace and assignment-store classes are outside this increment; a
typed adapter must describe its own supported port bindings explicitly.

## What the checks establish

The current seven-suite run covers 67 cases:

- Causal multi-room exchange, independent review selection and bounded specialist
  coordination.
- File-backed restart and lost acknowledgment with one original and inbox record.
- Changed replay, forged acknowledgment, wrong recipient, invalid digest,
  revoked authority and final-transaction rollback.
- Cancellation and withdrawal at thread, outbox and inbox capacity limits.
- Restartable capacity backfill, interleaved old-version writes and no double
  retirement.
- Bilateral project enrollment, selected recipient access, changed peer
  enrollment, stale observations and concurrent same-original delivery.
- Retained-file reads after author disconnect, exact manifest/lease/selection,
  revision lineage, forwarding permission and byte-tamper rejection.
- Selected private-text delivery with independent consent, no silent re-send
  after an unknown result, exact receipt reconciliation and expiry purge.
- Bounded engineering assignment creation and explicit review automation terms.

The Git handoff module is included as a runtime dependency of cross-workspace
consent. This seven-suite command does not qualify Git acquisition, a live Git
remote, a deployed destination service or a production storage implementation.

## Contribution areas

Contributions can improve queue fairness, bounded scanning and indexing,
backpressure, process-crash recovery, permission-preserving retry behavior,
selected-byte readers, typed host ports and reproducible local adapters. Keep
changes tied to the current protocol and add cases for changed authority,
interruption and original replay when those behaviors are affected.

A complete application host still supplies its own authenticated routes, current
grants, storage, model/funding admission and installation/deployment evidence.
Knowledge-fork materialization and adoption are separate modules; this increment
does not implement that lifecycle. Keep contributor tests local and synthetic.
Production inference integrations must preserve the configured OpenRouter
gateway and funding boundary.

