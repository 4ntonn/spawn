import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NATIVE_RESEARCH_NORMALIZATION, NATIVE_RESEARCH_OWNER, NATIVE_RESEARCH_PROTOCOL,
  nativeResearchConversation,
} from '../src/native-research-contract.ts';
import { canonicalJson, sha256 } from '../src/contracts.ts';
import { parseResearchBinding } from '../src/research-contracts.ts';

async function makeSignedBinding(dateLabel = 'Tue, Dec 1, 2026') {
  const selector = { owner_id: 'owner_1', project_id: 'project_1', run_id: 'run_1' };
  const basis = {
    version: 'spawn.native-research-binding.v2' as const,
    selector,
    binding_ref: 'binding_own_data_1',
    owner_hash: await sha256('owner_1'),
    conversation_id: nativeResearchConversation(selector),
    delivery_key: 'delivery_own_data_1',
    protocol: NATIVE_RESEARCH_PROTOCOL,
    runtime_owner: NATIVE_RESEARCH_OWNER,
    normalization_version: NATIVE_RESEARCH_NORMALIZATION,
    transport: 'synthetic_native' as const,
    system_instructions: 'Use only supplied source.',
    message: 'Evaluate source text.',
    date_label: dateLabel,
    max_output_tokens: 512,
    deadline_ms: Date.now() + 60_000,
  };
  return {
    ...basis,
    binding_hash: await sha256(canonicalJson(basis)),
    wire_sha256: await sha256('wire-own-data'),
  };
}

test('parseResearchBinding accepts the disposer that Workers RPC adds to a returned binding', async () => {
  const binding = await makeSignedBinding();
  const returned = Object.defineProperty({ ...binding }, Symbol.dispose, { value() {}, enumerable: false });
  assert.equal((await parseResearchBinding(returned)).binding_hash, binding.binding_hash);

  const enumerable = { ...binding, [Symbol.dispose]() {} };
  await assert.rejects(parseResearchBinding(enumerable), /NATIVE_RESEARCH_BINDING_CHANGED/);
});
