import assert from 'node:assert/strict';
import test from 'node:test';
import {
  nativeExecutionContext,
  nativeExecutionInstrumentation,
  withNativeCallSite,
} from '../src/execution-context.ts';

const validFlue = { instanceId: 'conv_exec_boundary_1' } as never;

test('interceptor rejects null, primitive, array, or untyped operations with NATIVE_CALL_SITE_INVALID', async () => {
  const instrumentation = nativeExecutionInstrumentation();
  for (const badOp of [null, undefined, 'model', 42, [], {}, { type: '' }, { type: 123 }]) {
    await assert.rejects(
      () => instrumentation.interceptor(badOp as never, validFlue, async () => 'should-not-run'),
      (error: unknown) => error instanceof Error && error.message === 'NATIVE_CALL_SITE_INVALID',
    );
  }
});

test('interceptor rejects missing, primitive, or array flue contexts before entering ALS', async () => {
  const instrumentation = nativeExecutionInstrumentation();
  for (const badFlue of [null, undefined, 'conv_1', 123, []]) {
    let entered = false;
    await assert.rejects(
      () =>
        instrumentation.interceptor({ type: 'model', turnId: 't1' } as never, badFlue as never, async () => {
          entered = true;
          return nativeExecutionContext();
        }),
      (error: unknown) => error instanceof Error && error.message === 'NATIVE_MODEL_CONTEXT_REQUIRED',
    );
    assert.equal(entered, false);
  }
});

test('interceptor and withNativeCallSite reject non-function callbacks with NATIVE_CALL_SITE_INVALID', async () => {
  const instrumentation = nativeExecutionInstrumentation();
  for (const badNext of [null, undefined, 'fn', {}]) {
    await assert.rejects(
      () => instrumentation.interceptor({ type: 'model', turnId: 't1' } as never, validFlue, badNext as never),
      (error: unknown) => error instanceof Error && error.message === 'NATIVE_CALL_SITE_INVALID',
    );
  }

  await instrumentation.interceptor({ type: 'model', turnId: 't1' } as never, validFlue, async () => {
    for (const badRun of [null, undefined, 42, {}]) {
      assert.throws(
        () => withNativeCallSite('summary:0', badRun as never),
        (error: unknown) => error instanceof Error && error.message === 'NATIVE_CALL_SITE_INVALID',
      );
    }
  });
});

test('interceptor rejects unknown or padded operation types instead of inheriting the root call site', async () => {
  const instrumentation = nativeExecutionInstrumentation();
  // Only 'task'/'tool' get special call-site handling; any other non-empty
  // string used to fall through and inherit `root`, so a padded 'task '
  // skipped the task call-site guard and an unknown type ran model work
  // under the root identity.
  for (const badType of ['task ', ' task', 'tool ', 'MODEL', 'compaction', 'agent ']) {
    let entered = false;
    await assert.rejects(
      () =>
        instrumentation.interceptor(
          { type: badType, toolName: 'task', toolCallId: 'call_1' } as never,
          validFlue,
          async () => {
            entered = true;
            return nativeExecutionContext().callSite;
          },
        ),
      (error: unknown) => error instanceof Error && error.message === 'NATIVE_CALL_SITE_INVALID',
    );
    assert.equal(entered, false);
  }
  // Every operation type in the Flue union still enters.
  for (const goodOp of [
    { type: 'agent', operationId: 'op_1', operationKind: 'prompt' },
    { type: 'model', turnId: 't1' },
    { type: 'coordinator', phase: 'reconcile' },
  ]) {
    const callSite = await instrumentation.interceptor(goodOp as never, validFlue, async () =>
      nativeExecutionContext().callSite,
    );
    assert.equal(callSite, 'root');
  }
});
