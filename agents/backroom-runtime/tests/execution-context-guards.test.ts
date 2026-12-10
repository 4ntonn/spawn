import assert from 'node:assert/strict';
import test from 'node:test';
import { nativeExecutionContext, nativeExecutionInstrumentation, withNativeCallSite } from '../src/execution-context.ts';

const flue = { instanceId: 'conv_exec_guard_1' } as never;

test('withNativeCallSite rejects reserved tool: prefix so callers cannot spoof a task call site', async () => {
  const instrumentation = nativeExecutionInstrumentation();
  await instrumentation.interceptor({ type: 'model', turnId: 't1' } as never, flue, async () => {
    for (const spoofed of ['tool:task:spoofed', 'tool:other:1', 'tool:']) {
      await assert.rejects(
        async () => withNativeCallSite(spoofed, async () => {
          return instrumentation.interceptor({ type: 'task' } as never, flue, async () => 'bypassed');
        }),
        /NATIVE_CALL_SITE_INVALID/,
      );
    }
  });
});

test('withNativeCallSite rejects non-string call-site names instead of coercing them', async () => {
  const instrumentation = nativeExecutionInstrumentation();
  await instrumentation.interceptor({ type: 'model', turnId: 't1' } as never, flue, async () => {
    for (const bad of [null, undefined, 123, { toString: () => 'summary:0' }]) {
      await assert.rejects(
        async () => withNativeCallSite(bad as never, async () => nativeExecutionContext().callSite),
        /NATIVE_CALL_SITE_INVALID/,
      );
    }
  });
});

test('nativeExecutionInstrumentation rejects malformed toolName and toolCallId that could spoof /tool:task', async () => {
  const instrumentation = nativeExecutionInstrumentation();
  const cases = [
    { toolName: 'other', toolCallId: '1/tool:task:spoofed' },
    { toolName: 'other/tool:task', toolCallId: '1' },
    { toolName: 'task:extra', toolCallId: '1' },
    { toolName: '', toolCallId: '1' },
    { toolName: 'task', toolCallId: '' },
    { toolName: 'task', toolCallId: undefined },
    { toolName: undefined, toolCallId: '1' },
  ];
  for (const op of cases) {
    await assert.rejects(
      () => instrumentation.interceptor({ type: 'tool', ...op } as never, flue, async () => {
        return instrumentation.interceptor({ type: 'task' } as never, flue, async () => 'bypassed');
      }),
      /NATIVE_CALL_SITE_INVALID/,
    );
  }
});

test('legitimate summary call site and genuine tool:task frame continue to work', async () => {
  const instrumentation = nativeExecutionInstrumentation();
  const summarySite = await instrumentation.interceptor(
    { type: 'tool', toolName: 'native_summarize_v1', toolCallId: 'call_1' } as never,
    flue,
    () => withNativeCallSite('summary:0', async () => nativeExecutionContext().callSite),
  );
  assert.equal(summarySite, 'root/tool:native_summarize_v1:call_1/summary:0');

  const taskResult = await instrumentation.interceptor(
    { type: 'tool', toolName: 'task', toolCallId: 'task_call_1' } as never,
    flue,
    () => instrumentation.interceptor({ type: 'task' } as never, flue, async () => nativeExecutionContext().callSite),
  );
  assert.equal(taskResult, 'root/tool:task:task_call_1');

  await assert.rejects(
    () => instrumentation.interceptor(
      { type: 'tool', toolName: 'native_read_v1', toolCallId: 'read_1' } as never,
      flue,
      () => instrumentation.interceptor({ type: 'task' } as never, flue, async () => 'nope'),
    ),
    /NATIVE_TASK_CALL_SITE_REQUIRED/,
  );
});

test('interceptor reads operation fields once to block mutable getter callSite TOCTOU spoofing', async () => {
  const instrumentation = nativeExecutionInstrumentation();
  let typeReads = 0;
  let nameReads = 0;
  let idReads = 0;
  const op = {
    get type() {
      typeReads += 1;
      return typeReads === 1 ? 'tool' : 'task';
    },
    get toolName() {
      nameReads += 1;
      return nameReads === 1 ? 'other' : 'task';
    },
    get toolCallId() {
      idReads += 1;
      return idReads === 1 ? 'safe_1' : 'safe_1/tool:task:spoofed';
    },
  };
  await assert.rejects(
    () => instrumentation.interceptor(op as never, flue, async () => {
      assert.equal(nativeExecutionContext().callSite, 'root/tool:other:safe_1');
      return instrumentation.interceptor({ type: 'task' } as never, flue, async () => 'bypassed');
    }),
    /NATIVE_TASK_CALL_SITE_REQUIRED/,
  );
  assert.equal(typeReads, 1);
  assert.equal(nameReads, 1);
  assert.equal(idReads, 1);
});

test('interceptor normalizes revoked Proxies and throwing operation getters', async () => {
  const instrumentation = nativeExecutionInstrumentation();
  const { proxy: revokedOp, revoke: revokeOp } = Proxy.revocable({ type: 'model' }, {});
  revokeOp();
  await assert.rejects(
    () => instrumentation.interceptor(revokedOp as never, flue, async () => 'nope'),
    /NATIVE_CALL_SITE_INVALID/,
  );

  const { proxy: revokedFlue, revoke: revokeFlue } = Proxy.revocable({ instanceId: 'f1' }, {});
  revokeFlue();
  await assert.rejects(
    () => instrumentation.interceptor({ type: 'model' } as never, revokedFlue as never, async () => 'nope'),
    /NATIVE_MODEL_CONTEXT_REQUIRED/,
  );

  for (const badOp of [
    { get type() { throw new Error('type boom'); } },
    { type: 'tool', get toolName() { throw new Error('name boom'); }, toolCallId: '1' },
    { type: 'tool', toolName: 'other', get toolCallId() { throw new Error('id boom'); } },
  ]) {
    await assert.rejects(
      () => instrumentation.interceptor(badOp as never, flue, async () => 'nope'),
      /NATIVE_CALL_SITE_INVALID/,
    );
  }
});
