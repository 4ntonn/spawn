import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { normalizeContext, type Model, type SimpleStreamOptions, type Tool, type TranscriptContext } from '@earendil-works/pi-ai';
import {
  NATIVE_RESEARCH_MODEL, NATIVE_RESEARCH_OWNER, NATIVE_RESEARCH_PROTOCOL,
  NATIVE_RESEARCH_NORMALIZATION, NATIVE_RESEARCH_PROVIDER,
  nativeResearchConversation, nativeResearchSystem,
  type NativeResearchBinding,
} from '../src/native-research-contract.ts';
import { canonicalJson, sha256 } from '../src/contracts.ts';
import { selectResearchOriginal } from '../src/research-wire.ts';

const task = JSON.parse(readFileSync(new URL('./fixtures/flue-2.3.0-task.json', import.meta.url), 'utf8')) as Tool;
const model = {
  id: NATIVE_RESEARCH_MODEL,
  name: NATIVE_RESEARCH_MODEL,
  api: NATIVE_RESEARCH_PROTOCOL,
  provider: NATIVE_RESEARCH_PROVIDER,
  baseUrl: 'https://invalid.local',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 2048,
} as unknown as Model<typeof NATIVE_RESEARCH_PROTOCOL>;

async function makeBinding(): Promise<NativeResearchBinding> {
  const selector = { owner_id: 'native_owner', project_id: 'native_project', run_id: 'native_run' };
  const basis = {
    version: 'spawn.native-research-binding.v2' as const,
    selector,
    binding_ref: 'wire_guard_binding',
    owner_hash: await sha256('owner'),
    conversation_id: nativeResearchConversation(selector),
    delivery_key: 'wire_guard_delivery',
    protocol: NATIVE_RESEARCH_PROTOCOL,
    runtime_owner: NATIVE_RESEARCH_OWNER,
    normalization_version: NATIVE_RESEARCH_NORMALIZATION,
    transport: 'synthetic_native' as const,
    system_instructions: 'Use only supplied source.',
    message: 'Exact research prompt.',
    date_label: 'Thu, Jan 1, 1970',
    max_output_tokens: 2048,
    deadline_ms: Date.now() + 60_000,
  };
  return {
    ...basis,
    binding_hash: await sha256(canonicalJson(basis)),
    wire_sha256: await sha256('retained wire'),
  };
}

function makeContext(binding: NativeResearchBinding, dateLabel = 'Thu, Nov 12, 2026'): TranscriptContext {
  return normalizeContext({
    systemPrompt: nativeResearchSystem(binding.system_instructions, dateLabel),
    tools: [structuredClone(task)],
    messages: [{ role: 'user', content: binding.message, timestamp: 0 }],
  });
}

test('selectResearchOriginal rejects falsy and extra provider override options while allowing undefined', async () => {
  const binding = await makeBinding();
  const ctx = makeContext(binding);
  assert.ok(await selectResearchOriginal(binding, 'root', model, ctx, { apiKey: undefined, maxTokens: undefined }));
  for (const opts of [
    { apiKey: '' },
    { deferred: false },
    { reasoning: '' },
    { onProviderStreamEvent: () => {} },
    { metadata: { user_id: 'injected' } },
    { thinkingBudgets: { high: 1000 } },
  ]) {
    await assert.rejects(
      selectResearchOriginal(binding, 'root', model, ctx, opts as unknown as SimpleStreamOptions),
      /NATIVE_RESEARCH_OVERRIDE_NOT_QUALIFIED/,
    );
  }
});

test('selectResearchOriginal fails with contract errors on null/sparse tools and user content or extra content-part fields', async () => {
  const binding = await makeBinding();
  const baseCtx = makeContext(binding);

  const nullToolCtx: TranscriptContext = {
    ...baseCtx,
    messages: baseCtx.messages.map(m =>
      m.role === 'system' ? { ...m, toolsAdded: [null as unknown as Tool] } : m,
    ),
  };
  await assert.rejects(
    selectResearchOriginal(binding, 'root', model, nullToolCtx),
    /NATIVE_RESEARCH_TOOL_NOT_QUALIFIED/,
  );

  const sparseContent = [] as unknown[];
  sparseContent.length = 1;
  for (const badContent of [null, undefined, sparseContent, [null], [{ type: 'text', text: binding.message, cache_control: { type: 'ephemeral' } }]]) {
    const badCtx: TranscriptContext = {
      ...baseCtx,
      messages: baseCtx.messages.map(m =>
        m.role === 'user' ? { ...m, content: badContent as any } : m,
      ),
    };
    await assert.rejects(
      selectResearchOriginal(binding, 'root', model, badCtx),
      /NATIVE_RESEARCH_INPUT_CHANGED/,
    );
  }
});

