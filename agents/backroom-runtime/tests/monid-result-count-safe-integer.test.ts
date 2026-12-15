import assert from 'node:assert/strict';
import test from 'node:test';
import * as v from 'valibot';
import { monidRunResultSchema } from '../src/monid-http-adapter.ts';

const completed = (resultCount: number) => ({
  kind: 'completed',
  runId: 'run-1',
  status: 'COMPLETED',
  resultCount,
  stoppable: false,
  rawRun: null,
});

test('a Monid result count must be a safe integer', () => {
  assert.equal(v.parse(monidRunResultSchema, completed(3)).kind, 'completed');
  assert.throws(() => v.parse(monidRunResultSchema, completed(2 ** 63)));
});
