import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import * as v from 'valibot';
import { isContextOverflow, normalizeContext } from '@earendil-works/pi-ai';
import { NativeRuntimeBridge, type RuntimeConversation } from '../src/bridge.ts';
import { bindingIdentity, canonicalJson, interruptible, parseBinding, receiptSchema, sha256, type NativeDispatchReceipt, type NativeWorkBinding } from '../src/contracts.ts';
import { nativeExecutionInstrumentation, withNativeCallSite } from '../src/execution-context.ts';
import { nativeFundedProvider } from '../src/provider.ts';
import { assistantFromResponse, prepareModelRequest } from '../src/wire.ts';
import { MemoryFixtureStore, SyntheticNativeAuthority, fixtureBinding, type FixtureScenario } from './native-fixture.ts';

async function setup(name: string, scenario: FixtureScenario = 'text', overrides: Partial<NativeWorkBinding> = {}) {
  const binding = await fixtureBinding(name, overrides);
  const native = new SyntheticNativeAuthority(new MemoryFixtureStore());
  native.configure(binding, scenario);
  const identity = await bindingIdentity(binding);
  await native.prepareDispatch(identity);
  const provider = nativeFundedProvider(() => native);
  const model = provider.getModels()[0];
  const instrumentation = nativeExecutionInstrumentation();
  const flue = { instanceId: identity.conversation_id };
  const context = normalizeContext({ systemPrompt: 'Sealed task',
    messages: [{ role: 'user', content: 'same text', timestamp: 100 }] });
  const invoke = (turnId = 'transient-turn', toolCallId?: string) => {
    const call = () => instrumentation.interceptor({ type: 'model', turnId }, flue,
      async () => provider.streamSimple(model, context, {}).result());
    return toolCallId
      ? instrumentation.interceptor({ type: 'tool', toolName: 'native_summarize_v1', toolCallId }, flue,
          () => withNativeCallSite('summary:0', call))
      : call();
  };
  return { binding, native, identity, provider, model, context, invoke, instrumentation, flue };
}

test('live, foreign protocol, and unsupported tool versions fail closed', async () => {
  const binding = await fixtureBinding('gated');
  for (const change of [
    { transport: 'live' }, { gateway_protocol: 'chat' }, { tool_version: 'spawn.native-tools.v2' },
  ]) assert.throws(() => parseBinding({ ...binding, ...change }));
});

test('identical text in separately funded commands has distinct work and model identities', async () => {
  const first = await setup('one');
  const other = await fixtureBinding('two', { work_id: first.binding.work_id, message: first.binding.message });
  const identity = await bindingIdentity(other);
  const a = await prepareModelRequest(first.binding, first.identity.binding_hash, 'root', first.model, first.context);
  const b = await prepareModelRequest(other, identity.binding_hash, 'root', first.model, first.context);
  assert.equal(a.wire_sha256, b.wire_sha256);
  assert.notEqual(a.request_key, b.request_key);
  assert.notEqual(first.identity.conversation_id, identity.conversation_id);
});

test('a provider restart with a new transient Flue turn recovers the original operation and response', async () => {
  const value = await setup('replay');
  const first = await value.invoke('turn-before-restart');
  const second = await value.invoke('turn-after-restart');
  assert.equal(first.responseId, second.responseId);
  const state = value.native.snapshot(value.binding.binding_ref);
  assert.equal(state.effects.length, 1);
  assert.equal(state.effects[0].result.operation_ordinal, 0);
  assert.equal(state.effects[0].request.wire_sha256, await sha256(state.effects[0].request.wire_text));
  assert.equal(state.effects[0].result.state, 'recorded');
});

