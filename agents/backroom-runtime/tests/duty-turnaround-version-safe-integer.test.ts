import assert from 'node:assert/strict';
import test from 'node:test';
import * as v from 'valibot';
import {
  backroomServiceOfferSchema,
  backroomSkillSchema,
} from '../src/duty-contracts.ts';

const offer = (turnaround: number) => ({
  service_id: 'review',
  title: 'Review',
  required_inputs_schema: {
    type: 'object',
    properties: {
      brief: { type: 'string', minLength: 1, description: 'Brief' },
      materials_and_permissions: {
        type: 'string',
        minLength: 1,
        description: 'Materials',
      },
    },
    required: ['brief', 'materials_and_permissions'],
    additionalProperties: false,
  },
  permitted_outputs_and_rights: {
    outputs: ['findings'],
    rights_scope: 'private_review_only',
  },
  expected_turnaround_sec: turnaround,
  base_price_micro_usd: '1000',
  currency: 'USDC',
  verification_predicate: {
    type: 'review_against_evidence',
    acceptance: 'Findings cite the brief.',
    required_stage_ids: [],
  },
});

test('a duty turnaround and skill version must be safe integers', () => {
  assert.equal(
    v.parse(backroomServiceOfferSchema, offer(3600)).expected_turnaround_sec,
    3600,
  );
  assert.throws(() => v.parse(backroomServiceOfferSchema, offer(2 ** 63)));
  const skill = (version: number) => ({
    skill_id: 'review',
    version,
    service_id: 'review',
    dependency_digests: ['a'.repeat(64), 'b'.repeat(64)],
  });
  assert.equal(v.parse(backroomSkillSchema, skill(1)).version, 1);
  assert.throws(() => v.parse(backroomSkillSchema, skill(2 ** 63)));
});
