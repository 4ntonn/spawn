import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeRuntimeBridge } from '../src/bridge.ts';
import {
  MODEL_ID, RUNTIME_VERSION, TOOL_VERSION, WIRE_PROTOCOL, parseBinding,
  type NativeAuthority,
} from '../src/contracts.ts';

const digest = 'sha256:' + 'a'.repeat(64);
const binding = (message: string) => ({
  version: 'spawn.native-runtime-binding.v1', binding_ref: 'b1', tenant_id: 't1',
  room_id: 'r1', work_id: 'w1', command_id: 'c1', actor_id: 'a1',
  authority_ref: 'auth1', accepted_plan_hash: digest, accepted_quote_hash: digest,
  budget_root_id: 'bud1', runtime_version: RUNTIME_VERSION, tool_version: TOOL_VERSION,
  transport: 'synthetic', gateway_protocol: WIRE_PROTOCOL, model_id: MODEL_ID,
  max_output_tokens: 512, deadline_ms: Date.now() + 60_000, message,
});

// The binding message is the single immutable work command dispatched to the
// funded model. A blank-rendering message dispatches a paid run with no task,
// and a lone surrogate has no UTF-8 encoding, so the text the model receives
// is not the text the binding hash was taken over. The preference path
// already refuses both for its task text.
test('parseBinding refuses a blank-rendering work command', () => {
  for (const message of ['   ', '\n\t ', '\u200b', '\u2060\ufeff', ' \u200b ', '\u200c', '\u200d', '\u00ad', '\u2800', '\u202e', '\u0000', '\uFFF9', '\uFFFA\uFFFB', '\u{13430}', '\u{1343F}']) {
    assert.throws(() => parseBinding(binding(message)), Error, JSON.stringify(message));
  }
});

test('parseBinding refuses a work command with a lone surrogate', () => {
  for (const message of ['\uD800x', 'x\uDC00']) {
    assert.throws(() => parseBinding(binding(message)), Error, JSON.stringify(message));
  }
});

test('parseBinding still accepts a visible work command', () => {
  assert.equal(parseBinding(binding('Run the bounded check.')).message, 'Run the bounded check.');
  assert.equal(parseBinding(binding('  padded task  ')).message, '  padded task  ');
  // Invisible format controls inside visible text stay allowed; only a
  // command with nothing visible at all is refused.
  assert.equal(parseBinding(binding('Run \uFFF9the check.')).message, 'Run \uFFF9the check.');
});

test('an old admitted blank-rendering binding stays readable and abortable, fresh dispatch is refused', async () => {
  const old = binding('\u200b');
  const receipt = { submissionId: 'sub', uid: 'original', acceptedAt: '2026-12-01T00:00:00.000Z' };
  const calls = { prepare: 0, dispatch: 0, admission: 0, stop: 0, abort: 0 };
  const authority = {
    resolveWork: async () => old,
    prepareDispatch: async () => { calls.prepare++; },
    recordAdmission: async () => { calls.admission++; },
    readAdmission: async () => receipt,
    stop: async () => { calls.stop++; },
  } as unknown as NativeAuthority;
  const bridge = new NativeRuntimeBridge(authority, () => ({
    async dispatch() { calls.dispatch++; return receipt; },
    async read() { return 'retained transcript'; },
    async abort() { calls.abort++; },
  }));
  await assert.rejects(bridge.send(old.binding_ref));
  assert.deepEqual(
    { prepare: calls.prepare, dispatch: calls.dispatch, admission: calls.admission },
    { prepare: 0, dispatch: 0, admission: 0 });
  assert.equal(await bridge.read(old.binding_ref, receipt.submissionId), 'retained transcript');
  await bridge.abort(old.binding_ref);
  assert.equal(calls.stop, 1);
  assert.equal(calls.abort, 1);
  assert.equal(old.message, '\u200b');
});
