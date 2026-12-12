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

test('parseResearchBinding rejects getter accessors, non-enumerable properties, and symbol keys on binding and selector', async () => {
  const valid = await makeSignedBinding();

  // Getter on binding field
  let getterCalls = 0;
  const getterBinding = { ...valid };
  Object.defineProperty(getterBinding, 'binding_ref', {
    enumerable: true,
    configurable: true,
    get() {
      getterCalls++;
      return valid.binding_ref;
    },
  });
  await assert.rejects(parseResearchBinding(getterBinding), /NATIVE_RESEARCH_BINDING_CHANGED/);
  assert.equal(getterCalls, 0);

  // Getter on nested selector field
  let selectorGetterCalls = 0;
  const getterSelector = { ...valid.selector };
  Object.defineProperty(getterSelector, 'run_id', {
    enumerable: true,
    configurable: true,
    get() {
      selectorGetterCalls++;
      return valid.selector.run_id;
    },
  });
  await assert.rejects(parseResearchBinding({ ...valid, selector: getterSelector }), /NATIVE_RESEARCH_BINDING_CHANGED/);
  assert.equal(selectorGetterCalls, 0);

  // Non-enumerable required field on binding
  const nonEnumBinding = { ...valid };
  Object.defineProperty(nonEnumBinding, 'date_label', {
    value: valid.date_label,
    enumerable: false,
    configurable: true,
  });
  await assert.rejects(parseResearchBinding(nonEnumBinding), /NATIVE_RESEARCH_BINDING_CHANGED/);

  // Non-enumerable extra hidden field on binding or selector
  const hiddenExtraBinding = { ...valid };
  Object.defineProperty(hiddenExtraBinding, 'hidden', { value: 'smuggled', enumerable: false });
  await assert.rejects(parseResearchBinding(hiddenExtraBinding), /NATIVE_RESEARCH_BINDING_CHANGED/);

  const hiddenExtraSelector = { ...valid.selector };
  Object.defineProperty(hiddenExtraSelector, 'hidden', { value: 'smuggled', enumerable: false });
  await assert.rejects(parseResearchBinding({ ...valid, selector: hiddenExtraSelector }), /NATIVE_RESEARCH_BINDING_CHANGED/);

  // Symbol key on binding or selector
  const sym = Symbol('extra');
  await assert.rejects(parseResearchBinding({ ...valid, [sym]: 1 }), /NATIVE_RESEARCH_BINDING_CHANGED/);
  await assert.rejects(parseResearchBinding({ ...valid, selector: { ...valid.selector, [sym]: 1 } }), /NATIVE_RESEARCH_BINDING_CHANGED/);
});

test('parseResearchBinding rejects getter accessors, non-enumerable keys, and symbol keys on options', async () => {
  const legacy = await makeSignedBinding('Thu, Jan 01, 1970');

  let optionGetterCalls = 0;
  const getterOptions = {};
  Object.defineProperty(getterOptions, 'allowLegacyDateLabel', {
    enumerable: true,
    configurable: true,
    get() {
      optionGetterCalls++;
      return true;
    },
  });
  await assert.rejects(
    parseResearchBinding(legacy, getterOptions as { allowLegacyDateLabel?: boolean }),
    /NATIVE_RESEARCH_BINDING_CHANGED/,
  );
  assert.equal(optionGetterCalls, 0);

  const nonEnumOption = {};
  Object.defineProperty(nonEnumOption, 'allowLegacyDateLabel', {
    value: true,
    enumerable: false,
  });
  await assert.rejects(
    parseResearchBinding(legacy, nonEnumOption as { allowLegacyDateLabel?: boolean }),
    /NATIVE_RESEARCH_BINDING_CHANGED/,
  );

  const hiddenExtraOption = { allowLegacyDateLabel: true };
  Object.defineProperty(hiddenExtraOption, 'extra', { value: 1, enumerable: false });
  await assert.rejects(
    parseResearchBinding(legacy, hiddenExtraOption),
    /NATIVE_RESEARCH_BINDING_CHANGED/,
  );

  const symbolOption = { allowLegacyDateLabel: true, [Symbol('extra')]: 1 };
  await assert.rejects(
    parseResearchBinding(legacy, symbolOption),
    /NATIVE_RESEARCH_BINDING_CHANGED/,
  );

  // Null-prototype plain objects remain accepted
  const nullProtoBinding = Object.assign(Object.create(null), {
    ...legacy,
    selector: Object.assign(Object.create(null), legacy.selector),
  });
  const nullProtoOptions = Object.assign(Object.create(null), { allowLegacyDateLabel: true });
  assert.equal((await parseResearchBinding(nullProtoBinding, nullProtoOptions)).date_label, 'Thu, Jan 01, 1970');
});