test('two identical summaries use distinct original tool calls; replay of one remains idempotent', async () => {
  const value = await setup('two_summaries');
  const first = await value.invoke('a1', 'original_tool_a');
  const second = await value.invoke('b1', 'original_tool_b');
  const replay = await value.invoke('a2', 'original_tool_a');
  assert.notEqual(first.responseId, second.responseId);
  assert.equal(first.responseId, replay.responseId);
  const effects = value.native.snapshot(value.binding.binding_ref).effects;
  assert.equal(effects.length, 2);
  assert.equal(effects[0].request.wire_sha256, effects[1].request.wire_sha256);
  assert.deepEqual(effects.map(effect => effect.result.operation_ordinal).sort(), [0, 1]);
});

test('a delegate replay keeps its original tool identity when Flue regenerates a task id', async () => {
  const value = await setup('delegate_replay');
  const delegate = (toolCallId: string, taskId: string) => value.instrumentation.interceptor(
    { type: 'tool', toolName: 'task', toolCallId }, value.flue,
    () => value.instrumentation.interceptor({ type: 'task', taskId }, value.flue,
      () => value.invoke(taskId)));
  const first = await delegate('original_delegate_a', 'transient_a1');
  const second = await delegate('original_delegate_b', 'transient_b1');
  const replay = await delegate('original_delegate_a', 'transient_a2');
  assert.equal(first.responseId, replay.responseId);
  assert.notEqual(first.responseId, second.responseId);
  assert.equal(value.native.snapshot(value.binding.binding_ref).effects.length, 2);
});

test('the recorded context error is recognized by the pinned Flue overflow classifier', async () => {
  const value = await setup('overflow_contract');
  const message = assistantFromResponse(JSON.stringify({ id: 'provider_original',
    error: { code: 'context_length_exceeded', message: 'synthetic overflow' } }), value.model, 400);
  assert.equal(isContextOverflow(message, value.model.contextWindow), true);
});

