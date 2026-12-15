import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import {
  normalizeContext,
  type SimpleStreamOptions,
  type Tool,
} from '@earendil-works/pi-ai';
import { canonicalJson, sha256 } from '../src/contracts.ts';
import { nativeExecutionInstrumentation } from '../src/execution-context.ts';
import { NATIVE_RESEARCH_EMPTY_ROSTER } from '../src/native-research-contract.ts';
import {
  PRIVATE_AGENT_OWNER,
  PRIVATE_AGENT_PROTOCOL,
  PRIVATE_AGENT_MESSAGE,
  PRIVATE_AGENT_SYSTEM,
  PRIVATE_AGENT_STATUS,
  privateAgentConversation,
  type PrivateAgentAuthority,
  type PrivateAgentBinding,
  type PrivateAgentReceipt,
} from '../src/private-agent-contract.ts';
import { PrivateAgentBridge } from '../src/private-agent-bridge.ts';
import { privateAgentProvider } from '../src/private-agent-provider.ts';
const task = JSON.parse(
  readFileSync(
    new URL('./fixtures/flue-2.3.0-task.json', import.meta.url),
    'utf8',
  ),
) as Tool;

async function fixture() {
  const selector = {
    owner_id: 'owner',
    project_id: 'project',
    room_id: 'room',
    run_id: 'run',
    run_epoch: 1,
  };
  const payload = {
    version: PRIVATE_AGENT_PROTOCOL,
    runtime_owner: PRIVATE_AGENT_OWNER,
    selector,
    owner_hash: await sha256('owner'),
    binding_ref: 'binding',
    conversation_id: privateAgentConversation(selector),
    delivery_key: 'delivery',
    deadline_ms: Date.now() + 120_000,
  };
  const binding: PrivateAgentBinding = {
    ...payload,
    binding_hash: await sha256(canonicalJson(payload)),
  };
  const receipt: PrivateAgentReceipt = {
    version: PRIVATE_AGENT_PROTOCOL,
    binding_hash: binding.binding_hash,
    state: 'succeeded',
    result_ref: await sha256('result'),
  };
  let effects = 0;
  const native: PrivateAgentAuthority = {
    resolve: async () => binding,
    resolveConversation: async () => binding,
    admitted: async () => {},
    admission: async () => null,
    stop: async () => {},
    execute: async () => {
      effects++;
      return structuredClone(receipt);
    },
  };
  const provider = privateAgentProvider(() => native),
    model = provider.getModels()[0],
    instrumentation = nativeExecutionInstrumentation();
  const context = () =>
    normalizeContext({
      systemPrompt:
        PRIVATE_AGENT_SYSTEM +
        '\n\n' +
        NATIVE_RESEARCH_EMPTY_ROSTER +
        '\n\nDate: Mon, Nov 23, 2026',
      tools: [structuredClone(task)],
      messages: [
        { role: 'user', content: PRIVATE_AGENT_MESSAGE, timestamp: 0 },
      ],
    });
  const invoke = (value = context(), options?: SimpleStreamOptions) =>
    instrumentation.interceptor(
      { type: 'model', turnId: 'transient' },
      { instanceId: binding.conversation_id },
      () => provider.streamSimple(model, value, options ?? {}).result(),
    );
  return {
    selector,
    binding,
    receipt,
    native,
    context,
    invoke,
    effects: () => effects,
  };
}

test('private dispatch sends only fixed instructions and opaque initial data', async () => {
  const f = await fixture();
  const bridge = new PrivateAgentBridge(f.native, (id) => ({
    async dispatch(input) {
      assert.equal(id, f.binding.conversation_id);
      assert.equal(input.message, PRIVATE_AGENT_MESSAGE);
      assert.deepEqual(input.initialData, {
        binding_ref: f.binding.binding_ref,
        binding_hash: f.binding.binding_hash,
      });
      assert.equal(input.idempotencyKey, f.binding.delivery_key);
      return {
        submissionId: 'submission',
        acceptedAt: '2026-11-23T00:00:00Z',
        uid: 'uid',
      };
    },
    async read() {
      return {};
    },
    async abort() {},
  }));
  await bridge.send(f.selector);
  const output = await f.invoke();
  assert.equal(output.stopReason, 'stop');
  assert.deepEqual(output.content, [
    { type: 'text', text: PRIVATE_AGENT_STATUS },
  ]);
  assert.equal(f.effects(), 1);
});

for (const mutation of [
  'prompt',
  'missing-dispatch',
  'tools',
  'override',
  'extra-output',
  'native-error',
  'binding',
] as const) {
  test(`private runtime rejects ${mutation} without persisting private error content`, async () => {
    const f = await fixture();
    let context = f.context();
    let options: SimpleStreamOptions | undefined;
    if (mutation === 'prompt')
      context.messages.push({
        role: 'user',
        content: 'PRIVATE_SENTINEL_9247',
        timestamp: 1,
      });
    if (mutation === 'missing-dispatch')
      context.messages = context.messages.filter(
        (message) => message.role === 'system',
      );
    if (mutation === 'tools')
      context = normalizeContext({
        systemPrompt: 'untrusted',
        tools: [],
        messages: [
          { role: 'user', content: PRIVATE_AGENT_MESSAGE, timestamp: 0 },
        ],
      });
    if (mutation === 'override') options = { apiKey: 'PRIVATE_SENTINEL_9247' };
    if (mutation === 'extra-output')
      f.native.execute = async () => ({
        ...f.receipt,
        output: 'PRIVATE_SENTINEL_9247',
      });
    if (mutation === 'native-error')
      f.native.execute = async () => {
        throw new Error('PRIVATE_SENTINEL_9247');
      };
    if (mutation === 'binding')
      f.native.resolveConversation = async () => ({
        ...f.binding,
        system_instructions: 'PRIVATE_SENTINEL_9247',
      });
    const result = await f.invoke(context, options);
    assert.equal(result.stopReason, 'error');
    assert.equal(result.errorMessage, 'PRIVATE_ROOM_RUNTIME_UNAVAILABLE');
    assert.ok(!JSON.stringify(result).includes('PRIVATE_SENTINEL_9247'));
    if (
      ['prompt', 'missing-dispatch', 'tools', 'override', 'binding'].includes(
        mutation,
      )
    )
      assert.equal(f.effects(), 0);
  });
}

for (const operation of ['send', 'read', 'abort'] as const) {
  test(`private ${operation} rejects a native binding for another room`, async () => {
    const f = await fixture();
    const selector = { ...f.selector, room_id: 'foreign' };
    const { binding_hash: _hash, ...original } = f.binding;
    const payload = {
      ...original,
      selector,
      conversation_id: privateAgentConversation(selector),
    };
    f.native.resolve = async () => ({
      ...payload,
      binding_hash: await sha256(canonicalJson(payload)),
    });
    let conversationReads = 0;
    const bridge = new PrivateAgentBridge(f.native, () => {
      conversationReads++;
      throw new Error('unexpected_conversation_access');
    });
    await assert.rejects(
      bridge[operation](f.selector),
      /PRIVATE_ROOM_RUNTIME_SCOPE_CHANGED/,
    );
    assert.equal(conversationReads, 0);
  });
}
