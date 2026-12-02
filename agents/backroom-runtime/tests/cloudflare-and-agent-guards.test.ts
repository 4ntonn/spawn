import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

type CapturedTool = {
  name: string;
  run: (ctx: {
    data: { text: string };
    toolCallId: string;
    harness: { prompt: (text: string) => Promise<{ text: unknown }> };
    step: { do: <T>(name: string, fn: () => Promise<T>) => Promise<T> };
  }) => Promise<{ output: unknown }>;
};

const registeredTools: CapturedTool[] = [];

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') {
      return { shortCircuit: true, url: 'data:text/javascript,export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export const env = {};' };
    }
    if (specifier === '@flue/runtime') {
      return {
        shortCircuit: true,
        url: 'data:text/javascript,' + encodeURIComponent(`
          export const init = () => ({});
          export const instrument = () => {};
          export const setProvider = () => {};
          export const defineSubagent = x => x;
          export const useInitialData = () => ({ binding_ref: 'b-1', binding_hash: 'sha256:' + 'a'.repeat(64), tool_version: 'spawn.native-tools.v1' });
          export const useModel = () => {};
          export const useSubagent = () => {};
          export const useTool = t => { globalThis.__spawnCapturedTools.push(t); };
        `),
      };
    }
    return nextResolve(specifier, context);
  },
});

(globalThis as unknown as { __spawnCapturedTools: CapturedTool[] }).__spawnCapturedTools = registeredTools;

const { BackroomRuntime, NativeResearchRuntime } = await import('../src/cloudflare.ts');
const { Backroom } = await import('../src/agents/backroom.ts');
const { nativeExecutionInstrumentation } = await import('../src/execution-context.ts');

test('BackroomRuntime and NativeResearchRuntime fail closed when authority bindings or env are missing', () => {
  const backroomNoBinding = new BackroomRuntime({} as never, {} as never);
  assert.throws(() => backroomNoBinding.send('b-1'), /NATIVE_AUTHORITY_UNAVAILABLE/);
  assert.throws(() => backroomNoBinding.read('b-1', 'sub-1'), /NATIVE_AUTHORITY_UNAVAILABLE/);
  assert.throws(() => backroomNoBinding.abort('b-1'), /NATIVE_AUTHORITY_UNAVAILABLE/);

  const backroomNoEnv = new BackroomRuntime({} as never, undefined as never);
  assert.throws(() => backroomNoEnv.send('b-1'), /NATIVE_AUTHORITY_UNAVAILABLE/);

  const researchNoEnv = new NativeResearchRuntime({} as never, undefined as never);
  assert.throws(
    () => researchNoEnv.send({ binding_ref: 'b-1', binding_hash: 'sha256:' + 'a'.repeat(64) } as never),
    /NATIVE_RESEARCH_AUTHORITY_UNAVAILABLE/,
  );
});

test('Backroom native_summarize_v1 validates summary schema and operation_id on live and replayed results', async () => {
  registeredTools.length = 0;
  Backroom();
  const summarize = registeredTools.find(tool => tool.name === 'native_summarize_v1');
  assert.ok(summarize, 'native_summarize_v1 must be registered');
  const instrumentation = nativeExecutionInstrumentation();
  const inTool = <T>(toolCallId: string, fn: () => Promise<T>) =>
    instrumentation.interceptor({ type: 'tool', toolName: 'native_summarize_v1', toolCallId }, { instanceId: 'conv-1' }, fn);

  await assert.rejects(
    () => inTool('op-live', () => summarize.run({
      data: { text: 'hello' },
      toolCallId: 'op-live',
      harness: { prompt: async () => ({ text: 123 as unknown as string }) },
      step: { do: async (_name, fn) => fn() },
    })),
    /Invalid type|expected string/i,
  );

  await assert.rejects(
    () => inTool('op-expected', () => summarize.run({
      data: { text: 'hello' },
      toolCallId: 'op-expected',
      harness: { prompt: async () => ({ text: 'ok' }) },
      step: {
        do: async () => ({
          version: 'spawn.native-summary-result.v1',
          operation_id: 'op-stale-other',
          text: 'cached summary',
        }) as never,
      },
    })),
    /NATIVE_TOOL_RESULT_MISMATCH/,
  );

  const ok = await inTool('op-ok', () => summarize.run({
    data: { text: 'hello' },
    toolCallId: 'op-ok',
    harness: { prompt: async () => ({ text: 'concise summary' }) },
    step: { do: async (_name, fn) => fn() },
  }));
  assert.deepEqual(ok, {
    output: {
      version: 'spawn.native-summary-result.v1',
      operation_id: 'op-ok',
      text: 'concise summary',
    },
  });
});