test('duplicate provider tool ids cannot collapse two independent original tool calls', async () => {
  const value = await setup('duplicate_tool_ids');
  const call = { id: 'same_original', type: 'function',
    function: { name: 'native_summarize_v1', arguments: '{"text":"same text"}' } };
  const response = JSON.stringify({ id: 'provider_original', model: value.model.id,
    choices: [{ message: { role: 'assistant', content: null, tool_calls: [call, call] }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 100, completion_tokens: 20 } });
  assert.throws(() => assistantFromResponse(response, value.model), /NATIVE_TOOL_CALL_ID_INVALID/);
});

test('an expired native deadline refuses a provider attempt before admission', async () => {
  const value = await setup('expired', 'text', { deadline_ms: Date.now() - 1 });
  const message = await value.invoke();
  assert.equal(message.errorMessage, 'NATIVE_MODEL_DEADLINE_EXCEEDED');
  assert.equal(value.native.snapshot(value.binding.binding_ref).effects.length, 0);
});

test('a deadline crossed after native completion rejects delivery and retains the original evidence', async () => {
  const value = await setup('deadline_after_await');
  const originalExecute = value.native.executeModel.bind(value.native);
  const realNow = Date.now;
  let now = realNow();
  value.native.executeModel = async request => {
    const result = await originalExecute(request);
    now = value.binding.deadline_ms;
    return result;
  };
  try {
    Date.now = () => now;
    const message = await value.invoke();
    assert.equal(message.errorMessage, 'NATIVE_MODEL_DEADLINE_EXCEEDED');
    const effects = value.native.snapshot(value.binding.binding_ref).effects;
    assert.equal(effects.length, 1);
    assert.equal(effects[0].result.state, 'recorded');
    assert.equal(effects[0].result.accounting, 'settled');
  } finally {
    Date.now = realNow;
  }
});

test('unknown original retains its hold and blocks a changed request', async () => {
  const value = await setup('unknown', 'unknown');
  const original = await value.invoke();
  assert.equal(original.stopReason, 'error');
  assert.equal(original.errorMessage, 'NATIVE_EFFECT_OUTCOME_UNKNOWN');
  value.context.messages.push({ role: 'user', content: 'new attempt', timestamp: 200 });
  const repeat = await value.invoke('different-turn');
  assert.equal(repeat.errorMessage, 'NATIVE_ORIGINAL_UNRESOLVED');
  const effects = value.native.snapshot(value.binding.binding_ref).effects;
  assert.equal(effects.length, 1);
  assert.equal(effects[0].result.accounting, 'held');
});

test('tampered original bytes cannot become a successful model response', async () => {
  const value = await setup('tampered', 'tampered');
  const message = await value.invoke();
  assert.equal(message.stopReason, 'error');
  assert.equal(message.errorMessage, 'NATIVE_RESPONSE_HASH_MISMATCH');
  const effects = value.native.snapshot(value.binding.binding_ref).effects;
  assert.equal(effects.length, 1);
  assert.equal(effects[0].result.state, 'recorded');
  assert.equal(effects[0].result.accounting, 'settled');
});

test('model dispatch outside the native execution scope is refused', async () => {
  const value = await setup('no_context');
  assert.throws(() => value.provider.streamSimple(value.model, value.context, {}), /NATIVE_MODEL_CONTEXT_REQUIRED/);
  assert.equal(value.native.snapshot(value.binding.binding_ref).effects.length, 0);
});

test('changing model or adding unsupported images is refused before native admission', async () => {
  const value = await setup('unsupported');
  await assert.rejects(prepareModelRequest(value.binding, value.identity.binding_hash, 'root',
    { ...value.model, provider: 'openai' }, value.context), /NATIVE_MODEL_NOT_QUALIFIED/);
  const image = normalizeContext({ messages: [{ role: 'user', timestamp: 0,
    content: [{ type: 'image', data: 'not-a-real-image', mimeType: 'image/png' }] }] });
  await assert.rejects(prepareModelRequest(value.binding, value.identity.binding_hash, 'root',
    value.model, image), /NATIVE_TEXT_CONTENT_REQUIRED/);
  assert.equal(value.native.snapshot(value.binding.binding_ref).effects.length, 0);
});

test('the funded wire honors smaller token limits and refuses provider credential or payload overrides', async () => {
  const value = await setup('options');
  const request = await prepareModelRequest(value.binding, value.identity.binding_hash, 'root',
    value.model, value.context, { maxTokens: 128, temperature: 0 });
  assert.equal(JSON.parse(request.wire_text).max_tokens, 128);
  assert.equal(JSON.parse(request.wire_text).temperature, 0);
  for (const options of [{ apiKey: 'unqualified' }, { headers: { authorization: 'unqualified' } },
    { onPayload: () => ({ model: 'unqualified' }) }]) {
    await assert.rejects(prepareModelRequest(value.binding, value.identity.binding_hash, 'root',
      value.model, value.context, options), /NATIVE_PROVIDER_OVERRIDE_NOT_QUALIFIED/);
  }
  assert.equal(value.native.snapshot(value.binding.binding_ref).effects.length, 0);
});

test('bridge persists intent before dispatch and recovers a lost acknowledgment without a second submission', async () => {
  const binding = await fixtureBinding('bridge');
  const native = new SyntheticNativeAuthority(new MemoryFixtureStore());
  native.configure(binding, 'lost_ack');
  const receipts = new Map<string, NativeDispatchReceipt>();
  const payloads = new Map<string, string>();
  let deliveries = 0;
  const conversation: RuntimeConversation = {
    async dispatch(input) {
      assert.ok(native.snapshot(binding.binding_ref).intent);
      const body = JSON.stringify(input);
      assert.equal(payloads.get(input.idempotencyKey) ?? body, body);
      payloads.set(input.idempotencyKey, body);
      const prior = receipts.get(input.idempotencyKey);
      if (prior) return { ...prior, deduplicated: true };
      deliveries++;
      const receipt = { submissionId: 'sub_original', acceptedAt: new Date().toISOString(), uid: 'instance_original' };
      receipts.set(input.idempotencyKey, receipt);
      return receipt;
    },
    async read(id) { return { submissionId: id }; },
    async abort() {},
  };
  const bridge = () => new NativeRuntimeBridge(native, () => conversation);
  await assert.rejects(bridge().send(binding.binding_ref), /FIXTURE_ACKNOWLEDGMENT_LOST/);
  const receipt = await bridge().send(binding.binding_ref);
  assert.equal(receipt.submissionId, 'sub_original');
  assert.equal(deliveries, 1);
  await assert.rejects(bridge().read(binding.binding_ref, 'sub_someone_else'), /NATIVE_SUBMISSION_MISMATCH/);
});

test('a v1 tool replay keeps its original schema and evidence after authority revocation', async () => {
  const value = await setup('tool_version');
  const request = { binding_ref: value.binding.binding_ref, binding_hash: value.identity.binding_hash,
    operation_id: 'original_tool', tool_version: value.binding.tool_version, evidence_ref: 'fixture_doc' };
  const first = await value.native.executeTool(request);
  await value.native.stop(value.binding.binding_ref);
  const second = await new SyntheticNativeAuthority(value.native.store).executeTool(request);
  assert.deepEqual(second, first);
  assert.equal(second.version, 'spawn.native-read-result.v1');
  await assert.rejects(value.native.executeTool({ ...request, operation_id: 'new_tool' }), /NATIVE_AUTHORITY_REVOKED/);
});

test('funded provider cleans up abort listeners and timers immediately when interrupted while executeModel hangs', async () => {
  const value = await setup('interrupt_cleanup', 'text', { deadline_ms: Date.now() + 40 });
  value.native.executeModel = () => new Promise(() => {});
  const controller = new AbortController();
  const result = await value.instrumentation.interceptor(
    { type: 'model', turnId: 'interrupt-deadline' },
    value.flue,
    () => value.provider.streamSimple(value.model, value.context, { signal: controller.signal }).result(),
  );
  assert.equal(result.stopReason, 'error');
  assert.equal(result.errorMessage, 'NATIVE_MODEL_DEADLINE_EXCEEDED');
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);

  const timersBefore = process.getActiveResourcesInfo().filter(name => name === 'Timeout').length;
  const abortController = new AbortController();
  const pending = interruptible(new Promise(() => {}), Date.now() + 60_000, abortController.signal);
  abortController.abort();
  await assert.rejects(pending, /NATIVE_MODEL_ABORTED/);
  assert.equal(process.getActiveResourcesInfo().filter(name => name === 'Timeout').length, timersBefore);

  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(interruptible(Promise.reject(new Error('LATE_FAILURE')), Date.now() + 60_000, preAborted.signal),
    /NATIVE_MODEL_ABORTED/);
  assert.equal(process.getActiveResourcesInfo().filter(name => name === 'Timeout').length, timersBefore);

  await assert.rejects(interruptible(Promise.resolve('late'), Date.now() - 1), /NATIVE_MODEL_DEADLINE_EXCEEDED/);
  await assert.rejects(interruptible(Promise.resolve('late'), Number.NaN), /NATIVE_MODEL_DEADLINE_EXCEEDED/);
  await assert.rejects(interruptible(Promise.reject(new Error('LATE_FAILURE')), Date.now() - 1),
    /NATIVE_MODEL_DEADLINE_EXCEEDED/);
  assert.equal(process.getActiveResourcesInfo().filter(name => name === 'Timeout').length, timersBefore);
});

