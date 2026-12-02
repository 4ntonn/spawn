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
    binding_ref: 'binding_integrity_1',
    owner_hash: await sha256('owner_1'),
    conversation_id: nativeResearchConversation(selector),
    delivery_key: 'delivery_integrity_1',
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
    wire_sha256: await sha256('wire-integrity'),
  };
}

test('parseResearchBinding rejects prototype-inherited bindings and selectors', async () => {
  const valid = await makeSignedBinding();
  const inheritedBinding = Object.create(valid);
  await assert.rejects(parseResearchBinding(inheritedBinding), /NATIVE_RESEARCH_BINDING_CHANGED/);

  const inheritedSelector = { ...valid, selector: Object.create(valid.selector) };
  await assert.rejects(parseResearchBinding(inheritedSelector), /NATIVE_RESEARCH_BINDING_CHANGED/);
});

test('parseResearchBinding rejects inherited, non-boolean, extra-key, or non-plain options', async () => {
  const legacy = await makeSignedBinding('Thu, Jan 01, 1970');
  const inherited = Object.create({ allowLegacyDateLabel: true });
  await assert.rejects(parseResearchBinding(legacy, inherited), /NATIVE_RESEARCH_BINDING_CHANGED/);
  await assert.rejects(
    parseResearchBinding(legacy, { allowLegacyDateLabel: 'false' as unknown as boolean }),
    /NATIVE_RESEARCH_BINDING_CHANGED/,
  );
  await assert.rejects(
    parseResearchBinding(legacy, { allowLegacyDateLabel: true, extra: 1 } as unknown as { allowLegacyDateLabel?: boolean }),
    /NATIVE_RESEARCH_BINDING_CHANGED/,
  );
  await assert.rejects(
    parseResearchBinding(legacy, null as unknown as { allowLegacyDateLabel?: boolean }),
    /NATIVE_RESEARCH_BINDING_CHANGED/,
  );
  assert.equal((await parseResearchBinding(legacy, { allowLegacyDateLabel: true })).date_label, 'Thu, Jan 01, 1970');
});
