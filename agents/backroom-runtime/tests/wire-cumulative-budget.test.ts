import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeContext, type Api, type Model, type Tool, type TranscriptContext } from '@earendil-works/pi-ai';
import {
  MODEL_ID, PROVIDER_ID, RUNTIME_VERSION, TOOL_VERSION, WIRE_PROTOCOL,
  sha256, type NativeWorkBinding,
} from '../src/contracts.ts';
import { prepareModelRequest } from '../src/wire.ts';

const model = {
  id: MODEL_ID, name: MODEL_ID, api: WIRE_PROTOCOL, provider: PROVIDER_ID,
  baseUrl: 'https://native.invalid', reasoning: false, input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_384, maxTokens: 2048,
} as unknown as Model<Api>;

async function makeBinding(): Promise<{ binding: NativeWorkBinding; hash: string }> {
  const digest = await sha256('wire-budget-fixture');
  return {
    hash: digest,
    binding: {
      version: 'spawn.native-runtime-binding.v1', binding_ref: 'binding_wire_budget',
      tenant_id: 'tenant_1', room_id: 'room_1', work_id: 'work_1', command_id: 'command_1',
      actor_id: 'actor_1', authority_ref: 'authority_1', accepted_plan_hash: digest,
      accepted_quote_hash: digest, budget_root_id: 'budget_1', runtime_version: RUNTIME_VERSION,
      tool_version: TOOL_VERSION, transport: 'synthetic', gateway_protocol: WIRE_PROTOCOL,
      model_id: MODEL_ID, max_output_tokens: 512, deadline_ms: Date.now() + 60_000,
      message: 'Run bounded check.',
    },
  };
}

// Count how many times prepareModelRequest reads one property through a
// Proxy descriptor trap. On the base code every repeated reference is read
// (and joined into the wire text) before the size check runs; a cumulative
// budget must refuse after the first few reads instead.
function countingProxy<T extends object>(target: T, counted: string, counter: { reads: number }): T {
  return new Proxy(target, {
    getOwnPropertyDescriptor(inner, prop) {
      if (prop === counted) counter.reads++;
      return Reflect.getOwnPropertyDescriptor(inner, prop);
    },
  });
}

test('prepareModelRequest refuses repeated shared message text before expanding it', async () => {
  const { binding, hash } = await makeBinding();
  const big = 'x'.repeat(100_000);
  const counter = { reads: 0 };
  // 5,000 messages sharing one 100k string: the base code joins ~500M
  // characters into the wire text and only then fails the byte check.
  const message = countingProxy({ role: 'user', content: big, timestamp: 0 }, 'content', counter);
  const context = { messages: Array.from({ length: 5_000 }, () => message) } as unknown as TranscriptContext;
  await assert.rejects(prepareModelRequest(binding, hash, 'root', model, context),
    /NATIVE_REQUEST_TOO_LARGE/);
  assert.ok(counter.reads <= 3, `expected refusal after a few reads, got ${counter.reads}`);
});

test('prepareModelRequest refuses repeated shared text parts before joining them', async () => {
  const { binding, hash } = await makeBinding();
  const counter = { reads: 0 };
  const part = countingProxy({ type: 'text', text: 'y'.repeat(100_000) }, 'text', counter);
  const context = {
    messages: [{ role: 'user', content: Array.from({ length: 200 }, () => part), timestamp: 0 }],
  } as unknown as TranscriptContext;
  await assert.rejects(prepareModelRequest(binding, hash, 'root', model, context),
    /NATIVE_REQUEST_TOO_LARGE/);
  assert.ok(counter.reads <= 3, `expected refusal after a few reads, got ${counter.reads}`);
});

test('prepareModelRequest still accepts a large legitimate request and replaced sections', async () => {
  const { binding, hash } = await makeBinding();
  const context = normalizeContext({
    systemPrompt: 'System instructions.',
    messages: [{ role: 'user', content: 'z'.repeat(100_000), timestamp: 0 }],
  });
  const request = await prepareModelRequest(binding, hash, 'root', model, context);
  assert.ok(request.wire_bytes <= 131_072);

  // A huge section that a later system message replaces never reaches the
  // wire, so it must not count against the cumulative budget.
  const replaced = {
    messages: [
      { role: 'system', content: 'Base.', sections: { note: 's'.repeat(200_000) }, timestamp: 0 },
      { role: 'system', content: '', sections: { note: 'small' }, timestamp: 0 },
      { role: 'user', content: 'Hello', timestamp: 0 },
    ],
  } as unknown as TranscriptContext;
  const second = await prepareModelRequest(binding, hash, 'root', model, replaced);
  assert.ok(second.wire_text.includes('small'));
  assert.ok(!second.wire_text.includes('ssss'));
});

test('empty system sections do not reduce the wire budget for a nearly full request', async () => {
  const { binding, hash } = await makeBinding();
  const user = { role: 'user' as const, content: 'x'.repeat(130_800), timestamp: 0 };
  const sections = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`section-${i}`, '']));
  const system = { role: 'system' as const, content: 'System.', timestamp: 0 };
  const unchanged = await prepareModelRequest(binding, hash, 'root', model,
    normalizeContext({ messages: [system, user] }));
  const withEmptySections = await prepareModelRequest(binding, hash, 'root', model,
    normalizeContext({ messages: [{ ...system, sections }, user] }));
  assert.ok(unchanged.wire_bytes > 130_800 && unchanged.wire_bytes <= 131_072);
  assert.equal(withEmptySections.wire_text, unchanged.wire_text);
});

test('wire tool validation, budgeting and serialization use the same declaration values', async () => {
  const { binding, hash } = await makeBinding();
  const reads = { name: 0, description: 0, parameters: 0 };
  const parameters = { type: 'object', properties: {} };
  const tool = {
    get name() { reads.name++; return 'lookup'; },
    get description() { return ++reads.description <= 2 ? 'Look up a record' : null; },
    get parameters() { reads.parameters++; return parameters; },
  } as unknown as Tool;
  const context = normalizeContext({
    tools: [tool], messages: [{ role: 'user', content: 'Look it up.', timestamp: 0 }],
  });
  const request = await prepareModelRequest(binding, hash, 'root', model, context);
  assert.deepEqual(JSON.parse(request.wire_text).tools, [{
    type: 'function', function: { name: 'lookup', description: 'Look up a record', parameters },
  }]);
  assert.deepEqual(reads, { name: 1, description: 1, parameters: 1 });
});

test('tool replay preserves replacement order and reads only retained definitions', async () => {
  const { binding, hash } = await makeBinding();
  const obsolete = (name: string): Tool => ({
    name,
    get description(): never { throw new Error('obsolete description'); },
    get parameters(): never { throw new Error('obsolete parameters'); },
  });
  const retained = (name: string, description: string) => ({
    name, description, parameters: { type: 'object' },
  }) as Tool;
  const context = normalizeContext({ messages: [
    { role: 'system', content: '', timestamp: 0,
      toolsAdded: [obsolete('first'), obsolete('second'), retained('third', 'Third')] },
    { role: 'system', content: '', timestamp: 1, toolsRemoved: [{ name: 'second' }],
      toolsAdded: [retained('first', 'Replaced'), retained('second', 'Readded')] },
    { role: 'user', content: 'Choose a tool.', timestamp: 2 },
  ] });
  const request = await prepareModelRequest(binding, hash, 'root', model, context);
  assert.deepEqual(JSON.parse(request.wire_text).tools, [
    { type: 'function', function: retained('first', 'Replaced') },
    { type: 'function', function: retained('third', 'Third') },
    { type: 'function', function: retained('second', 'Readded') },
  ]);
});
