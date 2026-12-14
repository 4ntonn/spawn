import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { normalizeContext, type Tool } from '@earendil-works/pi-ai';
import {
  NATIVE_RESEARCH_NORMALIZATION, NATIVE_RESEARCH_OWNER, NATIVE_RESEARCH_PROTOCOL,
  nativeResearchConversation, nativeResearchSystem,
  type NativeResearchAuthority, type NativeResearchBinding, type NativeResearchModelReply,
} from '../src/native-research-contract.ts';
import { canonicalJson, sha256 } from '../src/contracts.ts';
import { nativeExecutionInstrumentation } from '../src/execution-context.ts';
import { nativeResearchProvider } from '../src/research-provider.ts';

const task = JSON.parse(readFileSync(new URL('./fixtures/flue-2.3.0-task.json', import.meta.url), 'utf8')) as Tool;

async function invokeWithOutputTokens(outputTokens: number) {
  const selector = { owner_id: 'native_owner', project_id: 'native_project', run_id: 'native_run' };
  const basis = {
    version: 'spawn.native-research-binding.v2' as const, selector,
    binding_ref: 'original_research', owner_hash: await sha256('owner'),
    conversation_id: nativeResearchConversation(selector), delivery_key: 'original_delivery',
    protocol: NATIVE_RESEARCH_PROTOCOL, runtime_owner: NATIVE_RESEARCH_OWNER,
    normalization_version: NATIVE_RESEARCH_NORMALIZATION, transport: 'synthetic_native' as const,
    system_instructions: 'Use only supplied source.',
    message: 'Ledger A says 12 of 20.',
    date_label: 'Thu, Jan 1, 1970', max_output_tokens: 512, deadline_ms: Date.now() + 120_000,
  };
  const binding: NativeResearchBinding = { ...basis,
    binding_hash: await sha256(canonicalJson(basis)), wire_sha256: await sha256('retained wire') };
  const reply: NativeResearchModelReply = {
    version: 'spawn.native-research-model-result.v2', binding_hash: binding.binding_hash,
    wire_sha256: binding.wire_sha256, operation_id: 'original_native_effect', provenance: 'synthetic_native',
    output: 'Ledger A reports 12 of 20 (60%).', output_hash: await sha256('Ledger A reports 12 of 20 (60%).'),
    capture_hash: await sha256('native capture'), input_tokens: 100, output_tokens: outputTokens,
    accounting: 'settled',
  };
  const native = {
    resolve: async () => binding, resolveConversation: async () => binding,
    prepare: async () => {}, admitted: async () => {}, admission: async () => null,
    stop: async () => {}, executeModel: async () => structuredClone(reply),
  } as unknown as NativeResearchAuthority;
  const provider = nativeResearchProvider(() => native);
  const model = provider.getModels()[0];
  const context = normalizeContext({
    systemPrompt: nativeResearchSystem(binding.system_instructions, 'Thu, Nov 12, 2026'),
    tools: [structuredClone(task)],
    messages: [{ role: 'user', content: binding.message, timestamp: 0 }],
  });
  return nativeExecutionInstrumentation().interceptor!(
    { type: 'model', turnId: 'token-cap' } as never,
    { instanceId: binding.conversation_id } as never,
    () => provider.streamSimple(model, context, {}).result(),
  );
}

// The binding caps the single funded call at max_output_tokens; a reply
// reporting more output tokens than the cap is accounting evidence that
// cannot describe the call that was authorized.
test('a research reply reporting output above the binding cap is refused', async () => {
  const reply = await invokeWithOutputTokens(513);
  assert.equal(reply.stopReason, 'error');
  assert.equal(reply.errorMessage, 'NATIVE_RESEARCH_ORIGINAL_CHANGED');
});

test('a settled research reply reporting zero output tokens for its output is refused', async () => {
  const reply = await invokeWithOutputTokens(0);
  assert.equal(reply.stopReason, 'error');
  assert.match(reply.errorMessage ?? '', /NATIVE_RESEARCH_ORIGINAL_CHANGED/);
});

test('a settled research reply reporting one output token still completes', async () => {
  const reply = await invokeWithOutputTokens(1);
  assert.equal(reply.stopReason, 'stop');
  assert.equal(reply.usage.output, 1);
});

test('a research reply at the binding cap still completes', async () => {
  const reply = await invokeWithOutputTokens(512);
  assert.equal(reply.stopReason, 'stop');
  assert.equal(reply.usage.output, 512);
});
