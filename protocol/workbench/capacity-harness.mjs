// Portable capacity and performance harness over the offline workbench
// (fixture host, file-backed SQLite stores) and the local research capacity
// index. Every workload runs the real journal, transport, limiter and worker
// code against new disposable databases. Timings vary between machines and
// runs; the functional results (admissions, refusals, dispositions, counts and
// worker service order) do not, and their digest is reported separately.
//
// This is a local reference measurement only. It does not establish a
// production SLO, a hosted capacity figure or native/provider behaviour.
import { mkdtempSync, readdirSync, rmSync, statSync, statfsSync } from 'node:fs';
import { availableParallelism, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { A, B, C, openFixtureWorkbench } from './fixture-host.mjs';
import { ResearchThreadTransport } from '../spawn-backend/src/core/research-thread-transport.mjs';
import { localResearchCapacity, prepareLocalResearchCapacity } from '../spawn-backend/src/core/research-local-capacity.mjs';

export const HARNESS_VERSION = 'spawn.capacity-harness.v1';

/** Default opt-in perf manifest. CI uses a much smaller one (see tests). */
export const DEFAULT_MANIFEST = Object.freeze({
  samples: 200,
  capacity: 64,
  histories: Object.freeze([0, 256, 1024, 1792]),
  researchRows: Object.freeze([0, 512, 4096, 16384]),
  competing: Object.freeze({ a: 48, b: 16, c: 8 }),
});

// Conversation journal hard limits (offline-conversation.mjs) and the
// research transport's retained outbox limit (research-thread-transport.mjs).
const MAX_CAPACITY = 512, RETENTION = 2048, RESEARCH_MAX_MESSAGES = 512, RESEARCH_MAX_COUNT = 2048;

const round = x => Math.round(x * 1000) / 1000;
function time(fn) {
  const start = process.hrtime.bigint();
  const value = fn();
  return { ms: Number(process.hrtime.bigint() - start) / 1e6, value };
}

/** Nearest-rank percentiles. A tail percentile is only reported when the
 * sample can support it (p95 needs 20 samples, p99 needs 100). */
export function summarize(samples) {
  const s = samples.filter(Number.isFinite).sort((a, b) => a - b), n = s.length;
  const rank = p => s[Math.min(n - 1, Math.max(0, Math.ceil(p * n) - 1))];
  if (!n) return { n: 0, unit: 'ms', min: null, p50: null, p95: null, p99: null, max: null, mean: null };
  return {
    n, unit: 'ms', min: round(s[0]), p50: round(rank(0.5)),
    p95: n >= 20 ? round(rank(0.95)) : null, p99: n >= 100 ? round(rank(0.99)) : null,
    max: round(s[n - 1]), mean: round(s.reduce((x, y) => x + y, 0) / n),
  };
}

/** Jain's fairness index over per-project service counts (1 = equal). */
export function jain(values) {
  const sum = values.reduce((x, y) => x + y, 0), squares = values.reduce((x, y) => x + y * y, 0);
  return values.length && squares ? round((sum * sum) / (values.length * squares)) : 1;
}

function dirBytes(dir) {
  let files = 0, wal = 0;
  for (const name of readdirSync(dir)) {
    const size = statSync(join(dir, name)).size;
    if (name.endsWith('-wal') || name.endsWith('-shm')) wal += size; else files += size;
  }
  return { db_bytes: files, wal_shm_bytes: wal };
}
function pageBytes(db) {
  return db.prepare('PRAGMA page_count').get().page_count * db.prepare('PRAGMA page_size').get().page_size;
}
const memory = () => { const m = process.memoryUsage(); return { rss: m.rss, heap_used: m.heapUsed }; };
const memoryDelta = (before, after) => ({ rss_bytes: after.rss - before.rss, heap_used_bytes: after.heap_used - before.heap_used });
function codeOf(fn) { try { fn(); return 'ACCEPTED'; } catch (error) { return error?.message ?? String(error); } }

/** Generic, host-neutral conditions. No hostname, user, path or CPU model. */
export function environment() {
  const probe = new DatabaseSync(':memory:');
  let sqlite;
  try { sqlite = probe.prepare('SELECT sqlite_version() AS v').get().v; } finally { probe.close(); }
  let filesystem;
  try {
    const fs = statfsSync(tmpdir());
    filesystem = { location: 'os.tmpdir()', statfs_type: '0x' + Number(fs.type).toString(16), block_size: Number(fs.bsize) };
  } catch {
    filesystem = { location: 'os.tmpdir()', statfs_type: 'unavailable', block_size: null };
  }
  return {
    node: process.version, v8: process.versions.v8, sqlite, platform: process.platform, arch: process.arch,
    logical_cpus: availableParallelism(), memory_gib: Math.round(totalmem() / 2 ** 30),
    store_pragmas: { journal_mode: 'wal', synchronous: 'full', busy_timeout_ms: 5000 },
    filesystem,
    cache: 'OS page cache is not dropped. cold-open means new SQLite handles and a new process-local host, not a cold disk cache.',
  };
}

function withHost(options, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'spawn-capacity-harness-'));
  let host;
  try {
    host = openFixtureWorkbench(dir, options);
    return fn(host, dir);
  } finally {
    host?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** One complete conversation original: append at the source, receive at the
 * recipient's independent store, acknowledge back to the source. */
function conversationRoundTrip(host, source, target, key, thread = 'harness') {
  const journal = host.ws(source).conversation;
  const binding = journal.enqueue(host.msg(source, target, key, thread), host.who(source).user);
  const lease = journal.claim(host.who(source).service);
  if (!lease || lease.packet.reference.original_id !== binding.original_id) throw Error('HARNESS_QUEUE_NOT_EMPTY');
  journal.assertLease(lease, host.who(source).service);
  const observation = host.ws(target).conversation.receive(lease.packet, host.who(source).service);
  return { binding, lease, observation, settled: journal.settle(binding.original_id, observation, host.who(target).service) };
}

function researchRoundTrip(host, source, target, thread) {
  const queue = host.ws(source).research;
  const receipt = queue.transport.append(host.research(source, target, thread), host.who(source).user);
  const lease = queue.claim(host.who(source).service);
  if (!lease || lease.packet.delivery_id !== receipt.delivery_id) throw Error('HARNESS_QUEUE_NOT_EMPTY');
  queue.assertLease(lease, host.who(source).service);
  const p = lease.packet;
  const ack = host.ws(target).research.transport.receive(p, host.who(source).service);
  const ref = { delivery_id: p.delivery_id, envelope_sha256: p.envelope_sha256, coordinator: p.coordinator, target: p.envelope.target };
  return { receipt, status: queue.settle(ref, { ...ack, status: 'APPLIED', receipt: ack }, host.who(target).service) };
}

function coldOpen(m) {
  const bootstrap = [], reopen = [];
  const rounds = Math.max(1, Math.min(m.samples, 50));
  for (let i = 0; i < rounds; i++) {
    const dir = mkdtempSync(join(tmpdir(), 'spawn-capacity-harness-'));
    let host;
    try {
      const t = time(() => openFixtureWorkbench(dir, { capacity: m.capacity }));
      host = t.value; bootstrap.push(t.ms);
      reopen.push(time(() => host.reopen()).ms);
    } finally { host?.close(); rmSync(dir, { recursive: true, force: true }); }
  }
  return { bootstrap: summarize(bootstrap), reopen_empty: summarize(reopen), functional: { rounds } };
}

function appendReceiveAck(m) {
  return withHost({ capacity: m.capacity }, (host, dir) => {
    const before = memory(), conversation = [], research = [], statuses = {};
    for (let i = 0; i < m.samples; i++) {
      const t = time(() => conversationRoundTrip(host, A, B, 'ack-' + i));
      conversation.push(t.ms); statuses[t.value.settled.status] = (statuses[t.value.settled.status] ?? 0) + 1;
    }
    const researchSamples = Math.min(m.samples, RESEARCH_MAX_MESSAGES - 1), researchStatuses = {};
    for (let i = 0; i < researchSamples; i++) {
      const t = time(() => researchRoundTrip(host, A, C, 'ack-research-' + i));
      research.push(t.ms); researchStatuses[t.value.status] = (researchStatuses[t.value.status] ?? 0) + 1;
    }
    const counts = host.ws(A).conversation.counts();
    return {
      conversation: summarize(conversation), research: summarize(research),
      memory: memoryDelta(before, memory()), storage: dirBytes(dir),
      functional: { conversation: statuses, research: researchStatuses, retained: counts.retained, charged: counts.charged, research_retained: host.ws(A).research.counts().retained },
    };
  });
}

function exactReplay(m) {
  return withHost({ capacity: m.capacity }, host => {
    const originals = [];
    const n = Math.min(m.samples, m.capacity);
    for (let i = 0; i < n; i++) {
      const request = host.msg(A, B, 'replay-' + i, 'replay');
      const { binding, lease } = conversationRoundTrip(host, A, B, 'replay-' + i, 'replay');
      originals.push({ request, binding, lease });
    }
    const a = host.ws(A).conversation, b = host.ws(B).conversation;
    const retained = a.counts().retained, inbox = b.store.db.prepare('SELECT count(*) n FROM offline_conversation_inbox_v1').get().n;
    const enqueueReplay = [], receiveReplay = [];
    let same = 0;
    for (const { request, binding, lease } of originals) {
      const t = time(() => a.enqueue(request, host.who(A).user));
      enqueueReplay.push(t.ms);
      const r = time(() => b.receive(lease.packet, host.who(A).service));
      receiveReplay.push(r.ms);
      if (t.value.original_id === binding.original_id && r.value.status === 'APPLIED') same++;
    }
    const after = { retained: a.counts().retained, inbox: b.store.db.prepare('SELECT count(*) n FROM offline_conversation_inbox_v1').get().n };
    return {
      enqueue_replay: summarize(enqueueReplay), receive_replay: summarize(receiveReplay),
      functional: { originals: n, same_binding: same, rows_added: after.retained - retained + after.inbox - inbox },
    };
  });
}

function authorityRefusal(m) {
  return withHost({ capacity: m.capacity }, host => {
    const a = host.ws(A).conversation, b = host.ws(B).conversation;
    const wrongSubject = [], forgedGrant = [], wrongSender = [], codes = {};
    const note = c => { codes[c] = (codes[c] ?? 0) + 1; };
    // A legitimately issued packet, used for recipient-side refusals.
    const issued = a.enqueue(host.msg(A, B, 'refusal-parent', 'refusal'), host.who(A).user);
    const lease = a.claim(host.who(A).service);
    for (let i = 0; i < m.samples; i++) {
      let t = time(() => codeOf(() => a.enqueue(host.msg(A, B, 'refused-' + i, 'refusal'), host.who(A).service)));
      wrongSubject.push(t.ms); note(t.value);
      const forged = host.msg(A, B, 'forged-' + i, 'refusal');
      forged.grant = { ...forged.grant, ref: 'sha256:' + '0'.repeat(64) };
      t = time(() => codeOf(() => a.enqueue(forged, host.who(A).user)));
      forgedGrant.push(t.ms); note(t.value);
      t = time(() => codeOf(() => b.receive(lease.packet, host.who(C).service)));
      wrongSender.push(t.ms); note(t.value);
    }
    const inbox = b.store.db.prepare('SELECT count(*) n FROM offline_conversation_inbox_v1').get().n;
    return {
      enqueue_wrong_subject: summarize(wrongSubject), enqueue_forged_grant: summarize(forgedGrant), receive_wrong_sender: summarize(wrongSender),
      functional: { codes, retained: a.counts().retained, charged: a.counts().charged, recipient_rows: inbox, issued: issued.original_id === lease.packet.reference.original_id },
    };
  });
}

/** Retained conversation history grows to each checkpoint; admission still
 * counts the whole retained outbox, so its latency is measured at each size. */
function retainedScan(m) {
  const conversation = withHost({ capacity: m.capacity }, (host, dir) => {
    const a = () => host.ws(A).conversation, checkpoints = [];
    const per = Math.max(1, Math.min(m.samples, 100));
    let made = 0;
    for (const target of m.histories) {
      if (target + per > RETENTION) throw Error('HARNESS_HISTORY_LIMIT');
      while (a().counts().retained < target) conversationRoundTrip(host, A, B, 'history-' + made++, 'history-' + (made % 16));
      const retained = a().counts().retained, before = memory();
      const counts = [], admission = [], snapshot = [];
      for (let i = 0; i < per; i++) counts.push(time(() => a().counts()).ms);
      for (let i = 0; i < Math.min(per, 20); i++) snapshot.push(time(() => host.worker.snapshot()).ms);
      for (let i = 0; i < per; i++) admission.push(time(() => conversationRoundTrip(host, A, B, 'history-' + made++, 'probe')).ms);
      const reopen = time(() => host.reopen()).ms;
      checkpoints.push({
        retained_before: retained, retained_after: host.ws(A).conversation.counts().retained,
        counts: summarize(counts), worker_snapshot: summarize(snapshot), append_receive_ack: summarize(admission), reopen_ms: round(reopen),
        db_page_bytes: pageBytes(host.ws(A).store.db), storage: dirBytes(dir), memory: memoryDelta(before, memory()),
      });
    }
    return checkpoints;
  });
  const research = m.researchRows.map(rows => researchCapacityScan(rows));
  return { conversation, research_local_capacity: research };
}

/** The local research capacity index over the real transport schema. Rows
 * are synthetic retained originals with no terminal proof, so every row stays
 * charged; admission only needs counts through the largest reserve. */
function researchCapacityScan(rows) {
  const dir = mkdtempSync(join(tmpdir(), 'spawn-capacity-harness-'));
  const db = new DatabaseSync(join(dir, 'research.sqlite'));
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    const sql = { exec: (q, ...p) => db.prepare(q).all(...p) };
    const scope = { project_ref: 'project-a', room_ref: 'room-a' }, ns = JSON.stringify([scope.project_ref, scope.room_ref]);
    // Constructing the transport creates its authoritative tables.
    new ResearchThreadTransport(sql, fn => fn(), scope, {}, x => x, () => false, () => 1000, 'local-owner-terminal-expiry');
    const insert = db.prepare('INSERT INTO research_outbox_v1(ns,id,original,thread,seq,message,target,packet,state,attempts,max_attempts,due) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
    db.exec('BEGIN');
    for (let i = 0; i < rows; i++) {
      const id = 'delivery-' + String(i).padStart(8, '0'), thread = 'thread-' + i;
      insert.run(ns, id, 'original-' + i, thread, 1, 'message-' + i, JSON.stringify(['project-b', 'room-b']),
        JSON.stringify({ delivery_id: id, envelope: { thread_id: thread, expires_at_ms: 2000 } }), 'delivered', 1, 5, 0);
    }
    db.exec('COMMIT');
    const pages = [], countsDuring = [];
    let complete = false, guard = 0, conservative = true;
    const expected = Math.min(rows, RESEARCH_MAX_COUNT);
    while (!complete) {
      if (guard++ > rows + 2) throw Error('HARNESS_BACKFILL_STUCK');
      pages.push(time(() => { db.exec('BEGIN IMMEDIATE'); try { prepareLocalResearchCapacity(sql, [['outbox', ns]]); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; } }).ms);
      complete = db.prepare('SELECT complete FROM research_capacity_cursor_v1 WHERE kind=? AND ns=?').get('outbox', ns).complete === 1;
      const t = time(() => localResearchCapacity(sql, 'outbox', ns, 1000));
      countsDuring.push(t.ms);
      if (t.value !== expected) conservative = false;
    }
    const finalCount = [];
    for (let i = 0; i < 50; i++) finalCount.push(time(() => localResearchCapacity(sql, 'outbox', ns, 1000)).ms);
    return {
      rows, backfill_pages: pages.length, backfill_page: summarize(pages), count_during_backfill: summarize(countsDuring), count_complete: summarize(finalCount),
      db_page_bytes: pageBytes(db),
      functional: { expected_count: expected, count: localResearchCapacity(sql, 'outbox', ns, 1000), conservative_during_backfill: conservative },
    };
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function cancellation(m) {
  return withHost({ capacity: m.capacity }, host => {
    const a = host.ws(A).conversation, user = host.who(A).user, service = host.who(A).service;
    const beforeClaim = [], afterClaim = [], sealRecovery = [], outcomes = {};
    const note = (k, v) => { outcomes[k + ':' + v] = (outcomes[k + ':' + v] ?? 0) + 1; };
    let chargedHeld = true;
    for (let i = 0; i < m.samples; i++) {
      const queued = a.enqueue(host.msg(A, B, 'cancel-queued-' + i, 'cancel'), user);
      let t = time(() => a.cancel(queued.original_id, user));
      beforeClaim.push(t.ms); note('before_claim', t.value.status);
      const issued = a.enqueue(host.msg(A, B, 'cancel-issued-' + i, 'cancel'), user);
      a.claim(service);
      const charged = a.counts().charged;
      t = time(() => a.cancel(issued.original_id, user));
      afterClaim.push(t.ms); note('after_claim', t.value.status);
      if (a.counts().charged !== charged) chargedHeld = false;
      t = time(() => host.worker.reconcileConversation(A, issued.original_id, user, 'seal_if_uncommitted', host.who(B).seal));
      sealRecovery.push(t.ms); note('seal_recovery', t.value.status);
    }
    return {
      before_claim: summarize(beforeClaim), after_claim: summarize(afterClaim), sealed_recovery: summarize(sealRecovery),
      functional: { outcomes, issued_cancel_stays_charged: chargedHeld, charged_after: a.counts().charged, retained: a.counts().retained },
    };
  });
}

/** Lost acknowledgement, restart, then exact recovery of the same original. */
function restartRecovery(m) {
  return withHost({ capacity: m.capacity }, host => {
    const reopen = [], reconcile = [], statuses = {};
    const rounds = Math.max(1, Math.min(m.samples, 50));
    for (let i = 0; i < rounds; i++) {
      const a = host.ws(A).conversation;
      const binding = a.enqueue(host.msg(A, B, 'lost-ack-' + i, 'recovery'), host.who(A).user);
      const lease = a.claim(host.who(A).service);
      a.assertLease(lease, host.who(A).service);
      host.ws(B).conversation.receive(lease.packet, host.who(A).service);
      reopen.push(time(() => host.reopen()).ms);
      const t = time(() => host.worker.reconcileConversation(A, binding.original_id, host.who(A).user));
      reconcile.push(t.ms); statuses[t.value.status] = (statuses[t.value.status] ?? 0) + 1;
    }
    return { reopen: summarize(reopen), reconcile: summarize(reconcile), functional: { rounds, statuses, charged_after: host.ws(A).conversation.counts().charged } };
  });
}

/** Three projects with unequal backlogs share one bounded worker. */
function competingProjects(m) {
  const { a: backlogA, b: backlogB, c: backlogC } = m.competing;
  const capacity = Math.max(backlogA, backlogB + 1, backlogC);
  return withHost({ capacity }, host => {
    const scopes = [A, B, C], targets = [C, C, A], backlog = [backlogA, backlogB, backlogC];
    for (const [p, n] of backlog.entries())
      for (let i = 0; i < n; i++) host.ws(scopes[p]).conversation.enqueue(host.msg(scopes[p], targets[p], 'compete-' + p + '-' + i, 'compete-' + p + '-' + (i % 4)), host.who(scopes[p]).user);
    // Limiter isolation: A is full, B still admits up to its own limit.
    const isolation = {
      a_full: codeOf(() => host.ws(A).conversation.enqueue(host.msg(A, C, 'compete-over', 'compete'), host.who(A).user)),
      b_admits: codeOf(() => host.ws(B).conversation.enqueue(host.msg(B, C, 'compete-b-extra', 'compete'), host.who(B).user)),
    };
    backlog[1] += isolation.b_admits === 'ACCEPTED' ? 1 : 0;
    const lanes = host.worker.lanes.length, unresolved = () => scopes.map(s => host.ws(s).conversation.counts().unresolved);
    const ticks = [], served = scopes.map(() => 0), drainedAt = scopes.map(() => null), rounds = [];
    let pending = unresolved(), maxLag = 0, round_ = 0, equalWhileBacklogged = true;
    while (pending.some(x => x > 0)) {
      if (round_ > backlogA + backlogB + backlogC + 8) throw Error('HARNESS_WORKER_STUCK');
      const t = time(() => host.worker.tick(lanes));
      ticks.push(t.ms);
      const now = unresolved(), delta = pending.map((x, i) => x - now[i]);
      const active = pending.map(x => x > 0);
      const activeDelta = delta.filter((_, i) => active[i]);
      if (activeDelta.length > 1) maxLag = Math.max(maxLag, Math.max(...activeDelta) - Math.min(...activeDelta));
      if (activeDelta.some(d => d !== 1)) equalWhileBacklogged = false;
      delta.forEach((d, i) => { served[i] += d; if (now[i] === 0 && drainedAt[i] === null) drainedAt[i] = round_ + 1; });
      rounds.push(delta);
      pending = now; round_++;
    }
    // Service received in the window where every project still had backlog.
    const shared = Math.min(...drainedAt), window = scopes.map((_, i) => rounds.slice(0, shared).reduce((n, r) => n + r[i], 0));
    return {
      tick: summarize(ticks),
      functional: {
        lanes_per_round: lanes, backlog: Object.fromEntries(scopes.map((s, i) => [s.project_ref, backlog[i]])),
        served: Object.fromEntries(scopes.map((s, i) => [s.project_ref, served[i]])),
        rounds_to_drain: Object.fromEntries(scopes.map((s, i) => [s.project_ref, drainedAt[i]])),
        shared_window_rounds: shared, shared_window_jain: jain(window), max_round_lag: maxLag,
        one_per_round_while_backlogged: equalWhileBacklogged, isolation,
      },
    };
  });
}

function checks(w, m) {
  const conversationAck = w.append_receive_ack.functional;
  const replay = w.exact_replay.functional, refusal = w.authority_refusal.functional, cancel = w.cancellation.functional;
  const compete = w.competing_projects.functional, recovery = w.restart_recovery.functional;
  return {
    append_receive_ack_all_applied: conversationAck.conversation.APPLIED === m.samples && conversationAck.charged === 0,
    research_ack_all_applied: conversationAck.research.APPLIED === Math.min(m.samples, RESEARCH_MAX_MESSAGES - 1),
    exact_replay_same_original_no_rows: replay.same_binding === replay.originals && replay.rows_added === 0,
    authority_refusal_no_state: refusal.codes.OFFLINE_NOT_AUTHORIZED === 3 * m.samples && refusal.retained === 1 && refusal.recipient_rows === 0,
    cancel_before_claim_releases: cancel.outcomes['before_claim:ORIGINAL_NO_EFFECT'] === m.samples,
    cancel_after_claim_stays_charged: cancel.issued_cancel_stays_charged && cancel.outcomes['after_claim:UNKNOWN'] === m.samples,
    sealed_recovery_releases: cancel.outcomes['seal_recovery:ORIGINAL_NO_EFFECT'] === m.samples && cancel.charged_after === 0,
    lost_ack_recovers_same_original: recovery.statuses.APPLIED === recovery.rounds && recovery.charged_after === 0,
    limiter_isolates_projects: compete.isolation.a_full === 'OFFLINE_CAPACITY' && compete.isolation.b_admits === 'ACCEPTED',
    worker_round_robin_between_projects: compete.one_per_round_while_backlogged && compete.max_round_lag === 0,
    research_capacity_conservative: w.retained_scan.research_local_capacity.every(r => r.functional.conservative_during_backfill && r.functional.count === r.functional.expected_count),
  };
}

function validateManifest(raw) {
  const fail = () => { throw Error('HARNESS_MANIFEST'); };
  if (raw !== undefined) {
    let rawIsArr;
    try { rawIsArr = Array.isArray(raw); } catch { fail(); }
    if (raw === null || typeof raw !== 'object' || rawIsArr) fail();
  }
  // An unknown field is a typo'd manifest, not a default: { sample: 5 }
  // would otherwise run the full default workload and report a manifest
  // the caller never asked for. Every sibling checker refuses unknown
  // fields instead of silently carrying them.
  if (raw !== undefined) {
    let keys;
    try { keys = Reflect.ownKeys(raw); } catch { fail(); }
    if (keys.some(key => !['samples', 'capacity', 'histories', 'researchRows', 'competing'].includes(key))) fail();
  }
  const read = (obj, key) => { try { return obj[key]; } catch { fail(); } };
  const field = key => {
    if (raw === undefined) return DEFAULT_MANIFEST[key];
    const v = read(raw, key);
    return v === undefined ? DEFAULT_MANIFEST[key] : v;
  };
  const int = (x, lo, hi) => Number.isSafeInteger(x) && x >= lo && x <= hi;
  const list = (x, hi) => {
    let isArr;
    try { isArr = Array.isArray(x); } catch { fail(); }
    if (!isArr) fail();
    const len = read(x, 'length');
    if (!Number.isSafeInteger(len) || len <= 0) fail();
    const out = [];
    for (let i = 0; i < len; i++) {
      let has;
      try { has = Object.hasOwn(x, i); } catch { fail(); }
      if (!has) fail();
      const v = read(x, i);
      if (!int(v, 0, hi) || (i > 0 && v <= out[i - 1])) fail();
      out.push(v);
    }
    return out;
  };
  const samples = field('samples');
  const capacity = field('capacity');
  if (!int(samples, 1, 1000) || !int(capacity, 1, MAX_CAPACITY) || samples > RETENTION / 4) fail();
  const histories = list(field('histories'), RETENTION - 100);
  // Each checkpoint's admission probes stay retained, so a later checkpoint
  // starts from max(target, already-retained), not from its target alone.
  // Account for that cumulative growth here: a manifest whose probes would
  // cross the retention limit is refused up front instead of failing with
  // OFFLINE_CAPACITY part-way through the retained scan.
  const per = Math.max(1, Math.min(samples, 100));
  let retained = 0;
  for (const target of histories) {
    retained = Math.max(retained, target);
    if (retained + per > RETENTION) fail();
    retained += per;
  }
  const researchRows = list(field('researchRows'), 1_000_000);
  const c = field('competing');
  let cIsArr;
  try { cIsArr = Array.isArray(c); } catch { fail(); }
  if (!c || typeof c !== 'object' || cIsArr) fail();
  let competingKeys;
  try { competingKeys = Reflect.ownKeys(c); } catch { fail(); }
  if (competingKeys.some(key => !['a', 'b', 'c'].includes(key))) fail();
  const a = read(c, 'a'), b = read(c, 'b'), cc = read(c, 'c');
  if (!int(a, 1, MAX_CAPACITY) || !int(b, 1, MAX_CAPACITY - 1) || !int(cc, 1, MAX_CAPACITY) || a <= b || cc > a) fail();
  return { samples, capacity, histories, researchRows, competing: { a, b, c: cc } };
}

const canonical = value => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) : v);

/** Run every workload once in a fixed order. The returned report contains no
 * absolute path or host identifier. */
export function runCapacityHarness(rawManifest) {
  const manifest = validateManifest(rawManifest);
  const started = memory();
  const workloads = {};
  const run = (name, fn) => { const t = time(() => fn(manifest)); workloads[name] = { ...t.value, wall_ms: round(t.ms) }; };
  run('cold_open', coldOpen);
  run('append_receive_ack', appendReceiveAck);
  run('exact_replay', exactReplay);
  run('authority_refusal', authorityRefusal);
  run('retained_scan', retainedScan);
  run('cancellation', cancellation);
  run('restart_recovery', restartRecovery);
  run('competing_projects', competingProjects);
  const functional = Object.fromEntries(Object.entries(workloads).map(([k, v]) => [k, v.functional ?? null]));
  functional.retained_scan = {
    conversation: workloads.retained_scan.conversation.map(c => ({ retained_before: c.retained_before, retained_after: c.retained_after })),
    research: workloads.retained_scan.research_local_capacity.map(r => ({ rows: r.rows, pages: r.backfill_pages, ...r.functional })),
  };
  return {
    version: HARNESS_VERSION,
    scope: 'local-reference-only: synthetic fixture identities, disposable SQLite files, no network, model, credential or production host',
    environment: environment(),
    manifest,
    checks: checks(workloads, manifest),
    functional_sha256: createHash('sha256').update(canonical(functional)).digest('hex'),
    workloads,
    process: { max_rss_bytes: process.resourceUsage().maxRSS * 1024, rss_delta_bytes: memory().rss - started.rss },
  };
}
