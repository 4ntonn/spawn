import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeContext, type Api, type AssistantMessage, type Model, type TranscriptContext } from '@earendil-works/pi-ai';
import { MODEL_ID, WIRE_PROTOCOL, bindingIdentity, sha256, type NativeAuthority } from '../src/contracts.ts';
import { nativeExecutionInstrumentation } from '../src/execution-context.ts';
import { nativeFundedProvider } from '../src/provider.ts';
import { prepareModelRequest } from '../src/wire.ts';
import { fixtureBinding } from './native-fixture.ts';

type WireMessage = { role: string; content: string | null; tool_calls?: unknown[] };
const wireMessages = (wireText: string) => (JSON.parse(wireText) as { messages: WireMessage[] }).messages;

// The chat-completions wire accepts an assistant message only with text or with tool calls.
function assertEveryAssistantMessageIsSendable(messages: WireMessage[]) {
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    assert.ok((typeof message.content === 'string' && message.content.length > 0) ||
      (Array.isArray(message.tool_calls) && message.tool_calls.length > 0),
    `unsendable assistant message on the wire: ${JSON.stringify(message)}`);
  }
}

const completion = (id: string, text: string) => JSON.stringify({ id, model: MODEL_ID,
  choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 3, completion_tokens: 1 } });

// A provider whose authority answers each call with the next scripted reply and keeps the wire it was sent.
async function scriptedProvider(name: string, replies: ((request: { request_key: string; wire_sha256: string }) => unknown)[]) {
  const binding = await fixtureBinding(name);
  const identity = await bindingIdentity(binding);
  const wires: string[] = [];
  const authority = {
    resolveConversation: async () => binding,
    executeModel: async (request: { request_key: string; wire_sha256: string; wire_text: string }) => {
      wires.push(request.wire_text);
      return replies[wires.length - 1](request);
    },
  } as unknown as NativeAuthority;
  const provider = nativeFundedProvider(() => authority);
  const model = provider.getModels().find(item => item.id === MODEL_ID)!;
  const call = (messages: unknown[]) => nativeExecutionInstrumentation().interceptor(
    { type: 'model', turnId: `${name}-${wires.length}` } as never, { instanceId: identity.conversation_id } as never,
    async () => provider.streamSimple(model, normalizeContext({ systemPrompt: 'Sealed task', messages: messages as never }), {}).result());
  return { call, wires };
}

const recorded = async (request: { request_key: string; wire_sha256: string }, httpStatus: number, responseText: string) => ({
  protocol: WIRE_PROTOCOL, request_key: request.request_key, wire_sha256: request.wire_sha256,
  operation_id: 'op_1', operation_ordinal: 0, hold_ref: 'hold_1', state: 'recorded', provenance: 'synthetic',
  http_status: httpStatus, response_text: responseText, response_sha256: await sha256(responseText),
  provider_request_id: 'gen_provider_1', receipt_ref: 'receipt_1', cost_micro_usd: '0', accounting: 'settled',
});

test('the turn the provider records for a refused call is not replayed on the next request', async () => {
  const { call, wires } = await scriptedProvider('unreplayable_error', [
    // The authority cannot say what happened to the first call.
    request => ({ protocol: WIRE_PROTOCOL, request_key: request.request_key, wire_sha256: request.wire_sha256,
      operation_id: 'op_1', operation_ordinal: 0, hold_ref: 'hold_1', state: 'unknown', accounting: 'held' }),
    request => recorded(request, 200, completion('gen_provider_1', 'done')),
  ]);
  const first = { role: 'user', content: 'first question', timestamp: 1 };
  const failed = await call([first]);
  assert.equal(failed.stopReason, 'error');
  assert.equal(failed.errorMessage, 'NATIVE_EFFECT_OUTCOME_UNKNOWN');
  assert.deepEqual(failed.content, []);

  const reply = await call([first, failed, { role: 'user', content: 'try again', timestamp: 2 }]);
  assert.equal(reply.stopReason, 'stop');
  const messages = wireMessages(wires[1]);
  assertEveryAssistantMessageIsSendable(messages);
  assert.deepEqual(messages.map(message => message.role), ['system', 'user', 'user']);
  assert.deepEqual(messages.slice(1).map(message => message.content), ['first question', 'try again']);
});

