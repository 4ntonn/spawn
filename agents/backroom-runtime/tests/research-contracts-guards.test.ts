import assert from 'node:assert/strict';
import test from 'node:test';
import * as v from 'valibot';
import {
  NATIVE_RESEARCH_NORMALIZATION, NATIVE_RESEARCH_OWNER, NATIVE_RESEARCH_PROTOCOL,
  nativeResearchConversation, type NativeResearchAuthority,
} from '../src/native-research-contract.ts';
import type { RuntimeConversation } from '../src/bridge.ts';
import { canonicalJson, sha256 } from '../src/contracts.ts';
import { NativeResearchBridge } from '../src/research-bridge.ts';
import { parseResearchBinding, researchAdmissionSchema } from '../src/research-contracts.ts';

async function makeSignedBinding(dateLabel: string) {
  const selector = { owner_id: 'owner_1', project_id: 'project_1', run_id: 'run_1' };
  const basis = {
    version: 'spawn.native-research-binding.v2' as const,
    selector,
    binding_ref: 'binding_date_guard',
    owner_hash: await sha256('owner_1'),
    conversation_id: nativeResearchConversation(selector),
    delivery_key: 'delivery_date_guard',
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
    wire_sha256: await sha256('retained-wire'),
  };
}

test('parseResearchBinding rejects impossible, non-canonical, and weekday-mismatched date_label values', async () => {
  const valid = await makeSignedBinding('Tue, Dec 1, 2026');
  assert.equal((await parseResearchBinding(valid)).date_label, 'Tue, Dec 1, 2026');

  const leapValid = await makeSignedBinding('Thu, Feb 29, 2024');
  assert.equal((await parseResearchBinding(leapValid)).date_label, 'Thu, Feb 29, 2024');

  const badDates = [
    'Foo, Bar 99, 2026',
    'Mon, Feb 30, 2026',
    'Sun, Feb 29, 2026',
    'Fri, Apr 31, 2026',
    'Thu, Jan 01, 1970',
    'Thu, Jan 0, 1970',
    'Mon, Dec 1, 2026',
  ];
  for (const dateLabel of badDates) {
    const candidate = await makeSignedBinding(dateLabel);
    await assert.rejects(parseResearchBinding(candidate), `expected ${dateLabel} to be rejected`);
  }
});

test('researchAdmissionSchema rejects impossible calendar dates in acceptedAt', () => {
  const valid = {
    submissionId: 'sub_1',
    acceptedAt: '2026-12-01T10:00:00Z',
    uid: 'uid_1',
  };
  assert.equal(v.safeParse(researchAdmissionSchema, valid).success, true);

  const leapValid = {
    submissionId: 'sub_leap',
    acceptedAt: '2024-02-29T23:59:59.999Z',
    uid: 'uid_leap',
  };
  assert.equal(v.safeParse(researchAdmissionSchema, leapValid).success, true);

  const year0099Valid = {
    submissionId: 'sub_0099',
    acceptedAt: '0099-01-01T00:00:00Z',
    uid: 'uid_0099',
  };
  assert.equal(v.safeParse(researchAdmissionSchema, year0099Valid).success, true);
  assert.equal(v.safeParse(researchAdmissionSchema,
    { ...valid, acceptedAt: '2026-12-09T00:00:00+00:00' }).success, true);

  for (const badTimestamp of [
    '2026-02-29T00:00:00Z',
    '2026-02-30T12:34:56Z',
    '2026-04-31T00:00:00.000Z',
    '2026-11-31T08:00:00Z',
    '0099-02-29T00:00:00Z',
    // isoTimestamp admits these offset forms, but Date.parse cannot read
    // them (NaN), so the admission instant would be unusable downstream.
    '2026-12-09T00:00:00+00',
    '2026-12-09T00:00:00 +00:00',
  ]) {
    const parsed = v.safeParse(researchAdmissionSchema, { ...valid, acceptedAt: badTimestamp });
    assert.equal(parsed.success, false, `expected ${badTimestamp} to be rejected`);
  }
});

test('NativeResearchBridge keeps new admissions strict while preserving abort and read for authenticated older bindings and year-0099 receipts', async () => {
  const legacyBinding = await makeSignedBinding('Thu, Jan 01, 1970');
  const year0099Receipt = {
    submissionId: 'sub_0099_retained',
    acceptedAt: '0099-06-15T12:00:00Z',
    uid: 'uid_0099_retained',
  };
  let prepareCalls = 0;
  let stopCalls = 0;
  let abortCalls = 0;
  let readIds: string[] = [];

  const native: NativeResearchAuthority = {
    resolve: async () => legacyBinding,
    resolveConversation: async () => legacyBinding,
    prepare: async () => { prepareCalls++; },
    admitted: async () => {},
    admission: async () => year0099Receipt,
    stop: async () => { stopCalls++; },
    executeModel: async () => { throw new Error('unused'); },
  };
  const conversation: RuntimeConversation = {
    dispatch: async () => { throw new Error('unused'); },
    read: async (submissionId: string) => {
      readIds.push(submissionId);
      return { status: 'complete', submissionId };
    },
    abort: async () => { abortCalls++; },
  };

  const bridge = new NativeResearchBridge(native, () => conversation);

  // New admissions (dispatch) still enforce strict canonical date_label
  await assert.rejects(bridge.send(legacyBinding.selector));
  assert.equal(prepareCalls, 0);

  // Retained authenticated binding with legacy zero-padded date_label can still abort
  await bridge.abort(legacyBinding.selector);
  assert.equal(stopCalls, 1);
  assert.equal(abortCalls, 1);

  // Retained binding + valid year-0099 receipt can still reach read
  const result = await bridge.read(legacyBinding.selector);
  assert.deepEqual(readIds, ['sub_0099_retained']);
  assert.deepEqual(result, { status: 'complete', submissionId: 'sub_0099_retained' });
});