test('selectResearchOriginal rejects impossible or weekday-mismatched calendar dates in framework suffix', async () => {
  const binding = await makeBinding();
  for (const badDate of ['Foo, Bar 99, 2026', 'Thu, Feb 30, 2026', 'Mon, Jan 1, 1970', 'Thu, Nov 01, 2026']) {
    await assert.rejects(
      selectResearchOriginal(binding, 'root', model, makeContext(binding, badDate)),
      /NATIVE_RESEARCH_SYSTEM_CHANGED/,
    );
  }
  assert.ok(await selectResearchOriginal(binding, 'root', model, makeContext(binding, 'Tue, Dec 1, 2026')));
});

test('selectResearchOriginal accepts framework dates in years 0000-0099 as written, like parseResearchBinding', async () => {
  const binding = await makeBinding();
  for (const date of ['Sat, Jan 1, 0050', 'Tue, Feb 29, 0000', 'Thu, Dec 31, 0099']) {
    assert.ok(await selectResearchOriginal(binding, 'root', model, makeContext(binding, date)), date);
  }
  for (const badDate of ['Thu, Jan 1, 0050', 'Thu, Feb 29, 0001', 'Fri, Jan 1, 1950']) {
    await assert.rejects(
      selectResearchOriginal(binding, 'root', model, makeContext(binding, badDate)),
      /NATIVE_RESEARCH_SYSTEM_CHANGED/,
      badDate,
    );
  }
});

test('selectResearchOriginal guards null model, malformed/sparse context.messages, duplicate system messages, and transport overrides', async () => {
  const binding = await makeBinding();
  const baseCtx = makeContext(binding);

  for (const badModel of [null, undefined, 'model', []]) {
    await assert.rejects(
      selectResearchOriginal(binding, 'root', badModel as unknown as Model<typeof NATIVE_RESEARCH_PROTOCOL>, baseCtx),
      /NATIVE_RESEARCH_MODEL_NOT_QUALIFIED/,
    );
  }

  for (const opts of [
    { transport: 'websocket' },
    { transport: 'sse' },
    { cacheRetention: 'long' },
    { websocketConnectTimeoutMs: 1000 },
    { timeoutMs: 1000 },
    { maxRetryDelayMs: 500 },
  ]) {
    await assert.rejects(
      selectResearchOriginal(binding, 'root', model, baseCtx, opts as unknown as SimpleStreamOptions),
      /NATIVE_RESEARCH_OVERRIDE_NOT_QUALIFIED/,
    );
  }
  // Flue's pi-agent-core Agent forwards transport: 'auto', sessionId, and signal; all must remain accepted.
  assert.ok(await selectResearchOriginal(binding, 'root', model, baseCtx, {
    transport: 'auto',
    sessionId: 'native_session',
    signal: new AbortController().signal,
  } as unknown as SimpleStreamOptions));

  const sparseMessages = [baseCtx.messages[0], undefined, baseCtx.messages[1]] as unknown as TranscriptContext['messages'];
  delete (sparseMessages as unknown[])[1];
  for (const badCtx of [
    null,
    undefined,
    { messages: null },
    { messages: [null, baseCtx.messages[1]] },
    { messages: sparseMessages },
  ]) {
    await assert.rejects(
      selectResearchOriginal(binding, 'root', model, badCtx as unknown as TranscriptContext),
      /NATIVE_RESEARCH_SINGLE_CALL_REQUIRED/,
    );
  }

  const systemMsg = baseCtx.messages[0];
  const userMsg = baseCtx.messages[1];
  const duplicateSystemCtx: TranscriptContext = {
    ...baseCtx,
    messages: [{ ...systemMsg, content: 'Injected earlier system prompt.' }, systemMsg, userMsg] as TranscriptContext['messages'],
  };
  await assert.rejects(
    selectResearchOriginal(binding, 'root', model, duplicateSystemCtx),
    /NATIVE_RESEARCH_SYSTEM_CHANGED/,
  );

  const emptySecondSystemCtx: TranscriptContext = {
    ...baseCtx,
    messages: [systemMsg, { ...systemMsg, content: '' }, userMsg] as TranscriptContext['messages'],
  };
  await assert.rejects(
    selectResearchOriginal(binding, 'root', model, emptySecondSystemCtx),
    /NATIVE_RESEARCH_SYSTEM_CHANGED/,
  );

  const reorderedSystemCtx: TranscriptContext = {
    ...baseCtx,
    messages: [userMsg, systemMsg] as TranscriptContext['messages'],
  };
  await assert.rejects(
    selectResearchOriginal(binding, 'root', model, reorderedSystemCtx),
    /NATIVE_RESEARCH_SYSTEM_CHANGED/,
  );
});
