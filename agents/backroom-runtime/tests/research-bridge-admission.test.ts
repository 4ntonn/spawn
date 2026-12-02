import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NATIVE_RESEARCH_NORMALIZATION, NATIVE_RESEARCH_OWNER, NATIVE_RESEARCH_PROTOCOL,
  nativeResearchConversation,
  type NativeResearchAdmission, type NativeResearchAuthority, type NativeResearchBinding,
  type NativeResearchSelector,
} from '../src/native-research-contract.ts';
import { canonicalJson, sha256 } from '../src/contracts.ts';
import type { RuntimeConversation } from '../src/bridge.ts';
import { NativeResearchBridge } from '../src/research-bridge.ts';

const selector: NativeResearchSelector = { owner_id: 'native_owner', project_id: 'native_project', run_id: 'native_run' };

async function makeBinding(): Promise<NativeResearchBinding> {
  const basis = {
    version: 'spawn.native-research-binding.v2' as const,
    selector,
    binding_ref: 'admission_binding',
    owner_hash: await sha256('owner'),
    conversation_id: nativeResearchConversation(selector),
    delivery_key: 'admission_delivery',
    protocol: NATIVE_RESEARCH_PROTOCOL,
    runtime_owner: NATIVE_RESEARCH_OWNER,
    normalization_version: NATIVE_RESEARCH_NORMALIZATION,
    transport: 'synthetic_native' as const,
    system_instructions: 'Use only supplied source.',
    message: 'Check ledger.',
    date_label: 'Thu, Jan 1, 1970',
    max_output_tokens: 2048,
    deadline_ms: Date.now() + 120_000,
  };
  return { ...basis, binding_hash: await sha256(canonicalJson(basis)), wire_sha256: await sha256('retained wire') };
}

async function bridgeWith(admission: NativeResearchAdmission | null | undefined) {
  const binding = await makeBinding();
  const reads: string[] = [];
  const authority = {
    resolve: async () => binding,
    prepare: async () => {},
    admitted: async () => {},
    admission: async () => admission,
    stop: async () => {},
  } as unknown as NativeResearchAuthority;
  const conversation = (() => ({
    dispatch: async () => { throw new Error('unexpected dispatch'); },
    read: async (submissionId: string) => { reads.push(submissionId); return { submissionId }; },
    abort: async () => {},
  })) as unknown as (id: string) => RuntimeConversation;
  return { bridge: new NativeResearchBridge(authority, conversation), reads };
}

test('NativeResearchBridge.read refuses a run with no recorded admission with a typed code', async () => {
  // NativeResearchAuthority.admission() declares null for a run that was never admitted.
  for (const missing of [null, undefined]) {
    const { bridge, reads } = await bridgeWith(missing);
    await assert.rejects(bridge.read(selector), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'NATIVE_RESEARCH_ADMISSION_NOT_RECORDED');
      return true;
    });
    assert.deepEqual(reads, []);
  }
});

test('NativeResearchBridge.read still reads a recorded admission', async () => {
  const { bridge, reads } = await bridgeWith({
    submissionId: 'sub_1', acceptedAt: '2026-12-01T00:00:00.000Z', uid: 'uid_1',
  });
  assert.deepEqual(await bridge.read(selector), { submissionId: 'sub_1' });
  assert.deepEqual(reads, ['sub_1']);
});
