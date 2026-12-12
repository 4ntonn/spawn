import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { normalizeContext, type Model, type Tool, type TranscriptContext } from '@earendil-works/pi-ai';
import {
  NATIVE_RESEARCH_EMPTY_ROSTER, NATIVE_RESEARCH_MODEL, NATIVE_RESEARCH_NORMALIZATION,
  NATIVE_RESEARCH_OWNER, NATIVE_RESEARCH_PROTOCOL, NATIVE_RESEARCH_PROVIDER,
  nativeResearchConversation, nativeResearchSystem, type NativeResearchBinding,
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
    binding_ref: 'wire_budget_binding',
    owner_hash: await sha256('owner'),
    conversation_id: nativeResearchConversation(selector),
    delivery_key: 'wire_budget_delivery',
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

function makeContext(binding: NativeResearchBinding): TranscriptContext {
  return normalizeContext({
    systemPrompt: nativeResearchSystem(binding.system_instructions, 'Thu, Nov 12, 2026'),
    tools: [structuredClone(task)],
    messages: [{ role: 'user', content: binding.message, timestamp: 0 }],
  });
}

function withSystem(ctx: TranscriptContext, patch: Record<string, unknown>): TranscriptContext {
  return {
    ...ctx,
    messages: ctx.messages.map(m => (m.role === 'system' ? { ...m, ...patch } : m)),
  } as TranscriptContext;
}

test('selectResearchOriginal refuses shared system parts before joining their expansion', async () => {
  const binding = await makeBinding();
  const big = 'x'.repeat(100_000);
  let reads = 0;
  const part = new Proxy({ type: 'text', text: big }, {
    getOwnPropertyDescriptor(target, key) {
      reads++;
      return Object.getOwnPropertyDescriptor(target, key);
    },
  });
  // 5,000 references to one part: joining first would materialize ~500M
  // characters before the exact system-prefix check could refuse it.
  const ctx = withSystem(makeContext(binding), { content: Array.from({ length: 5_000 }, () => part) });
  await assert.rejects(selectResearchOriginal(binding, 'root', model, ctx), /NATIVE_RESEARCH_SYSTEM_CHANGED/);
  assert.ok(reads <= 10, `expected refusal after a few part reads, got ${reads}`);
});

test('selectResearchOriginal refuses shared system sections before rendering their expansion', async () => {
  const binding = await makeBinding();
  const big = 'x'.repeat(100_000);
  const sections: Record<string, string> = {};
  for (let i = 0; i < 5_000; i++) sections[`s${i}`] = big;
  let reads = 0;
  const counted = new Proxy(sections, {
    getOwnPropertyDescriptor(target, key) {
      reads++;
      return Object.getOwnPropertyDescriptor(target, key);
    },
  });
  // Rendering first would join 5,000 references to one 100k string into
  // ~500M characters before the exact system-prefix check could refuse it.
  const ctx = withSystem(makeContext(binding), { content: binding.system_instructions, sections: counted });
  await assert.rejects(selectResearchOriginal(binding, 'root', model, ctx), /NATIVE_RESEARCH_SYSTEM_CHANGED/);
  assert.ok(reads <= 10, `expected refusal after a few section reads, got ${reads}`);
});

test('selectResearchOriginal still accepts the exact system split into parts or sections', async () => {
  const binding = await makeBinding();
  const system = nativeResearchSystem(binding.system_instructions, 'Thu, Nov 12, 2026');
  const splitAt = system.indexOf('\n');
  const partsCtx = withSystem(makeContext(binding), {
    content: [
      { type: 'text', text: system.slice(0, splitAt) },
      { type: 'text', text: system.slice(splitAt + 1) },
    ],
  });
  assert.ok(await selectResearchOriginal(binding, 'root', model, partsCtx));

  const sectionsCtx = withSystem(makeContext(binding), {
    content: binding.system_instructions,
    sections: { roster: NATIVE_RESEARCH_EMPTY_ROSTER, date: 'Date: Thu, Nov 12, 2026' },
  });
  assert.ok(await selectResearchOriginal(binding, 'root', model, sectionsCtx));
});
