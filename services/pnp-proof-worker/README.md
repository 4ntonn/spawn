# PEqualNP proof worker

This service checks an exact Lean candidate against an immutable task manifest. It does not claim desk work, call a model, hold GitHub credentials, or submit a contribution. The Backrooms controller owns task authority and the contribution gateway owns publication.

The service uses Python 3.11 or newer and the standard library. Production execution requires a provisioned Linux rootless Docker host. [Provisioning](PROVISIONING.md) describes image preparation and qualification. [Design](DESIGN.md) explains the isolation and recovery choices.

## Implementation status

The journal, HTTP API, client, isolation launcher, and provisioning commands are implemented. Automated tests exercise explicit fixture execution and malformed verdict handling. They do not run Lean or establish that a production image has passed qualification. The service reports `ready: false` until its installed image, source pins, host limits, and a real accepted qualification receipt agree.

The current source profile is [`218e6c6a3be9786e97215d4786f82a34d4d4b36e`](https://github.com/open-goat/pequalnp-proofs/tree/218e6c6a3be9786e97215d4786f82a34d4d4b36e). `source-pins.json` records exact file hashes and immutable URLs. Lean is `leanprover/lean4:v4.36.0`. Mathlib is `fc4f59e577feb1a4956671bc04ac18aaaf8cd842`. The actual worker image digest comes from the operator's built image and its measured probe. No placeholder digest enables readiness.

This profile reviews `check-lean 4` and supports only ordinary `check` proofs. The
guard receives the assigned file and explicit `check` kind, including the current
rule confining helpers to the candidate's own namespace. Refutation and reduction
tasks require separate supported contracts before they can execute here.

Registration and startup compare all thirteen build and isolation control files
with `source_files` in the immutable worker profile. Existing profiles without
this complete map must be registered and qualified again. The upstream
`lake-locked.sh`, `locked-ns.sh`, `install-elan.sh`, and `memory-watch.sh` are
measured provenance. This worker uses its separately qualified `lake_locked.py`
launcher inside rootless Docker. Passing source-hash checks does not establish
successful isolation or Lean qualification.

## API

Every endpoint requires `Authorization: Bearer <configured service token>`. The HTTP service defaults to loopback. Its production endpoint sits behind authenticated HTTPS transport. The TypeScript client accepts a fixed HTTPS origin and refuses redirects.

| Method | Path                           | Result                                                                                   |
| ------ | ------------------------------ | ---------------------------------------------------------------------------------------- |
| `GET`  | `/v1/capabilities`             | Measured source and image evidence, host readiness, qualification, and limits            |
| `POST` | `/v1/checks`                   | Durable original snapshot, HTTP 202                                                      |
| `GET`  | `/v1/checks/:check_id`         | Current original snapshot and terminal receipt                                           |
| `GET`  | `/v1/operations/:operation_id` | Original snapshot, or HTTP 404 if no original exists                                     |
| `POST` | `/v1/checks/:check_id/cancel`  | Durable cancellation request. Body is `{}` or `{ "original": <exact dispatch request> }` |

The shared TypeScript definitions are in `spawn-backend/src/pnp/worker-contracts.ts`. `createPnpWorkerClient` in `worker-client.ts` implements `describe`, `dispatch`, `read`, `recover`, and `cancel`. Its configuration takes `baseUrl`, `bearerToken`, and optional `fetch`, `timeoutMs`, and `maxResponseBytes`. `allowLoopbackHttp` is an explicit local test option.

Dispatch takes `spawn.pnp.worker-check.v1` with `operation_id`, `manifest`, `manifest_sha256`, `candidate_source`, and `candidate_sha256`. The controller derives `scope` as the SHA256 of canonical `PnpScope` JSON. Initial work uses the desk assignment ID as `attempt_id`. Repair work uses the gateway's verification attempt ID. These values are identities, not authorization assertions by a browser.

The manifest pins the exact statement bytes, permitted imports, assigned file and module, trusted base commit, checker, verifier, guard, toolchain file, Lake configuration, dependency manifest, Mathlib commit, image, and command profile. It accepts only the path derived from the gap ID. The current command profile is `pequalnp-official-check-v1`.

All SHA256 values are unprefixed lowercase hexadecimal. Git revisions use 40 hexadecimal characters. Canonical JSON sorts object keys, preserves array order, uses UTF-8, and contains no whitespace. The protocol has no floating-point values.

```text
manifest_sha256 = SHA256(canonical(manifest))
intent_sha256 = SHA256(canonical({
  "schema": "spawn.pnp.worker-intent.v1",
  "manifest_sha256": manifest_sha256,
  "candidate_sha256": candidate_sha256
}))
check_id = intent_sha256
receipt_sha256 = SHA256(canonical(receipt without receipt_sha256))
```

The controller uses `pnp-check:<intent_sha256>` as its stable operation ID. An operation ID supports at most 256 characters. The worker never changes an operation's inputs. A different request under an existing operation returns HTTP 409 `operation_conflict`. The same immutable intent under another operation returns HTTP 409 `intent_already_bound` and names the original check.

## State and recovery

The durable states are `queued`, `running`, `cancel_requested`, `completed`, and `cancelled`. SQLite uses WAL, `synchronous=FULL`, unique operation and intent keys, and explicit write transactions. One service process holds the journal lock. One queue thread owns execution.

The worker persists the full original request before it acknowledges dispatch. A lost dispatch response is recovered through `/v1/operations/:operation_id`. A 404 permits the caller to resend the exact request under the same operation ID. The client does not automatically repeat a failed mutation.

Stop must call `cancel(checkId, original)` when dispatch admission is uncertain, including after a recovery 404. That cancellation atomically records the exact original intent before any delayed dispatch can admit it. A never-started original becomes terminal `cancelled` immediately without invoking the runner. Repeated cancellation and a delayed dispatch both return the same cancelled original. Conflicting keys, manifests, or check IDs are rejected. This metadata-only cancellation does not require worker readiness and does not execute a proof. If its acknowledgment is lost, the controller retains Stop cleanup and retries or recovers that same original before releasing the room.

Before a container starts, the worker persists `running` and the maximum execution deadline. A deterministic container name binds the check ID. After restart, the worker inspects that original container and collects its original result. A missing container after a recorded start produces a fault and does not trigger another execution. An unavailable container runtime leaves the original operation awaiting recovery and cancellation. It does not fabricate a terminal cancellation.

Cancellation persists before the queue acts and wins atomically at the terminal journal commit. Queued work terminates without execution. Running work terminates only after the runtime confirms removal of the original container. An uncertain start, delayed start, or failed removal blocks the next job. A completed receipt remains immutable. A service restart recovers a running container or its durable prepared result. The container also enforces its own timeout.

## Receipts and verdicts

Receipts bind the original operation, scope, attempt, manifest, candidate, statement, source pins, image, command, timestamps, resource limits, exit code, signal, and retained output hashes. `execution` distinguishes `isolated-official` from `fixture`.

| Verdict     | Meaning                                                                                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `accepted`  | The unchanged official checker exited 0, ended with `ACCEPTED (check)`, emitted exactly one valid dependency manifest, and protected inputs stayed unchanged |
| `rejected`  | The official checker exited 1 and ended with `REJECTED`                                                                                                      |
| `refused`   | The unchanged official guard exited 1 with its `REFUSED:` result before compilation                                                                          |
| `fault`     | The worker could not establish a proof verdict, including resource exhaustion, timeout, exit 137, missing output, or changed protected inputs                |
| `cancelled` | The original operation stopped after a persisted cancellation request                                                                                        |

Exit 0 alone never implies acceptance. Exit 137 never implies mathematical rejection or establishes OOM on its own. Guard refusal remains distinct from a failed proof. Human merger review is separate from the proof verdict. The public checker has no `needs_review` result.

The contribution gateway privately reads the worker receipt. An accepted caller flag or caller-supplied receipt is insufficient. The gateway compares every task and source binding, requires `completed`, `accepted`, `isolated-official`, unchanged inputs, a valid official manifest, and complete output. The TypeScript client verifies canonical receipt hashes and the fixed command layout.

## Limits and files

The default profile reserves two CPUs, 6.5 GiB of memory, 12 GiB of additional swap, and 256 processes. The host must expose enforceable cgroup v2 limits, seccomp, and rootless Docker. The service measures these capabilities. It refuses readiness when the requested swap is absent or the memory cap leaves less than 1.5 GiB for the host.

The queue expires after 300 seconds and holds at most eight pending checks. A job has an overall 45-minute execution deadline, including trusted preparation. The official checker receives `min(1200 + 240 × outside_dependency_count, 2700)` seconds and a 30-second kill grace, subject to the overall job deadline. The receipt records the exact `timeout` command. This worker's total job bound is tighter than the upstream workflow's separate preparation allowance.

Candidate source is limited to 512 KiB. Statement source is limited to 256 KiB. Dispatch HTTP requests are limited to 4 MiB. Cancellation permits the additional 13 bytes of its canonical original-request envelope. Aggregate retained proof output is limited to 16 MiB by default. The container has a 4 GiB workspace and 512 MiB temporary directory, both in bounded tmpfs mounts. Exceeding any execution or output bound produces a fault.

Each job retains its request and output below the private state directory. `jobs/<check_id>/output/receipt.stdout.bin` and `receipt.stderr.bin` match receipt hashes. The runtime also retains official checker output and protected build logs. Jobs that never start have empty output hashes. Completed journal rows and receipt output remain available for recovery. Storage retention is an operator archive policy, not automatic deletion in the proof path.

## Verification

The following commands run local behavior checks without Lean, Docker execution, task claims, or external writes.

```sh
python3 -m unittest discover -s services/pnp-proof-worker/tests -v
./node_modules/.bin/vitest run tests/pnp-worker-client.test.ts
```

The Python suite starts a real loopback HTTP fixture service and exercises durable replay, interrupted work, cancellation, input validation, artifact bounds, and refusal of counterfeit acceptance. The TypeScript suite exercises authenticated fixed-origin requests, lost acknowledgements, response bounds, exact bindings, and receipt validation. A fixture always reports `ready: false` and cannot create a usable accepted receipt or qualification.
