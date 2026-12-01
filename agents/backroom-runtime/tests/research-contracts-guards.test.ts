import assert from 'node:assert/strict';
import test from 'node:test';
import * as v from 'valibot';
import {
  NATIVE_RESEARCH_NORMALIZATION, NATIVE_RESEARCH_OWNER, NATIVE_RESEARCH_PROTOCOL,
  nativeResearchConversation,
} from '../src/native-research-contract.ts';
import { canonicalJson, sha256 } from '../src/contracts.ts';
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

  for (const badTimestamp of [
    '2026-02-29T00:00:00Z',
    '2026-02-30T12:34:56Z',
    '2026-04-31T00:00:00.000Z',
    '2026-11-31T08:00:00Z',
  ]) {
    const parsed = v.safeParse(researchAdmissionSchema, { ...valid, acceptedAt: badTimestamp });
    assert.equal(parsed.success, false, `expected ${badTimestamp} to be rejected`);
  }
});
