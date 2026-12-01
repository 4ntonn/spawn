# Proof execution and original-operation recovery

The worker has two trust boundaries. The controller supplies an authorized, immutable manifest through a private authenticated API. The worker executes the candidate as untrusted code. A Lean compilation can run code, so file linting alone does not protect the checker.

## Execution identity

The chosen design uses a rootless container with two identities inside its user namespace. The trusted Python controller and official checker use namespace UID 0. Each Lake build uses UID 65532, an empty environment, no supplementary groups, no capabilities, and no ability to gain privileges. The proof compiler cannot signal the checker, alter its memory, write its result files, or modify source and toolchain inputs.

The outer container has no network, credentials, host Docker socket, or arbitrary host mounts. Its root filesystem is read-only. Its temporary filesystem, workspace, process count, CPU allocation, memory, swap, output, and wall time have explicit bounds. Only this job's input and protected output directories are bind-mounted.

| Alternative | Decision |
| --- | --- |
| Run the official checker and compiler as one untrusted UID | Rejected because hostile compilation could alter the process that decides the verdict |
| Use separate compiler and verifier containers | Viable, but requires another durable artifact handoff and a replacement implementation of the official wrapper's build sequence |
| Use separate UIDs inside a rootless container | Chosen because it preserves the official wrapper and its compiler-versus-verifier boundary within one bounded operation |

The implementation keeps upstream `tools/check-lean.mjs`, `CheckLemma.lean`, the guard, and all pins byte-identical. `lake_locked.py` supplies the platform-specific launcher that the official wrapper already accepts through `PEQUALNP_REAL_LAKE`. The launcher drops compiler privileges instead of using the upstream runner's `sudo unshare` command. The outer network namespace supplies the no-network boundary.

## Import closure and preparation

The official import guard validates the candidate and walks every listed project import. The official closure guard identifies trusted base modules and outside-written dependencies. It refuses missing, linked, oversized, self-referential, or forbidden source dependencies according to the pinned guard.

The image contains a prewarmed pinned toolchain and library cache. During each job, the worker removes all outside source files before preparing the verifier, Mathlib metadata, definitions, and allowed base closure. An unexpected outside directory or artifact makes preparation fail. The worker restores the outside sources only after trusted preparation finishes. It places the candidate after that phase.

The worker makes source, configuration, libraries, and verifier artifacts immutable to UID 65532. The compiler can write only its outside build directories and bounded temporary files. Every build ends by killing and checking for remaining compiler processes before the trusted verifier reads compiled output.

The runtime hashes protected inputs before and after the official checker. It parses only the official checker's captured stdout for proof verdicts. Build output enters protected logs and cannot become a service verdict by printing a line. Acceptance also requires the dependency manifest, exact command, clean exit, and unchanged inputs.

The verifier enables persistent initialization for the trusted statement environment. Its candidate import omits `loadExts`. In the pinned [Lean 4.36.0 import implementation](https://github.com/leanprover/lean4/blob/v4.36.0/src/Lean/Environment.lean), `importModules` defaults `loadExts` to false, and persistent initializers run only when that flag is true. Candidate initialization therefore does not inherit the trusted statement import's setting. This boundary depends on the exact pinned Lean and verifier sources.

## Durable operations

The SQLite row is the operation's source of truth. The worker writes the full original request and intent before it returns HTTP 202. Unique keys protect both the caller's operation ID and the immutable intent. A changed retry is a conflict, not new work.

Before container creation, the worker records a running state and deadline. The container name derives from the intent. Restart recovery addresses that name and exact image, labels, and resource settings. It never launches a replacement for a job already marked started. If the runtime cannot establish the original container's state, cancellation remains pending until recovery can confirm termination.

The worker fsyncs receipt output and stores a prepared result before removing the original container. It commits a terminal receipt only after removal is confirmed. If removal fails or has an unknown outcome, the original remains pending and blocks the next job. Restart recovery retries that removal and uses the prepared original result. Cancellation overrides the receipt and recomputes its hash inside the final SQLite transaction.

## Readiness and qualification

Configuration alone does not establish readiness. The worker inspects the installed image and actual Docker capabilities, probes source and toolchain hashes inside that image, and requires a qualification receipt for the full profile digest. The image digest binds all executable components and the prewarmed cache. Source hashes also make protocol changes visible without relying on the unchanged `check-lean 3` label.

The fixture transport has no official execution capability. It cannot issue an accepted receipt or write a qualification record. This prevents application tests from satisfying a production activation gate.

The implementation tests do not qualify a Linux image. Provisioning and a real accepted check remain required on the deployment host. The worker's private service credential authorizes internal job operations. Owner, project, room, task lease, branch, pull request, and final publication authority remain in the controller and gateway.
