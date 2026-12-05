import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { normalizeContext, type Model, type Tool, type TranscriptContext } from '@earendil-works/pi-ai';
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
    binding_ref: 'wire_tool_canonical_binding',
    owner_hash: await sha256('owner'),
    conversation_id: nativeResearchConversation(selector),
    delivery_key: 'wire_tool_canonical_delivery',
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

function withTool(binding: NativeResearchBinding, tool: unknown): TranscriptContext {
  const base = normalizeContext({
    systemPrompt: nativeResearchSystem(binding.system_instructions, 'Thu, Nov 12, 2026'),
    tools: [structuredClone(task)],
    messages: [{ role: 'user', content: binding.message, timestamp: 0 }],
  });
  return {
    ...base,
    messages: base.messages.map(m =>
      m.role === 'system' ? { ...m, toolsAdded: [tool as Tool] } : m,
    ),
  };
}

test('selectResearchOriginal maps non-canonical tool descriptors to NATIVE_RESEARCH_TOOL_NOT_QUALIFIED', async () => {
  const binding = await makeBinding();

  let getterInvoked = false;
  const accessorTool = {
    name: task.name,
    description: task.description,
    get parameters() {
      getterInvoked = true;
      return task.parameters;
    },
  };
  const nanTool = {
    name: task.name,
    description: task.description,
    parameters: { bad: Number.NaN },
  };
  const customProtoTool = Object.assign(Object.create({ inherited: true }), {
    name: task.name,
    description: task.description,
    parameters: task.parameters,
  });

  for (const malformedTool of [accessorTool, nanTool, customProtoTool]) {
    await assert.rejects(
      selectResearchOriginal(binding, 'root', model, withTool(binding, malformedTool)),
      /^Error: NATIVE_RESEARCH_TOOL_NOT_QUALIFIED$/,
    );
  }
  assert.equal(getterInvoked, false);
});

test('selectResearchOriginal still accepts the canonical framework tool descriptor', async () => {
  const binding = await makeBinding();
  const selected = await selectResearchOriginal(binding, 'root', model, withTool(binding, structuredClone(task)));
  assert.equal(selected.binding_hash, binding.binding_hash);
});
