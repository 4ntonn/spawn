import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const pin = {
  version: 'spawn.accepted-work-preference.v1',
  selectionId: 'preference',
  releaseId: 'release',
  operationId: 'delivery',
  source: { ownerId: 'source', projectId: 'project', roomId: hash('room') },
  recipient: { ownerId: 'recipient', projectId: 'other-project', audienceId: 'reviewers' },
  childId: 'child',
  manifestSha256: hash('manifest'),
  revisionBindingDigest: hash('blinded-record'),
  objectSha256: hash('Use numbered written handoffs'),
  acceptedRevision: hash('verified-local-revision'),
  reviewReceipt: hash('review'),
  acceptanceReceipt: hash('local-acceptance'),
  authorityReceipt: hash('authority'),
};

const state = {
  initialData: {
    binding_ref: 'b-1',
    binding_hash: 'sha256:' + 'a'.repeat(64),
    tool_version: 'spawn.native-tools.v1',
  } as Record<string, unknown>,
  tools: [] as CapturedTool[],
};

(globalThis as unknown as { __spawnBackroomSummarizeState: typeof state }).__spawnBackroomSummarizeState = state;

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
          export const useInitialData = () => globalThis.__spawnBackroomSummarizeState.initialData;
          export const useModel = () => {};
          export const useSubagent = () => {};
          export const useTool = t => { globalThis.__spawnBackroomSummarizeState.tools.push(t); };
        `),
      };
    }
    return nextResolve(specifier, context);
  },
});

const { Backroom } = await import('../src/agents/backroom.ts');
const { nativeExecutionInstrumentation } = await import('../src/execution-context.ts');

function summarizeTool(withPreference: boolean): CapturedTool {
  state.tools.length = 0;
  state.initialData = {
    binding_ref: 'b-1',
    binding_hash: 'sha256:' + 'a'.repeat(64),
    tool_version: 'spawn.native-tools.v1',
    ...(withPreference ? { work_preference: pin } : {}),
  };
  Backroom();
  const tool = state.tools.find(t => t.name === 'native_summarize_v1');
  assert.ok(tool, 'native_summarize_v1 must be registered');
  return tool;
}

const instrumentation = nativeExecutionInstrumentation();
const inTool = <T>(toolCallId: string, fn: () => Promise<T>) =>
  instrumentation.interceptor({ type: 'tool', toolName: 'native_summarize_v1', toolCallId }, { instanceId: 'conv-1' }, fn);

test('native_summarize_v1 bypasses cached Flue step when work_preference is bound so revocation still blocks replay', async () => {
  const summarize = summarizeTool(true);
  let stepCalls = 0;
  let promptCalls = 0;

  await assert.rejects(
    () => inTool('op-revoked', () => summarize.run({
      data: { text: 'bounded text' },
      toolCallId: 'op-revoked',
      harness: {
        prompt: async () => {
          promptCalls++;
          throw new Error('NATIVE_PREFERENCE_REVOKED');
        },
      },
      step: {
        // Simulate Flue returning a previously cached step output without running fn.
        do: async () => {
          stepCalls++;
          return {
            version: 'spawn.native-summary-result.v1',
            operation_id: 'op-revoked',
            text: 'cached summary that must not be released',
          } as never;
        },
      },
    })),
    /NATIVE_PREFERENCE_REVOKED/,
  );

  assert.equal(stepCalls, 0, 'step.do must not be called for preference-bound summaries');
  assert.equal(promptCalls, 1, 'harness.prompt must run directly through the native authority boundary');

  // When still authorized, the preference-bound summary resolves directly via harness.prompt.
  const ok = await inTool('op-live', () => summarize.run({
    data: { text: 'bounded text' },
    toolCallId: 'op-live',
    harness: { prompt: async () => ({ text: 'live authorized summary' }) },
    step: {
      do: async () => {
        stepCalls++;
        throw new Error('unexpected step.do call');
      },
    },
  }));
  assert.equal(stepCalls, 0);
  assert.deepEqual(ok, {
    output: {
      version: 'spawn.native-summary-result.v1',
      operation_id: 'op-live',
      text: 'live authorized summary',
    },
  });
});

test('native_summarize_v1 still uses a summarize-v1 step bound to its text for ordinary non-preference work', async () => {
  const summarize = summarizeTool(false);
  const stepNames: string[] = [];
  const res = await inTool('op-ordinary', () => summarize.run({
    data: { text: 'ordinary text' },
    toolCallId: 'op-ordinary',
    harness: { prompt: async () => ({ text: 'ordinary summary' }) },
    step: {
      do: async (name, fn) => {
        stepNames.push(name);
        return fn();
      },
    },
  }));
  assert.deepEqual(stepNames, [`summarize-v1:${hash(JSON.stringify('ordinary text'))}`]);
  assert.deepEqual(res, {
    output: {
      version: 'spawn.native-summary-result.v1',
      operation_id: 'op-ordinary',
      text: 'ordinary summary',
    },
  });
});
