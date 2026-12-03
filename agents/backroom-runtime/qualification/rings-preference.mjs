// From Core: SPAWN_RINGS_ROOT=/absolute/Rings node --test agents/backroom-runtime/qualification/rings-preference.mjs
// Build Rings with npm run build from backrooms/, and install the locked Core Backroom runtime dependencies.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { normalizeContext } from '@earendil-works/pi-ai';

const coreRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
assert.ok(process.env.SPAWN_RINGS_ROOT, 'set SPAWN_RINGS_ROOT to a Rings checkout with its backrooms package built');
const load = (root, path) => import(pathToFileURL(join(root, path)).href);
const ringsRoot = resolve(process.env.SPAWN_RINGS_ROOT, 'backrooms');
const rings = (path) => load(join(ringsRoot, 'dist'), path);
const core = (path) => load(coreRoot, path);
const runtime = (path) => core('agents/backroom-runtime/' + path);
const privacy = (path) => core('protocol/spawn-backend/src/backroom-privacy/' + path);
const { preferenceDeliveryFixture, preferenceCorrection } = await rings('tests/fixtures/preference-delivery.js');
const { EncryptedSqliteRecords } = await rings('reference-host/records.js');
const { KnowledgeDeliveryJournal } = await rings('reference-host/knowledge-delivery.js');
const { verifyDualRelease } = await privacy('knowledge-release-verify.ts');
const { initialRecipientState, applyRecipientCommand, recipientLocalReuse } = await privacy(
  'knowledge-recipient-lifecycle.ts',
);
const { buildAcceptedPreferencePin } = await privacy('knowledge-run-preference.ts');
const { NativeRuntimeBridge } = await runtime('src/bridge.ts');
const { nativeFundedProvider } = await runtime('src/provider.ts');
const { nativeExecutionInstrumentation } = await runtime('src/execution-context.ts');
const { bindingIdentity } = await runtime('src/contracts.ts');
const { fixtureBinding, SyntheticNativeAuthority, syntheticGatewayResponse } = await runtime('tests/native-fixture.ts');
const hash = (input) => createHash('sha256').update(input).digest('hex');
const sourcePin = (view) => ({ releaseDigest: view.manifestSha256, revisionDigest: view.revisionBindingDigest });
const sourceParams = (f) => ({ identity: f.identity, trustedKeys: f.trustedKeys, verifyDualRelease });

class FixtureStorage {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec('CREATE TABLE IF NOT EXISTS fixture(k TEXT PRIMARY KEY, v TEXT NOT NULL)');
  }
  get(k) {
    const r = this.db.prepare('SELECT v FROM fixture WHERE k=?').get(k);
    return r && JSON.parse(r.v);
  }
  set(k, v) {
    this.db.prepare('INSERT OR REPLACE INTO fixture VALUES(?,?)').run(k, JSON.stringify(v));
  }
  list(prefix) {
    return this.db
      .prepare('SELECT v FROM fixture WHERE substr(k,1,?)=?')
      .all(prefix.length, prefix)
      .map((r) => JSON.parse(r.v));
  }
  close() {
    this.db.close();
  }
}

