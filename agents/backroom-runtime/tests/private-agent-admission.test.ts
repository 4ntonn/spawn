import assert from 'node:assert/strict';
import test from 'node:test';
import * as v from 'valibot';
import { privateAgentAdmissionSchema } from '../src/private-agent-schemas.ts';

const valid = {
  submissionId: 'submission',
  acceptedAt: '2026-11-23T00:00:00Z',
  uid: 'uid',
};

test('private agent admission carries the native receipt identity rules', () => {
  assert.equal(v.safeParse(privateAgentAdmissionSchema, valid).success, true);
  assert.equal(
    v.safeParse(privateAgentAdmissionSchema, { ...valid, deduplicated: true }).success,
    true,
  );
  for (const bad of [
    { ...valid, submissionId: '' },
    { ...valid, submissionId: 'has space' },
    { ...valid, uid: '' },
    { ...valid, uid: '\u200b' },
    { ...valid, acceptedAt: '' },
    { ...valid, acceptedAt: 'not-a-date' },
    { ...valid, acceptedAt: '2026-02-30T00:00:00Z' },
  ]) {
    assert.equal(v.safeParse(privateAgentAdmissionSchema, bad).success, false);
  }
});