test('the turn recorded for a context overflow is not replayed either', async () => {
  const overflow = JSON.stringify({ error: { code: 'context_length_exceeded', message: 'overflow' } });
  const { call, wires } = await scriptedProvider('unreplayable_overflow', [
    request => recorded(request, 400, overflow),
    request => recorded(request, 200, completion('gen_provider_1', 'done')),
  ]);
  const first = { role: 'user', content: 'long question', timestamp: 1 };
  const failed = await call([first]);
  assert.equal(failed.stopReason, 'error');
  assert.match(failed.errorMessage ?? '', /^NATIVE_CONTEXT_LENGTH_EXCEEDED: /);

  await call([first, failed, { role: 'user', content: 'shorter question', timestamp: 2 }]);
  const messages = wireMessages(wires[1]);
  assertEveryAssistantMessageIsSendable(messages);
  assert.deepEqual(messages.map(message => message.role), ['system', 'user', 'user']);
});

test('a tool result whose call belonged to a dropped turn is left out with that turn', async () => {
  const { call, wires } = await scriptedProvider('unreplayable_orphan', [
    request => recorded(request, 200, completion('gen_provider_1', 'done')),
  ]);
  const reply = await call([
    { role: 'user', content: 'read the file', timestamp: 1 },
    { role: 'assistant', stopReason: 'error', timestamp: 2,
      content: [{ type: 'toolCall', id: 'call_1', name: 'native_read_v1', arguments: { path: 'a.txt' } }] },
    { role: 'toolResult', toolCallId: 'call_1', toolName: 'native_read_v1', isError: false, timestamp: 3,
      content: [{ type: 'text', text: 'file text' }] },
    { role: 'user', content: 'try again', timestamp: 4 },
  ]);
  assert.equal(reply.stopReason, 'stop');
  const messages = wireMessages(wires[0]);
  assertEveryAssistantMessageIsSendable(messages);
  assert.deepEqual(messages.map(message => message.role), ['system', 'user', 'user']);
  assert.deepEqual(messages.slice(1).map(message => message.content), ['read the file', 'try again']);
});

async function wireFor(name: string, messages: unknown[]) {
  const binding = await fixtureBinding(name);
  const identity = await bindingIdentity(binding);
  const model = nativeFundedProvider(() => ({}) as NativeAuthority).getModels().find(item => item.id === MODEL_ID) as Model<Api>;
  const request = await prepareModelRequest(binding, identity.binding_hash, 'root', model,
    { messages } as unknown as TranscriptContext);
  return wireMessages(request.wire_text);
}

const turn = (stopReason: AssistantMessage['stopReason'], content: unknown[]) =>
  ({ role: 'assistant', content, stopReason, timestamp: 0 });
const user = (content: string) => ({ role: 'user', content, timestamp: 0 });

test('prepareModelRequest leaves out aborted, errored and empty assistant turns and keeps every other turn', async () => {
  const call = { type: 'toolCall', id: 'call_1', name: 'native_read_v1', arguments: { path: 'a.txt' } };
  for (const [label, unreplayable] of [
    ['aborted, no content', turn('aborted', [])],
    ['errored, no content', turn('error', [])],
    ['aborted with a partial reply', turn('aborted', [{ type: 'text', text: 'partial' }])],
    ['errored with a partial tool call', turn('error', [call])],
    ['completed with no content', turn('stop', [])],
    ['completed with empty text', turn('stop', [{ type: 'text', text: '' }])],
    ['cut off before any text', turn('length', [])],
  ] as const) {
    const messages = await wireFor('unreplayable_direct', [user('one'), unreplayable, user('two')]);
    assertEveryAssistantMessageIsSendable(messages);
    assert.deepEqual(messages, [{ role: 'user', content: 'one' }, { role: 'user', content: 'two' }], label);
  }

  const kept = await wireFor('unreplayable_direct', [
    user('one'), turn('stop', [{ type: 'text', text: 'answer' }]),
    user('two'), turn('toolUse', [call]),
    { role: 'toolResult', toolCallId: 'call_1', toolName: 'native_read_v1', isError: false, content: 'file text', timestamp: 0 },
    turn('length', [{ type: 'text', text: 'cut off' }]),
  ]);
  assertEveryAssistantMessageIsSendable(kept);
  assert.deepEqual(kept.map(message => [message.role, message.content, message.tool_calls?.length ?? 0]), [
    ['user', 'one', 0], ['assistant', 'answer', 0], ['user', 'two', 0], ['assistant', null, 1],
    ['tool', 'file text', 0], ['assistant', 'cut off', 0],
  ]);
});
