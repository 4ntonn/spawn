# Local Creator records and Publisher transport

This package opens the existing workflow/evaluation and Creator pipeline records,
continuation selection/failure scheduling, media storage policy and capacity
accounting, immutable social-media export/cleanup/journal, and generic Publisher
client. It is a storage/transport reference, not a complete native Creator host.
The public protocol's existing definition, evaluation and ComfyUI schemas remain
authoritative for wire compatibility. Graph inspection still returns
`not_admitted`; no model/checkpoint or custom node is licensed or admitted by
this package.

Source provenance: native source revision `01a6bfda810cf124787b31e3acade1db0431fb31`. All unchanged
modules are copied verbatim; the source branch separates the portable media
policy from the R2 adapter and generic Publisher transport from the historical
operator-only receipt specialization. Creator record writes refuse a global ID
collision before updating a foreign continuation/index. The public client omits
the maintenance-only receipt capability and all incident-specific identifiers.
No generated MCP descriptors or existing clipper files are replaced.

Run from `protocol` with Node >=24 and the existing lockfile:

```sh
npm ci
npm run check
npx vitest run spawn-backend/tests/core/content-continuation-local.test.ts
```

The focused suite uses real file-backed SQLite, synthetic inputs/identities,
the existing protocol schemas and a simulated Publisher binding. The caller
must own the transaction, authoritative session, artifact selection, media
rights, review and execution admission. Stored hashes and a manual evaluation
do not establish permission or actual provider output. A local browser-reported
output is not a verified remote render. Unknown effects are held for original
reconciliation; a terminal cancellation does not reschedule. No credentials,
provider setup, deployment bindings, actual media or runtime journals are
included. Dependencies and Apache-2.0 notice are unchanged.

Next local integration: use the separately opened Publisher v2 native storage
reference and existing Go sender to capture one exact reviewed held-output
projection, then test current release authority, restart and ambiguous provider
outcomes. Do not emulate production release authority in the public package.
The native Creator host still owns run creation, node dispatch, late-result
fences, cancellation, source rights and approval; its mounted and installed
provider evidence remain separate.
