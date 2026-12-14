import assert from 'node:assert/strict';
import test from 'node:test';
import { getBackroomManifest } from '../src/duty-catalogue.ts';
import type {
  DutyArchetypeProvider,
  DutyExecutionRequest,
} from '../src/duty-contracts.ts';
import {
  executeBackroomDuty,
  type DutyStageJournal,
} from '../src/duty-runner.ts';

async function runWithOutput(output: Record<string, unknown>) {
  const manifest = getBackroomManifest('CATGPT-00');
  const request: DutyExecutionRequest = {
    trigger: 'authorized_request', room_id: 'CATGPT-00',
    runtime_room_id: 'room_fixture_duty', request_id: 'request_fixture',
    brief: 'Review the selected synthetic material.',
    materials_and_permissions: 'Synthetic fixture, private review only.',
    expected_lease_generation: 7,
  };
  const provider: DutyArchetypeProvider = {
    async executeStage(input) {
      return {
        summary: 'Synthetic original reviewed.', evidence_kind: input.stage.evidence,
        output, checks_passed: true,
      };
    },
  };
  const journal: DutyStageJournal = {
    acquire(stage) {
      return {
        kind: 'issue',
        attempt: {
          attempt_id: 'attempt_' + stage.id, request_id: request.request_id,
          idempotency_key: 'original_' + stage.id,
          runtime_room_id: request.runtime_room_id!, lease_generation: 7,
        },
      };
    },
    commit() {},
  };
  return executeBackroomDuty(manifest, request, {
    provider, journal, lifecycleFence: { assertRunning: () => 7 },
  });
}

test('agent output values with no JSON form are refused, not emptied into the receipt', async () => {
  await assert.rejects(
    runWithOutput({ when: new Date('2026-12-14T00:00:00.000Z'), note: 'kept' }),
    /DUTY_JSON_TYPE_INVALID/,
  );
  await assert.rejects(
    runWithOutput({ findings: new Map([['key', 'value']]), note: 'kept' }),
    /DUTY_JSON_TYPE_INVALID/,
  );
  await assert.rejects(
    runWithOutput({ tags: new Set(['x']), note: 'kept' }),
    /DUTY_JSON_TYPE_INVALID/,
  );
});

test('a sparse array in agent output is refused with the duty error', async () => {
  const sparse: unknown[] = [];
  sparse.length = 2;
  sparse[1] = 'second';
  await assert.rejects(
    runWithOutput({ items: sparse }),
    /DUTY_JSON_TYPE_INVALID/,
  );
});

test('plain nested agent output is preserved whole in the receipt', async () => {
  const output = { findings: [{ key: 'value' }], counts: { total: 2 }, note: 'kept' };
  const result = await runWithOutput(output);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.stage_receipts[0].output, output);
});
