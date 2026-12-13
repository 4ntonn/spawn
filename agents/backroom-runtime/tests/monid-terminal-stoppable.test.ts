import assert from 'node:assert/strict';
import test from 'node:test';
import * as v from 'valibot';
import { monidRunResultSchema } from '../src/monid-http-adapter.ts';

const RUN_ID = '01JGXYZABCDEFGHJKMNPQRSTVW';

test('terminal runs cannot report themselves stoppable', () => {
  for (const result of [
    { kind: 'completed', runId: RUN_ID, status: 'COMPLETED', stoppable: true, rawRun: {} },
    { kind: 'blocked', runId: RUN_ID, status: 'BLOCKED', stoppable: true, rawRun: {} },
    { kind: 'timed-out', runId: RUN_ID, status: 'TIMED_OUT', stoppable: true, rawRun: {} },
    { kind: 'failed', runId: RUN_ID, status: 'FAILED', stoppable: true, rawRun: {} },
    { kind: 'stopped', runId: RUN_ID, status: 'STOPPED', stoppable: true, rawRun: {} },
  ]) {
    assert.equal(v.safeParse(monidRunResultSchema, result).success, false);
  }
});

test('terminal runs at stoppable false and a running stoppable run still parse', () => {
  assert.equal(v.safeParse(monidRunResultSchema,
    { kind: 'completed', runId: RUN_ID, status: 'COMPLETED', stoppable: false, rawRun: {} }).success, true);
  assert.equal(v.safeParse(monidRunResultSchema,
    { kind: 'accepted', runId: RUN_ID, status: 'RUNNING', stoppable: true, rawRun: {} }).success, true);
});
