import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NATIVE_RESEARCH_NORMALIZATION, NATIVE_RESEARCH_OWNER, NATIVE_RESEARCH_PROTOCOL,
  nativeResearchConversation,
} from '../src/native-research-contract.ts';
import { canonicalJson, sha256 } from '../src/contracts.ts';
import { parseResearchBinding } from '../src/research-contracts.ts';
import { NativeResearchBridge } from '../src/research-bridge.ts';
import type { NativeResearchAuthority } from '../src/native-research-contract.ts';

async function bindingWith(systemInstructions: string, message: string) {
  const selector = { owner_id: 'native_owner', project_id: 'native_project', run_id: 'native_run' };
  const basis = {
    version: 'spawn.native-research-binding.v2', selector,
    binding_ref: 'original_research', owner_hash: await sha256('owner'),
    conversation_id: nativeResearchConversation(selector), delivery_key: 'original_delivery',
    protocol: NATIVE_RESEARCH_PROTOCOL, runtime_owner: NATIVE_RESEARCH_OWNER,
    normalization_version: NATIVE_RESEARCH_NORMALIZATION, transport: 'synthetic_native',
    system_instructions: systemInstructions, message,
    date_label: 'Thu, Jan 1, 1970', max_output_tokens: 512,
    deadline_ms: Date.now() + 120_000,
  };
  return { ...basis, binding_hash: await sha256(canonicalJson(basis)),
    wire_sha256: await sha256('retained wire') };
}

// The binding's system instructions and message are the exact funded call.
// A blank-rendering one dispatches a paid research run with no instructions
// or no source text, and a lone surrogate has no UTF-8 encoding, so the text
// sent is not the text the binding hash covers.
test('parseResearchBinding refuses blank-rendering system instructions or message', async () => {
  for (const [system, message] of [
    ['   ', 'Ledger A says 12 of 20.'],
    ['Use only supplied source.', '​'],
    ['⁠﻿', 'Ledger A says 12 of 20.'],
    ['Use only supplied source.', '\n\t '],
    ['\u200c\u200d', 'Ledger A says 12 of 20.'],
    ['Use only supplied source.', '\u00ad'],
    ['\u034f\u061c', 'Ledger A says 12 of 20.'],
    ['Use only supplied source.', '\u202e\u2066'],
    ['\u2800', 'Ledger A says 12 of 20.'],
    ['Use only supplied source.', '\u0000'],
    ['\uFFF9', 'Ledger A says 12 of 20.'],
    ['Use only supplied source.', '\u{13430}'],
    ['\u0301', 'Ledger A says 12 of 20.'],
    ['Use only supplied source.', '\u20d0'],
    ['\u0301\u200b', 'Ledger A says 12 of 20.'],
  ] as const) {
    await assert.rejects(parseResearchBinding(await bindingWith(system, message)));
  }
});

test('parseResearchBinding refuses a lone surrogate in system instructions or message', async () => {
  await assert.rejects(parseResearchBinding(await bindingWith('\uD800x', 'Ledger A.')));
  await assert.rejects(parseResearchBinding(await bindingWith('Use source.', 'x\uDC00')));
});

test('parseResearchBinding still accepts visible instructions and message', async () => {
  const binding = await parseResearchBinding(
    await bindingWith('Use only supplied source cafe\u0301.', 'Ledger A says 12 of 20.'));
  assert.equal(binding.system_instructions, 'Use only supplied source cafe\u0301.');
  assert.equal(binding.message, 'Ledger A says 12 of 20.');
});

test('an old admitted blank-rendering research binding stays readable and abortable, fresh dispatch is refused', async () => {
  const old = await bindingWith('\u0301', '\u20d0');
  const receipt = { submissionId: 'sub', uid: 'original', acceptedAt: '2026-12-01T00:00:00.000Z' };
  const calls = { prepare: 0, dispatch: 0, admitted: 0, stop: 0, abort: 0 };
  const authority = {
    resolve: async () => old,
    prepare: async () => { calls.prepare++; },
    admitted: async () => { calls.admitted++; },
    admission: async () => receipt,
    stop: async () => { calls.stop++; },
  } as unknown as NativeResearchAuthority;
  const bridge = new NativeResearchBridge(authority, () => ({
    async dispatch() { calls.dispatch++; return receipt; },
    async read() { return 'retained transcript'; },
    async abort() { calls.abort++; },
  }));
  const selector = { owner_id: 'native_owner', project_id: 'native_project', run_id: 'native_run' };
  await assert.rejects(bridge.send(selector));
  assert.deepEqual(
    { prepare: calls.prepare, dispatch: calls.dispatch, admitted: calls.admitted },
    { prepare: 0, dispatch: 0, admitted: 0 });
  assert.equal(await bridge.read(selector), 'retained transcript');
  await bridge.abort(selector);
  assert.equal(calls.stop, 1);
  assert.equal(calls.abort, 1);
  assert.equal(old.system_instructions, '\u0301');
  assert.equal(old.message, '\u20d0');
});
