import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

type Step = { do: <T>(name: string, fn: () => Promise<T>) => Promise<T> };
type CapturedTool = {
  name: string;
  run: (ctx: {
    data: { evidence_ref: string };
    toolCallId: string;
    step: Step;
  }) => Promise<{ output: { evidence_ref: string; text: string } }>;
};
type ToolRequest = { operation_id: string; evidence_ref: string };

const state = {
  initialData: {
    binding_ref: 'b-1',
    binding_hash: 'sha256:' + 'a'.repeat(64),
    tool_version: 'spawn.native-tools.v1',
  } as Record<string, unknown>,
  tools: [] as CapturedTool[],
  authorityCalls: [] as ToolRequest[],
  authority: {
    executeTool: async (request: ToolRequest) => {
      state.authorityCalls.push(request);
      return {
        version: 'spawn.native-read-result.v1',
        operation_id: request.operation_id,
        evidence_ref: request.evidence_ref,
        text: `text for ${request.evidence_ref}`,
      };
    },
  },
};

(globalThis as unknown as { __spawnBackroomReadState: typeof state }).__spawnBackroomReadState = state;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') {
      return {
        shortCircuit: true,
        url: 'data:text/javascript,' + encodeURIComponent(`
          export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export const env = { get NATIVE_WORK() { return globalThis.__spawnBackroomReadState.authority; } };
        `),
      };
    }
    if (specifier === '@flue/runtime') {
      return {
        shortCircuit: true,
        url: 'data:text/javascript,' + encodeURIComponent(`
          export const init = () => ({});
          export const instrument = () => {};
          export const setProvider = () => {};
          export const defineSubagent = x => x;
          export const useInitialData = () => globalThis.__spawnBackroomReadState.initialData;
          export const useModel = () => {};
          export const useSubagent = () => {};
          export const useTool = t => { globalThis.__spawnBackroomReadState.tools.push(t); };
        `),
      };
    }
    return nextResolve(specifier, context);
  },
});

const { Backroom } = await import('../src/agents/backroom.ts');

function readTool(): CapturedTool {
  state.tools.length = 0;
  Backroom();
  const tool = state.tools.find(t => t.name === 'native_read_v1');
  assert.ok(tool, 'native_read_v1 must be registered');
  return tool;
}

// Flue keys a step memo by tool call id and step name only (see the
// native_summarize_v1 comment in backroom.ts); model that memo here.
function memoizedStep(memo: Map<string, unknown>, toolCallId: string): Step {
  return {
    do: async (name, fn) => {
      const key = `${toolCallId}\n${name}`;
      if (!memo.has(key)) memo.set(key, await fn());
      return memo.get(key) as never;
    },
  };
}

test('native_read_v1 with a reused tool call id reads the new evidence_ref instead of replaying the first read', async () => {
  const read = readTool();
  state.authorityCalls.length = 0;
  const memo = new Map<string, unknown>();

  const first = await read.run({
    data: { evidence_ref: 'ev-a' },
    toolCallId: 'call-1',
    step: memoizedStep(memo, 'call-1'),
  });
  assert.equal(first.output.text, 'text for ev-a');

  // A later turn may declare the same tool call id again. The second read
  // names different evidence, so it must reach the authority rather than
  // replay the memoized first result (which then fails the evidence_ref
  // check as NATIVE_TOOL_RESULT_MISMATCH).
  const second = await read.run({
    data: { evidence_ref: 'ev-b' },
    toolCallId: 'call-1',
    step: memoizedStep(memo, 'call-1'),
  });
  assert.equal(second.output.evidence_ref, 'ev-b');
  assert.equal(second.output.text, 'text for ev-b');
  assert.deepEqual(
    state.authorityCalls.map(call => call.evidence_ref),
    ['ev-a', 'ev-b'],
  );
});

test('native_read_v1 with a reused tool call id and the same evidence_ref still replays the memoized read', async () => {
  const read = readTool();
  state.authorityCalls.length = 0;
  const memo = new Map<string, unknown>();

  const first = await read.run({
    data: { evidence_ref: 'ev-a' },
    toolCallId: 'call-2',
    step: memoizedStep(memo, 'call-2'),
  });
  const replay = await read.run({
    data: { evidence_ref: 'ev-a' },
    toolCallId: 'call-2',
    step: memoizedStep(memo, 'call-2'),
  });
  assert.deepEqual(replay, first);
  assert.equal(state.authorityCalls.length, 1);
});
