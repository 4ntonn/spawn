# Capacity and performance harness (local reference)

This is the first part of [issue #69](https://github.com/Spawn-Backrooms/spawn/issues/69). It is a portable harness over the real capacity limiter, worker and storage of the [offline workbench](offline-workbench.md), and over the local research capacity index (`research-local-capacity.mjs`). Every workload runs the published journal, transport and worker code against new disposable SQLite files through the existing fixture host. Nothing is mocked, and no network, model, credential or production host is used.

It measures one local process on one machine. Do not use its numbers as a production SLO, a hosted capacity figure, or evidence of native or provider behaviour.

## Two parts

| Part | Command | Runs in CI | Asserts timing |
| --- | --- | --- | --- |
| Functional invariants | `npm run check` (`spawn-backend/tests/capacity-harness-invariants.test.ts`) | yes | never |
| Timed perf run | `npm run perf:capacity` from `protocol/`, or `node protocol/workbench/capacity-perf.mjs` | no, opt-in only | never; it reports |

The invariant tests check:

- the limiter refuses over-admission without losing or changing admitted originals;
- an exact replay at the limit takes no slot;
- only final evidence (an applied receipt, an unissued cancellation, or a sealed no-effect) releases a slot, and an issued cancellation stays charged;
- one project's limit neither uses nor frees another project's slot;
- the worker serves backlogged projects one original per round.

They also run the harness itself with a tiny manifest. That run requires every functional check to pass and two runs to produce the same functional digest. The whole file takes well under a second.

## Run the perf harness

Use Node.js 24 or newer (built-in `node:sqlite`). No `npm install` is needed for the harness itself.

```sh
cd protocol
npm run perf:capacity                 # default manifest, Markdown summary
node workbench/capacity-perf.mjs --json > capacity-report.json
node workbench/capacity-perf.mjs --samples 50 --histories 0,512,1536 \
  --research-rows 0,4096 --competing 24,8,4 --capacity 32
```

The process exits non-zero only when a functional check fails. A slow run is still a passing run. With the default manifest, the run takes a few seconds on a current laptop.

### Manifest

| Field | Default | Meaning and bounds |
| --- | --- | --- |
| `samples` | 200 | Timed operations per workload (1 to 512). Restart and cold-open runs cap at 50 rounds; the research round trip caps at 511 because of the transport's retained outbox limit (512). |
| `capacity` | 64 | Per-project conversation limit for the fixture host (1 to 512, the journal maximum). |
| `histories` | 0, 256, 1024, 1792 | Ascending retained-history checkpoints for the source store. Each must leave room for its probes under the 2048-row retention limit. |
| `researchRows` | 0, 512, 4096, 16384 | Retained rows in a separate store used for the research capacity index. |
| `competing` | a=48, b=16, c=8 | Backlogs of three projects that share one worker. A must be the largest. A is filled to its limit. |

## Workloads

| Workload | What runs | Functional result checked |
| --- | --- | --- |
| `cold_open` | Bootstraps three workspace stores and the control store, then reopens them | — |
| `append_receive_ack` | Conversation: enqueue → claim → assert lease → recipient receive → settle. Research: transport append → claim → receive → settle. | All applied; no remaining charge |
| `exact_replay` | Replays `enqueue` and recipient `receive` of admitted originals | Same original id, no new rows |
| `authority_refusal` | Wrong subject kind, a forged grant, and a wrong sender at the recipient | `OFFLINE_NOT_AUTHORIZED`; no rows created |
| `retained_scan` | Conversation history grows to each checkpoint: `counts()`, worker snapshot, an admission round trip, and reopen. The research capacity index is backfilled in 64-row pages over the real transport schema. | Retained counts; the index charges every unproven original exactly once, including during backfill, up to its 2048 reserve |
| `cancellation` | Cancel before a claim, cancel after a claim, then sealed no-effect recovery | Before a claim the slot is released; after a claim it stays charged until sealed |
| `restart_recovery` | Lost acknowledgement, restart, then exact reconcile | The same original is applied; no remaining charge |
| `competing_projects` | Three projects with unequal backlogs share one bounded worker | Limiter isolation; one original per backlogged project per round; Jain index and maximum per-round lag |

## Report

The report includes:

- p50, p95 and p99 latency per operation. p95 is reported only from 20 samples and p99 only from 100; with fewer samples the value is `null`.
- Process RSS and heap deltas, and the peak process RSS.
- Database growth: page bytes and bytes per retained original, and file bytes for the main database and for the WAL/SHM files.
- Queue fairness: rounds to drain, Jain's index over the shared window, and the maximum per-round lag.

The `environment` block records:

- the Node, V8 and SQLite versions;
- the platform and architecture, the number of logical CPUs, and total memory;
- the store pragmas (WAL, `synchronous=FULL`, a 5 s busy timeout);
- the temp filesystem's `statfs` type and block size.

The OS page cache is not dropped, so "cold open" means new handles and a new host, not a cold disk. The report contains no hostname, user name, CPU model or absolute path.

`functional_sha256` hashes only the functional results. The same manifest gives the same digest on any machine, even when timings differ. Compare it across runs before you compare their latency.

## Comparing a change

There is no committed baseline and no gate. To compare a candidate:

1. Run the baseline and the candidate alternately with the same manifest, on the same machine, several times each.
2. Check that the functional digests match.
3. Compare the latency distributions.

Choose thresholds only after you have measured a baseline for the workload you care about.

## A change measured with it

The first run of this harness showed that `counts()` and the worker's fair selection read every retained row of the conversation outbox, so an admission round trip slowed down as resolved history accumulated. The journal now keeps two partial indexes over unresolved originals only (`offline_conversation_unresolved_v1` and `offline_conversation_unresolved_thread_v1`), and admission, `claim` and `nextObservation` read those instead of the retained packet rows. The `retained` count is still exact: it is a bare `count(*)` that SQLite takes from the primary-key index, over at most `retention` entries. The counts, the limit and the service order are unchanged, and `functional_sha256` is the same before and after. `spawn-backend/tests/offline-conversation-admission-cost.test.ts` asserts the counts, the order and the query plans, with no timing value. An existing store gains the indexes the next time it is opened.

The research queue's own count and selection over `research_outbox_v1` are not changed.

## Not covered yet

The following remain open in #69:

- an interleaved baseline/candidate runner;
- lease renewal and expiry races across processes;
- worker shutdown under load;
- research `local-owner-terminal-expiry` admission through the workbench;
- cross-workspace exchange;
- resource limits (CPU, memory, file size) applied to the process;
- including the harness in the `bundle.mjs` export.
