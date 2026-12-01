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

## Cross-repository held-media fixture

The existing central lifecycle wrapper is now separately reusable, with the
same distinct service issuer, audience and subject. Ordinary owner-scope
tokens do not authenticate lifecycle calls. The wrapper also rejects URL
normalization that would change the requested lifecycle path.

After installing the locked Core dependencies, with Node >=24, FFmpeg and
FFprobe, set an explicit local Publisher checkout:

```sh
SPAWN_LOCAL_PUBLISHER_ROOT=/absolute/path/to/social-publisher \
  node --experimental-transform-types --test verification/held-content-local.test.mjs
```

The fixture verifies the four Publisher source blob pins, uses real local
FFmpeg-generated input/output bytes, the actual portable Creator records,
media validation, lifecycle wrapper, generic client and native Publisher
SQLite handlers. It reopens both databases, rejects a cancelled selected
run, retains a reviewed definition and exact output descriptor, loses the
committed draft acknowledgement, then recovers the original draft. The
source digest commits to the selected run revision, review and output.
No release transport is called and no delivery target is created.
The injected host constructs fixture review and projection records; it
does not execute the native Creator workflow, actual owner review, Go API,
Cloudflare controller or production policy service. The pinned Go sender
bridge remains a separate integration gate. No media bytes or runtime
journals are committed.
