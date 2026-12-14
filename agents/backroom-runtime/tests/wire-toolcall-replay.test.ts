import assert from 'node:assert/strict';
import test from 'node:test';
import { type Api, type Model, type TranscriptContext } from '@earendil-works/pi-ai';
import {
  MODEL_ID, PROVIDER_ID, RUNTIME_VERSION, TOOL_VERSION, WIRE_PROTOCOL,
  sha256, type NativeWorkBinding,
} from '../src/contracts.ts';
import { prepareModelRequest } from '../src/wire.ts';

const model = {
  id: MODEL_ID,
  name: MODEL_ID,
  api: WIRE_PROTOCOL,
  provider: PROVIDER_ID,
  baseUrl: 'https://native.invalid',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_384,
  maxTokens: 2048,
} as unknown as Model<Api>;

async function makeBinding(): Promise<{ binding: NativeWorkBinding; hash: string }> {
  const digest = await sha256('wire-toolcall-replay-fixture');
  const binding: NativeWorkBinding = {
    version: 'spawn.native-runtime-binding.v1',
    binding_ref: 'binding_wire_replay',
    tenant_id: 'tenant_1',
    room_id: 'room_1',
    work_id: 'work_1',
    command_id: 'command_1',
    actor_id: 'actor_1',
    authority_ref: 'authority_1',
    accepted_plan_hash: digest,
    accepted_quote_hash: digest,
    budget_root_id: 'budget_1',
    runtime_version: RUNTIME_VERSION,
    tool_version: TOOL_VERSION,
    transport: 'synthetic',
    gateway_protocol: WIRE_PROTOCOL,
    model_id: MODEL_ID,
    max_output_tokens: 512,
    deadline_ms: Date.now() + 60_000,
    message: 'Run bounded check.',
  };
  return { binding, hash: digest };
}

test('prepareModelRequest validates assistant toolCall id, uniqueness, name, and object arguments on replay', async () => {
  const { binding, hash } = await makeBinding();

  const validContext = {
    messages: [
      { role: 'user', content: 'Hi', timestamp: 0 },
      {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'call_1', name: 'native_read_v1', arguments: { path: 'a.txt' } },
        ],
        timestamp: 0,
      },
      {
        role: 'toolResult', toolCallId: 'call_1', toolName: 'native_read_v1',
        content: 'contents', isError: false, timestamp: 0,
      },
    ],
  } as unknown as TranscriptContext;
  const req = await prepareModelRequest(binding, hash, 'root', model, validContext);
  assert.ok(req.wire_text.includes('"call_1"'));

  for (const badId of ['', ' ', 'bad id', '../call']) {
    const ctx = {
      messages: [
        { role: 'assistant', content: [{ type: 'toolCall', id: badId, name: 'native_read_v1', arguments: {} }], timestamp: 0 },
      ],
    } as unknown as TranscriptContext;
    await assert.rejects(
      prepareModelRequest(binding, hash, 'root', model, ctx),
      /NATIVE_TOOL_CALL_ID_INVALID/,
    );
  }

  const dupIdCtx = {
    messages: [
      {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'call_dup', name: 'native_read_v1', arguments: {} },
          { type: 'toolCall', id: 'call_dup', name: 'native_read_v1', arguments: {} },
        ],
        timestamp: 0,
      },
    ],
  } as unknown as TranscriptContext;
  await assert.rejects(
    prepareModelRequest(binding, hash, 'root', model, dupIdCtx),
    /NATIVE_TOOL_CALL_ID_INVALID/,
  );

  for (const badName of ['', '1invalid', 'bad-name', 'a'.repeat(65)]) {
    const ctx = {
      messages: [
        { role: 'assistant', content: [{ type: 'toolCall', id: 'call_1', name: badName, arguments: {} }], timestamp: 0 },
      ],
    } as unknown as TranscriptContext;
    await assert.rejects(
      prepareModelRequest(binding, hash, 'root', model, ctx),
      /NATIVE_TOOL_NAME_INVALID/,
    );
  }

  for (const badArgs of [null, [], 'raw', 42, true]) {
    const ctx = {
      messages: [
        { role: 'assistant', content: [{ type: 'toolCall', id: 'call_1', name: 'native_read_v1', arguments: badArgs }], timestamp: 0 },
      ],
    } as unknown as TranscriptContext;
    await assert.rejects(
      prepareModelRequest(binding, hash, 'root', model, ctx),
      /NATIVE_TOOL_ARGUMENTS_INVALID/,
    );
  }
});

test('prepareModelRequest fails closed with NATIVE_MESSAGE_ROLE_NOT_QUALIFIED on null or sparse messages', async () => {
  const { binding, hash } = await makeBinding();

  const nullMsgCtx = {
    messages: [{ role: 'user', content: 'Hi', timestamp: 0 }, null],
  } as unknown as TranscriptContext;
  await assert.rejects(
    prepareModelRequest(binding, hash, 'root', model, nullMsgCtx),
    /NATIVE_MESSAGE_ROLE_NOT_QUALIFIED/,
  );

  const sparseMessages = new Array(2);
  sparseMessages[0] = { role: 'user', content: 'Hi', timestamp: 0 };
  await assert.rejects(
    prepareModelRequest(binding, hash, 'root', model, { messages: sparseMessages } as unknown as TranscriptContext),
    /NATIVE_MESSAGE_ROLE_NOT_QUALIFIED/,
  );
});

