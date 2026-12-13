// Opt-in local perf run of the capacity harness. Not part of CI or
// `npm run check`; timing results never gate anything. Exits non-zero only
// when a functional invariant check fails.
//
//   node protocol/workbench/capacity-perf.mjs [--samples N] [--capacity N]
//     [--histories a,b,...] [--research-rows a,b,...] [--competing a,b,c] [--json]
import { DEFAULT_MANIFEST, runCapacityHarness } from './capacity-harness.mjs';

const usage = 'Usage: node protocol/workbench/capacity-perf.mjs [--samples N] [--capacity N] [--histories a,b,...] [--research-rows a,b,...] [--competing a,b,c] [--json]';
const args = process.argv.slice(2), manifest = {};
let json = false;
const number = raw => {
  if (!/^(0|[1-9][0-9]*)$/.test(raw ?? '')) throw Error(usage);
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw Error(usage);
  return n;
};
const numbers = raw => { if (typeof raw !== 'string') throw Error(usage); return raw.split(',').map(number); };
const seen = new Set();
for (let i = 0; i < args.length; i++) {
  const flag = args[i];
  // A repeated flag silently overrode the earlier value, so the report's
  // manifest could describe a different run than the one asked for first;
  // workbench/check.mjs already refuses repeated flags the same way.
  if (seen.has(flag)) throw Error(usage);
  seen.add(flag);
  if (flag === '--json') json = true;
  else if (flag === '--samples') manifest.samples = number(args[++i]);
  else if (flag === '--capacity') manifest.capacity = number(args[++i]);
  else if (flag === '--histories') manifest.histories = numbers(args[++i]);
  else if (flag === '--research-rows') manifest.researchRows = numbers(args[++i]);
  else if (flag === '--competing') {
    const vals = numbers(args[++i]);
    if (vals.length !== 3) throw Error(usage);
    const [a, b, c] = vals;
    manifest.competing = { a, b, c };
  }
  else throw Error(usage);
}

const report = runCapacityHarness({ ...DEFAULT_MANIFEST, ...manifest });
if (json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const e = report.environment, cell = x => (x === null ? '-' : String(x));
  const line = (name, s) => `| ${name} | ${s.n} | ${cell(s.p50)} | ${cell(s.p95)} | ${cell(s.p99)} | ${cell(s.max)} |`;
  const w = report.workloads, out = [];
  out.push(`# ${report.version}`, '', report.scope, '');
  out.push(`Node ${e.node}, SQLite ${e.sqlite}, ${e.platform}/${e.arch}, ${e.logical_cpus} logical CPUs, ${e.memory_gib} GiB; filesystem ${e.filesystem.location} (statfs ${e.filesystem.statfs_type}, block ${e.filesystem.block_size}); stores WAL + synchronous=FULL.`);
  out.push(e.cache, '', `Manifest: ${JSON.stringify(report.manifest)}`, '');
  out.push('| workload | n | p50 ms | p95 ms | p99 ms | max ms |', '| --- | --- | --- | --- | --- | --- |');
  out.push(line('cold open: bootstrap 3 stores + control', w.cold_open.bootstrap), line('cold open: reopen empty', w.cold_open.reopen_empty));
  out.push(line('append/receive/ack: conversation', w.append_receive_ack.conversation), line('append/receive/ack: research', w.append_receive_ack.research));
  out.push(line('exact replay: enqueue', w.exact_replay.enqueue_replay), line('exact replay: receive', w.exact_replay.receive_replay));
  out.push(line('authority refusal: wrong subject', w.authority_refusal.enqueue_wrong_subject), line('authority refusal: forged grant', w.authority_refusal.enqueue_forged_grant), line('authority refusal: wrong sender', w.authority_refusal.receive_wrong_sender));
  out.push(line('cancel before claim', w.cancellation.before_claim), line('cancel after claim', w.cancellation.after_claim), line('sealed no-effect recovery', w.cancellation.sealed_recovery));
  out.push(line('restart: reopen with retained stores', w.restart_recovery.reopen), line('restart: lost-ack reconcile', w.restart_recovery.reconcile));
  out.push(line('competing projects: worker round', w.competing_projects.tick), '');
  out.push('Retained conversation history (source store):', '', '| retained | counts() p50 | admission round trip p50/p95 | reopen ms | db page bytes | bytes/retained |', '| --- | --- | --- | --- | --- | --- |');
  for (const c of w.retained_scan.conversation)
    out.push(`| ${c.retained_before} | ${cell(c.counts.p50)} | ${cell(c.append_receive_ack.p50)} / ${cell(c.append_receive_ack.p95)} | ${c.reopen_ms} | ${c.db_page_bytes} | ${c.retained_after ? Math.round(c.db_page_bytes / c.retained_after) : '-'} |`);
  out.push('', 'Local research capacity index (real transport schema):', '', '| rows | backfill pages | page p50/p95 | count during backfill p50 | count complete p50 | counted |', '| --- | --- | --- | --- | --- | --- |');
  for (const r of w.retained_scan.research_local_capacity)
    out.push(`| ${r.rows} | ${r.backfill_pages} | ${cell(r.backfill_page.p50)} / ${cell(r.backfill_page.p95)} | ${cell(r.count_during_backfill.p50)} | ${cell(r.count_complete.p50)} | ${r.functional.count} |`);
  const f = w.competing_projects.functional;
  out.push('', `Queue fairness: backlog ${JSON.stringify(f.backlog)}, rounds to drain ${JSON.stringify(f.rounds_to_drain)}, Jain index over the shared window ${f.shared_window_jain}, max per-round lag ${f.max_round_lag}.`);
  out.push(`Memory: process max RSS ${Math.round(report.process.max_rss_bytes / 2 ** 20)} MiB.`, '');
  out.push('Functional checks:', ...Object.entries(report.checks).map(([k, v]) => `- ${v ? 'PASS' : 'FAIL'} ${k}`), '', `functional_sha256 ${report.functional_sha256}`);
  console.log(out.join('\n'));
}
if (Object.values(report.checks).some(ok => !ok)) process.exitCode = 1;
