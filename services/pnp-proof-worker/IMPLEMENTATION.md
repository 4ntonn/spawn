# Implementation record

## Throughput checkpoint

- Blocking first steps. Pin the official guard, wrapper, verifier, and toolchain contract. Publish the shared TypeScript types before the service body.
- Independent workstreams. The root agent owns the controller. The parent owns the contribution gateway. This worker owns the proof service and its client. The native agent owns Backrooms execution.
- Shared mutable state. Each implementation owns a separate Git worktree. The shared contract moves through a local commit before controller and gateway integration.
- Smallest safe decomposition. One owner keeps the worker journal, container lifecycle, and receipt contract consistent. Independent review remains a separate root integration gate.

## Feature playbook

1. `how` over the affected subsystem.
2. `architect` for parallel design exploration.
3. Write the throughput checkpoint as four todo items.
4. Delegate code-writing to a subagent using your configured feature model.
5. Verify on the matching surface.
6. Rebase into small, ordered commits. Stack follow-ups.
7. If the design is contested, `interrogate` before shipping.
8. Run **Opening a PR**.

The parent delegated this owned worktree after the protocol audit. All four agent slots were occupied during implementation. The worker owner compared the isolation designs in `DESIGN.md` and implemented this component directly. The native Backrooms agent independently reviewed the worker source. Its cancellation race, delayed-start race, and file-size-limit findings were fixed and covered by focused regression tests. That review establishes source-level evidence. PR publication, image provisioning, real checker qualification, and activation remain separate gates.

## Evidence

The protocol report and fingerprints were written before implementation. `source-pins.json` contains the portable immutable evidence. The shared contract and client were committed first as `0d6d7fd` and passed to the controller owner.

The local Python behavior suite passes 18 tests. The TypeScript client suite passes 10 tests. The backend type check reports only its existing `conversation-authority-model.test.ts` errors at 207 and 208, where `f.opened` has type `unknown`. It reports no worker errors. Reproduce current checks with the commands in `README.md`.

No Lean build, production container execution, desk assignment, contribution submission, or deployment ran during this implementation. The code retains a closed readiness gate until actual provisioning and qualification supply the missing evidence.

## Stop before dispatch admission

The controller can cancel with the exact original dispatch request even when recovery returned 404. The worker records that intent under the same SQLite admission transaction and immediately finalizes a never-started cancellation without running a proof. Delayed dispatch returns the cancelled original. Focused tests cover the admission interleaving, restart, identity conflicts, HTTP transport, and lost cancellation acknowledgments. Independent source review found no critical issue in this change.