test('a normal receiver run reads a reviewed Rings preference, preserves its pin and requires a fresh review after correction', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rings-core-preference-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = await preferenceDeliveryFixture({ text: 'Use short bullet points for status updates.' });
  const second = await preferenceDeliveryFixture({
    text: 'Start status updates with the open decisions.',
    operationId: 'retrieve-preference-2',
    previousRevision: first.revisionRef,
    custody: first,
  });
  const fixtures = new Map([first, second].map((f) => [f.scope.operationId, f]));
  const keyA = randomBytes(32),
    keyB = randomBytes(32);
  const donorStore = await EncryptedSqliteRecords.open(join(dir, 'donor', 'private.sqlite'), keyA, 'donor');
  let receiverStore = await EncryptedSqliteRecords.open(join(dir, 'receiver', 'private.sqlite'), keyB, 'receiver');
  let local = new FixtureStorage(join(dir, 'core-fixture.sqlite'));
  t.after(() => {
    local.close();
    receiverStore.close();
    donorStore.close();
  });
  const donor = new KnowledgeDeliveryJournal(donorStore, () => second.now);
  let receiver = new KnowledgeDeliveryJournal(receiverStore, () => second.now);
  const scope = {
    ownerId: first.scope.recipient.ownerId,
    projectId: first.scope.recipient.projectId,
    childId: 'local-preference-child',
  };
  // The fixture installation maps one native tenant, room and actor to this recipient child.
  // Its local room, audience and child identifiers intentionally differ.
  const nativeScope = { tenant_id: 'fixture-tenant', room_id: 'fixture-run-room', actor_id: 'fixture-user' };
  const project = async (f) => receiver.readPreference(f.request, f.selectionId, sourceParams(f));
  async function release(f) {
    await donor.setAuthority(f.authority, null);
    await receiver.setAuthority(f.authority, null);
    const packet = await donor.prepare(f.request, { ...f, verifyDualRelease });
    await receiver.receive(f.request, packet, sourceParams(f));
    return project(f);
  }
  const view = await release(first);
  assert.equal(view.text, first.text);
  local.set('recipient-state', initialRecipientState(view.objectSha256, [sourcePin(view)]));
  const state = () => local.get('recipient-state');
  // Synthetic local reviewer/owner port; production authority is provided by the installation.
  const reviews = {
    async transact(selected, cmd, key, fingerprint, transition) {
      assert.deepEqual(selected, scope);
      const old = local.get('review:' + key);
      if (old) {
        assert.equal(old.fingerprint, fingerprint);
        return old.reply;
      }
      const { next, reply } = transition(state());
      local.set('recipient-state', next);
      local.set('review:' + key, { fingerprint, reply });
      return reply;
    },
  };
  async function accept(v, label) {
    const candidate = v.objectSha256,
      predecessor = state().accepted?.revision ?? null,
      epoch = state().epoch;
    const reviewReceipt = hash('review:' + label);
    const reviewed = await applyRecipientCommand(reviews, scope, {
      kind: 'review',
      id: 'review-' + label,
      review: { candidate, predecessor, epoch, sources: [sourcePin(v)], reviewReceipt, verdict: 'supports' },
    });
    assert.equal(reviewed.state, 'reviewed');
    assert.throws(() => buildAcceptedPreferencePin(scope, state(), v), /WORK_PREFERENCE_NOT_ACCEPTED/);
    const accepted = await applyRecipientCommand(reviews, scope, {
      kind: 'accept',
      id: 'accept-' + label,
      candidate,
      predecessor,
      epoch,
      reviewReceipt,
      revision: hash('local-revision:' + label),
      acceptanceReceipt: hash('local-accept:' + label),
      authorityReceipt: hash('owner:' + label),
    });
    assert.equal(accepted.state, 'accepted');
    return buildAcceptedPreferencePin(scope, state(), v);
  }
  assert.throws(() => buildAcceptedPreferencePin(scope, state(), view), /WORK_PREFERENCE_NOT_ACCEPTED/);
  const pin = await accept(view, 'first');
  assert.throws(
    () =>
      buildAcceptedPreferencePin(scope, state(), {
        ...view,
        revisionBindingDigest: hash('different blinded revision'),
      }),
    /WORK_PREFERENCE_NOT_ACCEPTED/,
  );
  const sent = [],
    gateway = [],
    transcriptReads = [];
  async function current(workRef, p) {
    const binding = await authority.resolveWork(workRef, 'read');
    if (Object.entries(nativeScope).some(([key, value]) => binding[key] !== value))
      throw Error('NATIVE_PREFERENCE_SCOPE_DENIED');
    assert.deepEqual(binding.work_preference, p);
    const f = fixtures.get(p.operationId);
    assert.ok(f);
    const v = await project(f);
    assert.deepEqual(buildAcceptedPreferencePin(scope, state(), v), p);
    return v;
  }
  class CurrentAuthority extends SyntheticNativeAuthority {
    async preparePreferenceDispatch(intent, p) {
      const v = await current(intent.binding_ref, p);
      await super.prepareDispatch(intent);
      return v.text;
    }
    async executePreferenceModel(request, p) {
      await current(request.binding_ref, p);
      return super.executeModel(request);
    }
    async readPreferenceAdmission(intent, p) {
      await current(intent.binding_ref, p);
      return super.readAdmission(intent.binding_ref);
    }
    async executePreferenceTool(request, p) {
      await current(request.binding_ref, p);
      return super.executeTool(request);
    }
  }
  const makeAuthority = () =>
    new CurrentAuthority(local, async (arg) => {
      gateway.push(JSON.parse(arg.request.wire_text));
      return syntheticGatewayResponse(arg);
    });
  let authority = makeAuthority();
  const bridge = () =>
    new NativeRuntimeBridge(authority, (id) => ({
      async dispatch(input) {
        sent.push({ id, input });
        return {
          submissionId: 'local-' + input.idempotencyKey,
          acceptedAt: '2026-01-01T00:00:00Z',
          uid: 'qa-run',
          deduplicated: false,
        };
      },
      async read(submissionId) {
        transcriptReads.push(submissionId);
        return { message: sent.filter((s) => s.id === id).at(-1).input.message };
      },
      async abort() {
        throw Error('unexpected abort');
      },
    }));
  const bindingFor = (name, p) =>
    fixtureBinding(name, { ...nativeScope, work_preference: p, message: 'Summarize the latest status.' });
  async function inference(binding, cachedMessage) {
    const identity = await bindingIdentity(binding),
      provider = nativeFundedProvider(() => authority);
    const message = cachedMessage ?? sent.filter((s) => s.id === identity.conversation_id).at(-1).input.message;
    const context = normalizeContext({
      systemPrompt: 'The operator controls tool access.',
      messages: [{ role: 'user', content: message, timestamp: 0 }],
    });
    return nativeExecutionInstrumentation().interceptor(
      { type: 'model', turnId: 'qa-turn' },
      { instanceId: identity.conversation_id },
      () => provider.streamSimple(provider.getModels()[0], context, {}).result(),
    );
  }
  function assertUserBytes(wire, text, task) {
    const user = wire.messages.find((m) => m.role === 'user');
    assert.deepEqual(JSON.parse(user.content), {
      task,
      work_preference: { kind: 'preference', authority: 'context_only', text },
    });
    for (const m of wire.messages.filter((m) => m.role !== 'user')) assert.ok(!JSON.stringify(m).includes(text));
    assert.ok(!JSON.stringify(wire.tools ?? []).includes(text));
  }
  const b1 = await bindingFor('retrieved-1', pin);
  authority.configure(b1, 'text');
  const firstReceipt = await bridge().send(b1.binding_ref);
  assert.equal((await bridge().read(b1.binding_ref, firstReceipt.submissionId)).message, sent[0].input.message);
  assert.equal((await inference(b1)).stopReason, 'stop');
  assertUserBytes(gateway[0], first.text, b1.message);
  const other = { ...(await bindingFor('foreign-work', pin)), room_id: 'a-different-run-room' };
  authority.configure(other, 'text');
  await assert.rejects(bridge().send(other.binding_ref), /NATIVE_PREFERENCE_SCOPE_DENIED/);
  const foreignIntent = await bindingIdentity(other);
  // Simulate an existing conversation mapping presenting an old transcript at a fresh provider boundary.
  local.set('conversation:' + foreignIntent.conversation_id, other.binding_ref);
  const foreignReply = await inference(other, sent[0].input.message);
  assert.equal(foreignReply.stopReason, 'error');
  assert.match(foreignReply.errorMessage, /NATIVE_PREFERENCE_SCOPE_DENIED/);
  await assert.rejects(
    authority.executePreferenceTool(
      {
        binding_ref: other.binding_ref,
        binding_hash: foreignIntent.binding_hash,
        operation_id: 'scope-probe',
        evidence_ref: 'fixture_doc',
        tool_version: other.tool_version,
      },
      pin,
    ),
    /NATIVE_PREFERENCE_SCOPE_DENIED/,
  );
  assert.equal(local.list('effect:' + other.binding_ref + ':').length, 0);
  assert.equal(local.list('tool:' + other.binding_ref + ':').length, 0);
  assert.equal(sent.length, 1);
  assert.equal(gateway.length, 1);
  // Both encrypted recipient originals and the Core review/run journal survive closing all handles.
  receiverStore.close();
  local.close();
  receiverStore = await EncryptedSqliteRecords.open(join(dir, 'receiver', 'private.sqlite'), keyB, 'receiver');
  local = new FixtureStorage(join(dir, 'core-fixture.sqlite'));
  receiver = new KnowledgeDeliveryJournal(receiverStore, () => second.now);
  authority = makeAuthority();
  await bridge().send(b1.binding_ref);
  assert.equal(sent[0].input.idempotencyKey, sent[1].input.idempotencyKey);
  assert.equal(sent[0].input.message, sent[1].input.message);
  assert.equal((await inference(b1)).stopReason, 'stop');
  assert.equal(gateway.length, 1);
  const replacement = await release(second);
  const correction = await preferenceCorrection(first, second);
  await receiver.correct(
    correction.manifestSha256,
    correction.expectedVersion,
    correction.release,
    correction.notice,
    correction.opening,
    correction.authorizedDecision,
  );
  await assert.rejects(project(first), /denied/);
  // Source correction fences the previously accepted local run even before the local correction arrives.
  assert.equal(recipientLocalReuse(state()), pin.acceptedRevision);
  await assert.rejects(bridge().send(b1.binding_ref), /denied/);
  await assert.rejects(bridge().read(b1.binding_ref, firstReceipt.submissionId), /denied/);
  assert.equal((await inference(b1)).stopReason, 'error');
  assert.equal(gateway.length, 1);
  assert.equal(sent.length, 2);
  assert.equal(transcriptReads.length, 1);
  assert.equal(
    (
      await applyRecipientCommand(reviews, scope, {
        kind: 'correction',
        id: 'supersede-1',
        target: sourcePin(view),
        noticeReceipt: hash(JSON.stringify(correction.notice)),
        authorityReceipt: hash('source-correction'),
        correction: 'superseded',
        replacement: sourcePin(replacement),
      })
    ).state,
    'correction_recorded',
  );
  assert.equal(recipientLocalReuse(state()), null);
  assert.throws(() => buildAcceptedPreferencePin(scope, state(), replacement), /WORK_PREFERENCE_NOT_ACCEPTED/);
  await assert.rejects(bridge().send(b1.binding_ref));
  assert.equal((await inference(b1)).stopReason, 'error');
  assert.equal(sent.length, 2);
  assert.equal(gateway.length, 1);
  const p2 = await accept(replacement, 'second'),
    b2 = await bindingFor('retrieved-2', p2);
  assert.notEqual(p2.acceptedRevision, pin.acceptedRevision);
  await assert.rejects(bridge().send(b1.binding_ref));
  authority.configure(b2, 'text');
  await bridge().send(b2.binding_ref);
  assert.equal((await inference(b2)).stopReason, 'stop');
  assertUserBytes(gateway[1], second.text, b2.message);
  assert.equal(gateway.length, 2);
  assert.equal(sent.length, 3);
});