test('interruptible re-arms its 60s timer instead of rejecting before a later deadline', async () => {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realNow = Date.now;
  let now = 1_000_000;
  const arms: { callback: () => void; delay: number }[] = [];
  globalThis.setTimeout = ((callback: () => void, delay?: number) => {
    arms.push({ callback, delay: delay ?? 0 });
    return arms.length;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = (() => {}) as typeof clearTimeout;
  Date.now = () => now;
  try {
    let resolvePending!: (value: string) => void;
    const pending = new Promise<string>(resolve => { resolvePending = resolve; });
    const result = interruptible(pending, now + 120_000);
    void result.catch(() => {});
    assert.equal(arms.length, 1);
    assert.equal(arms[0]?.delay, 60_000);
    now += 60_000;
    arms[0]?.callback();
    assert.equal(arms.length, 2);
    assert.equal(arms[1]?.delay, 60_000);
    resolvePending('done');
    assert.equal(await result, 'done');

    const expiring = interruptible(new Promise<string>(() => {}), now + 120_000);
    void expiring.catch(() => {});
    now += 60_000;
    arms[2]?.callback();
    now += 60_000;
    arms[3]?.callback();
    await assert.rejects(expiring, /NATIVE_MODEL_DEADLINE_EXCEEDED/);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    Date.now = realNow;
  }
});

test('interruptible does not leak its abort listener when the deadline passes before the timer arms', async () => {
  const realNow = Date.now;
  const now = 1_000_000;
  let reads = 0;
  // The pre-check read sees the deadline in the future; arm()'s re-read sees
  // it already passed, so finish() runs synchronously before the abort
  // listener is registered and its cleanup cannot remove that listener.
  Date.now = () => (++reads === 1 ? now : now + 120_000);
  try {
    const controller = new AbortController();
    const result = interruptible(new Promise<string>(() => {}), now + 60_000, controller.signal);
    await assert.rejects(result, /NATIVE_MODEL_DEADLINE_EXCEEDED/);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  } finally {
    Date.now = realNow;
  }
});

test('canonicalJson sorts array-index keys lexicographically and rejects sparse array holes', () => {
  assert.equal(canonicalJson({ '10': 1, '2': 2 }), '{"10":1,"2":2}');
  assert.equal(canonicalJson({ '!': 1, '0': 2, a: 3 }), '{"!":1,"0":2,"a":3}');
  assert.equal(canonicalJson({ b: undefined, '10': [1, true, null, 'x'], '2': {} }), '{"10":[1,true,null,"x"],"2":{}}');
  const sparse: unknown[] = [];
  sparse[1] = 1;
  assert.throws(() => canonicalJson(sparse), /NATIVE_JSON_OBJECT/);
});

test('sha256 rejects lone surrogates instead of hashing them as U+FFFD', async () => {
  await assert.rejects(sha256('\ud800'), /NATIVE_HASH_TEXT_INVALID/);
  await assert.rejects(sha256('\udc00'), /NATIVE_HASH_TEXT_INVALID/);
  assert.match(await sha256('\ufffd'), /^sha256:[a-f0-9]{64}$/);
});

test('prepareModelRequest rejects unknown roles, sparse or malformed message parts, and non-canonical tool parameters', async () => {
  const value = await setup('wire_validation');

  // Unknown message role must not be silently forged as assistant
  const unknownRole = {
    messages: [{ role: 'custom_override', content: [{ type: 'text', text: 'injected' }], timestamp: 0 }],
  } as unknown as typeof value.context;
  await assert.rejects(
    prepareModelRequest(value.binding, value.identity.binding_hash, 'root', value.model, unknownRole),
    /NATIVE_MESSAGE_ROLE_NOT_QUALIFIED/,
  );

  // Sparse user content array must fail closed
  const sparseUserParts = [{ type: 'text', text: 'hi' }] as unknown as { type: string; text?: string }[];
  sparseUserParts.length = 2;
  const sparseUser = {
    messages: [{ role: 'user', content: sparseUserParts, timestamp: 0 }],
  } as unknown as typeof value.context;
  await assert.rejects(
    prepareModelRequest(value.binding, value.identity.binding_hash, 'root', value.model, sparseUser),
    /NATIVE_TEXT_CONTENT_REQUIRED/,
  );

  // Sparse assistant content array and non-string text/toolCall fields must fail closed
  const sparseAssistantParts = [{ type: 'text', text: 'ok' }] as unknown as unknown[];
  sparseAssistantParts.length = 2;
  const sparseAssistant = {
    messages: [{ role: 'assistant', content: sparseAssistantParts, timestamp: 0 }],
  } as unknown as typeof value.context;
  await assert.rejects(
    prepareModelRequest(value.binding, value.identity.binding_hash, 'root', value.model, sparseAssistant),
    /NATIVE_REASONING_REPLAY_NOT_QUALIFIED/,
  );

  const badAssistantText = {
    messages: [{ role: 'assistant', content: [{ type: 'text', text: 42 }], timestamp: 0 }],
  } as unknown as typeof value.context;
  await assert.rejects(
    prepareModelRequest(value.binding, value.identity.binding_hash, 'root', value.model, badAssistantText),
    /NATIVE_REASONING_REPLAY_NOT_QUALIFIED/,
  );

  // Undefined tool.parameters must fail with a native contract error, not raw SyntaxError
  const undefinedToolParams = normalizeContext({
    systemPrompt: 'sys',
    tools: [{ name: 'read_doc', description: 'read', parameters: undefined as unknown as Record<string, unknown> }] as never,
    messages: [{ role: 'user', content: 'go', timestamp: 1 }],
  });
  await assert.rejects(
    prepareModelRequest(value.binding, value.identity.binding_hash, 'root', value.model, undefinedToolParams),
    /NATIVE_TOOL_PARAMETERS_INVALID/,
  );

  // Non-finite numbers and accessors in tool.parameters must not be silently coerced by JSON.stringify
  const nanToolParams = normalizeContext({
    systemPrompt: 'sys',
    tools: [{ name: 'read_doc', description: 'read', parameters: { type: 'object', default: Number.NaN } }] as never,
    messages: [{ role: 'user', content: 'go', timestamp: 1 }],
  });
  await assert.rejects(
    prepareModelRequest(value.binding, value.identity.binding_hash, 'root', value.model, nanToolParams),
    /NATIVE_JSON_NUMBER/,
  );

  let getterReads = 0;
  const accessorParams = {};
  Object.defineProperty(accessorParams, 'type', {
    enumerable: true,
    get() {
      getterReads++;
      return 'object';
    },
  });
  const getterToolParams = normalizeContext({
    systemPrompt: 'sys',
    tools: [{ name: 'read_doc', description: 'read', parameters: accessorParams }] as never,
    messages: [{ role: 'user', content: 'go', timestamp: 1 }],
  });
  await assert.rejects(
    prepareModelRequest(value.binding, value.identity.binding_hash, 'root', value.model, getterToolParams),
    /NATIVE_JSON_ACCESSOR/,
  );
  assert.equal(getterReads, 0);
});

test('receiptSchema rejects impossible calendar dates in acceptedAt and accepts real calendar dates', () => {
  const base = { submissionId: 'sub_1', uid: 'uid_1' };
  for (const invalid of [
    '2026-02-29T00:00:00Z',
    '2026-02-29 00:00:00Z',
    '2024-02-30 12:00:00+01:00',
    '1900-02-29T00:00:00Z',
    '2026-04-31T12:34:56.789Z',
    '2026-11-31T00:00:00Z',
    // isoTimestamp admits these offset forms, but Date.parse cannot read
    // them (NaN), so the receipt instant would be unusable downstream.
    '2026-12-09T00:00:00+00',
    '2026-12-09T00:00:00 +00:00',
  ]) {
    assert.throws(() => v.parse(receiptSchema, { ...base, acceptedAt: invalid }));
  }
  for (const valid of [
    '2026-11-12T00:00:00.000Z',
    '2024-02-29T23:59:59Z',
    '2024-02-29 12:00:00Z',
    '2024-02-29 12:00:00+01:00',
    '2000-02-29T00:00:00Z',
    '0050-06-15T00:00:00Z',
    '0000-02-29T00:00:00Z',
    '2026-12-09T00:00:00+00:00',
  ]) {
    assert.equal(v.parse(receiptSchema, { ...base, acceptedAt: valid }).acceptedAt, valid);
  }
});