test('prepareModelRequest consumes a declared tool call id after its first result', async () => {
    const { binding, hash } = await makeBinding();
    const call = {
    role: 'assistant',
    content: [{ type: 'toolCall', id: 'call_1', name: 'native_read_v1', arguments: {} }],
    timestamp: 0,
    };
    const result = (text: string) => ({
      role: 'toolResult', toolCallId: 'call_1', toolName: 'native_read_v1',
      content: text, isError: false, timestamp: 0,
    });
    // A second result for the same declared call is dropped as an orphan, and
    // the id can be declared again once the first call has been answered.
    const ctx = {
      messages: [
        { role: 'user', content: 'Hi', timestamp: 0 },
        call, result('first'), result('duplicate'), call, result('second'),
      ],
    } as unknown as TranscriptContext;
    const req = await prepareModelRequest(binding, hash, 'root', model, ctx);
    assert.ok(req.wire_text.includes('"first"'));
    assert.ok(!req.wire_text.includes('"duplicate"'));
    assert.ok(req.wire_text.includes('"second"'));
    // Redeclaring an id whose call is still unanswered is ambiguous.
    const pendingCtx = {
      messages: [{ role: 'user', content: 'Hi', timestamp: 0 }, call, call],
    } as unknown as TranscriptContext;
    await assert.rejects(
      prepareModelRequest(binding, hash, 'root', model, pendingCtx),
      /NATIVE_TOOL_CALL_ID_INVALID/,
    );
});

test('prepareModelRequest rejects a toolResult whose toolName differs from the declared call', async () => {
    const { binding, hash } = await makeBinding();
    const call = {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'call_1', name: 'native_read_v1', arguments: {} }],
      timestamp: 0,
    };
    const result = (toolName: string, text: string) => ({
      role: 'toolResult', toolCallId: 'call_1', toolName,
      content: text, isError: false, timestamp: 0,
    });
    // A matching result replays as the declared call's tool message.
    const matchCtx = {
      messages: [{ role: 'user', content: 'Hi', timestamp: 0 }, call, result('native_read_v1', 'matched')],
    } as unknown as TranscriptContext;
    const req = await prepareModelRequest(binding, hash, 'root', model, matchCtx);
    assert.ok(req.wire_text.includes('"matched"'));
    // A result naming a different tool must not be replayed as this call's
    // result, even though the id matches.
    const mismatchCtx = {
      messages: [{ role: 'user', content: 'Hi', timestamp: 0 }, call, result('native_summarize_v1', 'mismatched')],
    } as unknown as TranscriptContext;
    await assert.rejects(
      prepareModelRequest(binding, hash, 'root', model, mismatchCtx),
      /NATIVE_TOOL_NAME_INVALID/,
    );
    // An orphan result (no declared call with its id) is still dropped,
    // whatever tool it names.
    const orphanCtx = {
      messages: [{ role: 'user', content: 'Hi', timestamp: 0 }, result('native_summarize_v1', 'orphan')],
    } as unknown as TranscriptContext;
    const orphanReq = await prepareModelRequest(binding, hash, 'root', model, orphanCtx);
    assert.ok(!orphanReq.wire_text.includes('"orphan"'));
});

test('prepareModelRequest refuses a later turn while a declared tool call is unanswered', async () => {
  const { binding, hash } = await makeBinding();
  const call = (id: string) => ({
    role: 'assistant',
    content: [{ type: 'toolCall', id, name: 'native_read_v1', arguments: {} }],
    timestamp: 0,
  });
  const result = (id: string) => ({
    role: 'toolResult', toolCallId: id, toolName: 'native_read_v1',
    content: 'done', isError: false, timestamp: 0,
  });
  const user = { role: 'user', content: 'Next', timestamp: 0 };
  // The chat-completions wire requires tool messages immediately after the
  // assistant tool_calls turn; a user or assistant turn in between (or a
  // result arriving only after one) is a request the gateway rejects, so it
  // must be refused locally instead of dispatched as a funded call. The
  // same holds when the context simply ends with a call still unanswered
  // (interrupted tool, compaction cut): the wire would end on the
  // assistant tool_calls turn with no tool message answering it.
  for (const messages of [
    [user, call('call_1'), user],
    [user, call('call_1'), call('call_2')],
    [user, call('call_1'), user, result('call_1')],
    [user, { role: 'assistant', content: [
      { type: 'toolCall', id: 'call_1', name: 'native_read_v1', arguments: {} },
      { type: 'toolCall', id: 'call_2', name: 'native_read_v1', arguments: {} },
    ], timestamp: 0 }, result('call_1'), user],
    [user, call('call_1')],
    [user, { role: 'assistant', content: [
      { type: 'toolCall', id: 'call_1', name: 'native_read_v1', arguments: {} },
      { type: 'toolCall', id: 'call_2', name: 'native_read_v1', arguments: {} },
    ], timestamp: 0 }, result('call_1')],
  ]) {
    await assert.rejects(
      prepareModelRequest(binding, hash, 'root', model,
        { messages } as unknown as TranscriptContext),
      /NATIVE_TOOL_CALL_ID_INVALID/,
    );
  }
  // Parallel calls answered by consecutive results, then a user turn, replay.
  const okCtx = {
    messages: [user, { role: 'assistant', content: [
      { type: 'toolCall', id: 'call_1', name: 'native_read_v1', arguments: {} },
      { type: 'toolCall', id: 'call_2', name: 'native_read_v1', arguments: {} },
    ], timestamp: 0 }, result('call_1'), result('call_2'), user],
  } as unknown as TranscriptContext;
  const req = await prepareModelRequest(binding, hash, 'root', model, okCtx);
  assert.ok(req.wire_text.includes('"call_2"'));
});
