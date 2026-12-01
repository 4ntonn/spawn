import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { coordinateKnowledgeFork, verifiedKnowledgeForkPort } from '../src/backroom-privacy/knowledge-fork-coordinator.ts';
import { applyRecipientCommand, initialRecipientState, recipientLocalReuse } from '../src/backroom-privacy/knowledge-recipient-lifecycle.ts';

// Separate OS processes and durable SQLite transactions; synthetic authority,
// codec and storage model. No production tables or network calls.
const hash = value => createHash('sha256').update(value).digest('hex');
const scope = { ownerId: 'recipient', projectId: 'project' };
const originals = [['knowledge', Buffer.from('Check original evidence')], ['workflow', Buffer.from('{"crop":0.125}')]];
const objects = originals.map(([selectionId, data]) => ({ selectionId, sha256: hash(data), bytes: data.length }));
const canonical = JSON.stringify({ schemaVersion: 'backrooms.knowledge.release-selection.v1', authority: 'context_only', releaseId: 'release', recipient: scope, childState: 'inactive', issuedAt: '100', expiresAt: '1000', selection: objects });
const request = { releaseId: 'release', manifestSha256: hash(canonical) };
const recipient = { ...scope, childId: 'local-child' };
const source = { releaseDigest: request.manifestSha256, revisionDigest: objects[0].sha256 };
const candidate = hash('candidate'), reviewReceipt = hash('review');
const review = { kind: 'review', id: 'review', review: { candidate, predecessor: null, epoch: 0, sources: [source], reviewReceipt, verdict: 'supports' } };
const acceptance = id => ({ kind: 'accept', id, candidate, predecessor: null, epoch: 0, reviewReceipt, revision: hash(id), acceptanceReceipt: hash('receipt:' + id), authorityReceipt: hash('authority:' + id) });
const correction = { kind: 'correction', id: 'notice', target: source, noticeReceipt: hash('notice'), authorityReceipt: hash('donor-authority'), correction: 'retracted', replacement: null };
const denied = { state: 'refused', reason: 'not_authorized' };
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function open(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=15000; PRAGMA synchronous=FULL');
  const read = key => { const r = db.prepare('SELECT body FROM state WHERE key=?').get(key); return r ? JSON.parse(r.body) : null; };
  const put = (key, value) => db.prepare('INSERT INTO state VALUES(?,?) ON CONFLICT(key) DO UPDATE SET body=excluded.body').run(key, JSON.stringify(value));
  const tx = fn => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
  return { db, read, put, tx };
}
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 's3-process-')), path = join(dir, 'fixture.db');
  const f = open(path);
  f.db.exec('PRAGMA journal_mode=WAL; CREATE TABLE state(key TEXT PRIMARY KEY,body TEXT NOT NULL); CREATE TABLE allocations(id TEXT PRIMARY KEY); CREATE TABLE retained_objects(id TEXT PRIMARY KEY,data BLOB NOT NULL); CREATE TABLE staged(id TEXT PRIMARY KEY,data BLOB NOT NULL); CREATE TABLE arrivals(group_id TEXT NOT NULL,pid INTEGER NOT NULL,PRIMARY KEY(group_id,pid)); CREATE TABLE receipts(key TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,body TEXT NOT NULL);');
  for (const [id, data] of originals) f.db.prepare('INSERT INTO retained_objects VALUES(?,?)').run(id, data);
  f.put('authorized', true); f.put('recipient-state', initialRecipientState(candidate, [source]));
  f.db.close(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path;
}
async function barrier(f, group, count) {
  if (count <= 1) return;
  f.db.prepare('INSERT INTO arrivals VALUES(?,?)').run(group, process.pid);
  const until = Date.now() + 15000;
  while (f.db.prepare('SELECT count(*) n FROM arrivals WHERE group_id=?').get(group).n < count) {
    if (Date.now() >= until) throw Error('fixture barrier timed out');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
async function worker(path, mode, fault, count) {
  const f = open(path), { db, read, put, tx } = f;
  const crash = phase => { if (fault === phase) { writeSync(2, 'fixture-crash:' + phase + '\n'); process.kill(process.pid, 'SIGKILL'); } };
  try {
    if (mode === 'fork') {
      const allowed = (s, r) => read('authorized') && equal(s, scope) && equal(r, request);
      const original = () => read('ready') ?? (read('reservation') ? { state: 'reserved', reservation: read('reservation') } : { state: 'absent' });
      const data = id => new Uint8Array(db.prepare('SELECT data FROM retained_objects WHERE id=?').get(id).data);
      const current = r => allowed(r.recipient, { releaseId: r.releaseId, manifestSha256: r.manifestSha256 }) && equal(r, read('reservation'));
      const codec = { decodeCanonicalKnowledgeReleaseSelection(text) { assert.equal(text, canonical); return JSON.parse(text); }, async verifyReleasedObjectBytes(release, id, openings, bytes) { const pin = release.selection.find(x => x.selectionId === id); assert.equal(openings, id); assert.equal(hash(bytes), pin.sha256); assert.equal(bytes.length, pin.bytes); return { selectionId: id, sha256: pin.sha256, sizeBytes: pin.bytes, bytes }; } };
      const host = {
        now: () => '200',
        async readOriginal(s, r) { const result = tx(() => allowed(s, r) ? original() : denied); await barrier(f, 'fork', count); return result; },
        async readManifest(s, r) { return allowed(s, r) ? { state: 'available', canonical } : { state: 'refused' }; },
        async authorize(s, r) { return allowed(s, r) ? { state: 'current', fence: '1' } : { state: 'refused' }; },
        async readObject(s, r, id) { return allowed(s, r) ? { state: 'available', bytes: data(id), openings: id } : { state: 'refused' }; },
        async reserveVerified(s, r, text, fence, pins) {
          const result = tx(() => {
            if (!allowed(s, r)) return denied;
            assert.equal(text, canonical); assert.equal(fence, '1'); assert.deepEqual(pins, objects);
            const old = original(); if (old.state !== 'absent') return old;
            const reservation = { operationId: randomUUID(), recipient: s, ...r, fence, objects: pins };
            const child = randomUUID(); db.prepare('INSERT INTO allocations VALUES(?)').run(child); put('child-id', child); put('reservation', reservation);
            return { state: 'reserved', reservation };
          }); crash('reserve'); return result;
        },
        async readSelected(r, o) { return current(r) ? { state: 'available', bytes: data(o.selectionId) } : { state: 'refused' }; },
        async stageSelected(r, o, bytes) {
          const result = tx(() => { if (!current(r)) return 'refused'; assert.equal(hash(bytes), o.sha256); db.prepare('INSERT OR IGNORE INTO staged VALUES(?,?)').run(o.selectionId, bytes); assert.equal(hash(db.prepare('SELECT data FROM staged WHERE id=?').get(o.selectionId).data), o.sha256); return 'staged'; }); crash('stage'); return result;
        },
        async commitInactive(r) {
          const result = tx(() => { if (!current(r)) return denied; const old = read('ready'); if (old) return old; for (const o of r.objects) assert.equal(hash(db.prepare('SELECT data FROM staged WHERE id=?').get(o.selectionId).data), o.sha256); const reply = { state: 'ready', operationId: r.operationId, childId: read('child-id'), active: false }; put('ready', reply); return reply; }); crash('commit'); return result;
        },
        async refuseInvalid() { return { state: 'refused', reason: 'invalid_selection' }; },
      };
      return await coordinateKnowledgeFork(verifiedKnowledgeForkPort(codec, host), scope, request);
    }
    const cmd = mode === 'review' ? review : mode === 'correction' ? correction : acceptance(mode);
    await barrier(f, 'recipient', count);
    const result = await applyRecipientCommand({ async transact(s, c, key, fingerprint, step) {
      const reply = tx(() => {
        if (!read('authorized') || !equal(s, recipient)) return denied;
        const old = db.prepare('SELECT * FROM receipts WHERE key=?').get(key);
        if (old) return old.fingerprint === hash(fingerprint) ? JSON.parse(old.body) : { state: 'refused', reason: 'changed_request' };
        const { next, reply } = step(read('recipient-state')); put('recipient-state', next);
        db.prepare('INSERT INTO receipts VALUES(?,?,?)').run(key, hash(fingerprint), JSON.stringify(reply)); return reply;
      }); crash('recipient-commit'); return reply;
    } }, recipient, cmd);
    return result;
  } finally { db.close(); }
}
function launch(path, mode, fault = 'none', count = 1) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', '--experimental-sqlite', fileURLToPath(import.meta.url), '--worker', path, mode, fault, String(count)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; }); child.stderr.on('data', d => { stderr += d; });
    const timeout = setTimeout(() => child.kill('SIGKILL'), 25000);
    child.on('error', e => { clearTimeout(timeout); reject(e); });
    child.on('close', (code, signal) => { clearTimeout(timeout); resolve({ code, signal, stdout, stderr }); });
  });
}
function reply(result) { assert.equal(result.code, 0, result.stderr); assert.equal(result.signal, null); return JSON.parse(result.stdout); }
function verifyFork(path, expected) {
  const f = open(path); try {
    assert.equal(f.db.prepare('SELECT count(*) n FROM allocations').get().n, 1);
    assert.deepEqual(f.read('ready'), expected); assert.equal(expected.active, false);
    assert.equal(f.db.prepare('SELECT count(*) n FROM staged').get().n, originals.length);
    for (const [id, bytes] of originals) assert.deepEqual(Buffer.from(f.db.prepare('SELECT data FROM staged WHERE id=?').get(id).data), bytes);
  } finally { f.db.close(); }
}
if (process.argv[2] === '--worker') {
  const result = await worker(process.argv[3], process.argv[4], process.argv[5], Number(process.argv[6]));
  process.stdout.write(JSON.stringify(result));
} else {
  test('four independent processes race fresh admission and recover one inactive child', async t => {
    const path = setup(t), results = (await Promise.all(Array.from({ length: 4 }, () => launch(path, 'fork', 'none', 4)))).map(reply);
    for (const result of results) assert.deepEqual(result, results[0]);
    assert.equal(results[0].state, 'ready'); verifyFork(path, results[0]);
  });
  for (const phase of ['reserve', 'stage', 'commit']) test('abrupt process death after durable ' + phase + ' recovers one original', async t => {
    const path = setup(t), stopped = await launch(path, 'fork', phase);
    assert.equal(stopped.signal, 'SIGKILL', stopped.stderr); assert.equal(stopped.stdout, ''); assert.ok(stopped.stderr.includes('fixture-crash:' + phase + '\n'));
    const f = open(path), reservation = f.read('reservation'), childId = f.read('child-id');
    try {
      assert.equal(f.db.prepare('SELECT count(*) n FROM staged').get().n, phase === 'reserve' ? 0 : phase === 'stage' ? 1 : originals.length);
      assert.equal(!!f.read('ready'), phase === 'commit');
    } finally { f.db.close(); }
    assert.ok(reservation); assert.ok(childId);
    const result = reply(await launch(path, 'fork'));
    assert.deepEqual(result, { state: 'ready', operationId: reservation.operationId, childId, active: false }); verifyFork(path, result);
  });
  test('competing local acceptance commands cannot consume one predecessor twice', async t => {
    const path = setup(t); assert.equal(reply(await launch(path, 'review')).state, 'reviewed');
    const results = (await Promise.all(['accept-a', 'accept-b'].map(mode => launch(path, mode, 'none', 2)))).map(reply);
    const accepted = results.filter(r => r.state === 'accepted'); assert.equal(accepted.length, 1);
    assert.deepEqual(results.find(r => r.state !== 'accepted'), { state: 'refused', reason: 'stale' });
    const f = open(path); try { assert.equal(recipientLocalReuse(f.read('recipient-state')), accepted[0].revision); assert.equal(f.db.prepare('SELECT count(*) n FROM receipts').get().n, 3); } finally { f.db.close(); }
  });
  test('acceptance and correction race never leave corrected content reusable', async t => {
    const path = setup(t); assert.equal(reply(await launch(path, 'review')).state, 'reviewed');
    const [accepted, notice] = (await Promise.all(['accept-a', 'correction'].map(mode => launch(path, mode, 'none', 2)))).map(reply);
    assert.ok(['accepted', 'refused'].includes(accepted.state)); assert.deepEqual(notice, { state: 'correction_recorded', quarantined: true });
    assert.deepEqual(reply(await launch(path, 'accept-a')), accepted);
    const f = open(path); try { assert.equal(recipientLocalReuse(f.read('recipient-state')), null); assert.equal(f.db.prepare('SELECT count(*) n FROM receipts').get().n, 3); } finally { f.db.close(); }
  });
  test('actual process death after recipient acceptance and correction commits retains both originals', async t => {
    const path = setup(t); assert.equal(reply(await launch(path, 'review')).state, 'reviewed');
    for (const mode of ['accept-a', 'correction']) { const stopped = await launch(path, mode, 'recipient-commit'); assert.equal(stopped.signal, 'SIGKILL', stopped.stderr); assert.equal(stopped.stdout, ''); assert.ok(stopped.stderr.includes('fixture-crash:recipient-commit\n')); }
    assert.deepEqual(reply(await launch(path, 'accept-a')), { state: 'accepted', revision: hash('accept-a') });
    assert.deepEqual(reply(await launch(path, 'correction')), { state: 'correction_recorded', quarantined: true });
    const f = open(path); try { assert.equal(recipientLocalReuse(f.read('recipient-state')), null); assert.equal(f.db.prepare('SELECT count(*) n FROM receipts').get().n, 3); f.put('authorized', false); } finally { f.db.close(); }
    assert.deepEqual(reply(await launch(path, 'accept-a')), denied);
  });
}
