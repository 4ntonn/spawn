import assert from 'node:assert/strict';
import test from 'node:test';
import * as v from 'valibot';
import { monidRunResultSchema } from '../src/monid-http-adapter.ts';

const RUN_ID = '01JGXYZABCDEFGHJKMNPQRSTVW';
const completed = (resultCount: number) => ({
  kind: 'completed', runId: RUN_ID, status: 'COMPLETED',
  resultCount, stoppable: false, rawRun: {},
});

test('a completed run cannot report a fractional result count', () => {
  assert.equal(v.safeParse(monidRunResultSchema, completed(2.5)).success, false);
});

test('integer result counts still parse', () => {
  assert.equal(v.safeParse(monidRunResultSchema, completed(3)).success, true);
  assert.equal(v.safeParse(monidRunResultSchema, completed(0)).success, true);
});
