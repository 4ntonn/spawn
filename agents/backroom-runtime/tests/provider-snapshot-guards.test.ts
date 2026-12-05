import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeContext } from '@earendil-works/pi-ai';
import { MODEL_ID, WIRE_PROTOCOL, bindingIdentity, sha256, type NativeAuthority } from '../src/contracts.ts';
import { nativeExecutionInstrumentation } from '../src/execution-context.ts';
import { nativeFundedProvider } from '../src/provider.ts';
import { fixtureBinding } from './native-fixture.ts';

const PROVIDER_REQUEST_ID = 'gen_provider_snap_1';
const COMPLETION = JSON.stringify({
  id: PROVIDER_REQUEST_ID,
  model: MODEL_ID,
  choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 3, completion_tokens: 1 },
});

test('nativeFundedProvider snapshots options.signal at entry so clearing options.signal mid-flight cannot bypass abort', async () => {
  const binding = await fixtureBinding('signal_snapshot');
  const identity = await bindingIdentity(binding);
  const controller = new AbortController();
  const options: { signal?: AbortSignal } = { signal: controller.signal };

  const authority = {
    resolveConversation: async () => {
      // Caller clears options.signal while resolveConversation is pending, then aborts original signal.
      options.signal = undefined;
      controller.abort();
      return binding;
    },
    executeModel: async (request: { request_key: string; wire_sha256: string }) => ({
      protocol: WIRE_PROTOCOL,
      request_key: request.request_key,
      wire_sha256: request.wire_sha256,
      operation_id: 'op_1',
      operation_ordinal: 0,
      hold_ref: 'hold_1',
      state: 'recorded',
      provenance: 'synthetic',
      http_status: 200,
      response_text: COMPLETION,
      response_sha256: await sha256(COMPLETION),
      provider_request_id: PROVIDER_REQUEST_ID,
      receipt_ref: 'receipt_1',
      cost_micro_usd: '0',
      accounting: 'settled',
    }),
  } as unknown as NativeAuthority;

  const provider = nativeFundedProvider(() => authority);
  const model = provider.getModels().find(item => item.id === MODEL_ID)!;
  const context = normalizeContext({
    systemPrompt: 'Sealed task',
    messages: [{ role: 'user', content: 'hello', timestamp: 100 }],
  });

  const reply = await nativeExecutionInstrumentation().interceptor!(
    { type: 'model', turnId: 'snap-turn-1' } as never,
    { instanceId: identity.conversation_id } as never,
    async () => provider.streamSimple(model, context, options).result(),
  );

  assert.equal(reply.stopReason, 'aborted');
  assert.equal(reply.errorMessage, 'NATIVE_MODEL_ABORTED');
});

test('nativeFundedProvider invokes authority methods directly so Cloudflare RPC service bindings work', async () => {
  const binding = await fixtureBinding('authority_rpc_stub');
  const identity = await bindingIdentity(binding);

  function rpcMethod<T extends (...args: never[]) => unknown>(fn: T): T {
    return new Proxy(fn, {
      get(_target, prop) {
        if (prop === 'call' || prop === 'apply' || prop === 'bind') {
          return () => {
            throw new TypeError(`The RPC receiver does not implement the method "${String(prop)}".`);
          };
        }
        return Reflect.get(_target, prop);
      },
    });
  }

  const authority = {
    resolveConversation: rpcMethod(async () => binding),
    executeModel: rpcMethod(async (request: { request_key: string; wire_sha256: string }) => ({
      protocol: WIRE_PROTOCOL,
      request_key: request.request_key,
      wire_sha256: request.wire_sha256,
      operation_id: 'op_1',
      operation_ordinal: 0,
      hold_ref: 'hold_1',
      state: 'recorded',
      provenance: 'synthetic',
      http_status: 200,
      response_text: COMPLETION,
      response_sha256: await sha256(COMPLETION),
      provider_request_id: PROVIDER_REQUEST_ID,
      receipt_ref: 'receipt_1',
      cost_micro_usd: '0',
      accounting: 'settled',
    })),
  } as unknown as NativeAuthority;

  const provider = nativeFundedProvider(() => authority);
  const model = provider.getModels().find(item => item.id === MODEL_ID)!;
  const context = normalizeContext({
    systemPrompt: 'Sealed task',
    messages: [{ role: 'user', content: 'hello', timestamp: 100 }],
  });

  const reply = await nativeExecutionInstrumentation().interceptor!(
    { type: 'model', turnId: 'snap-turn-2' } as never,
    { instanceId: identity.conversation_id } as never,
    async () => provider.streamSimple(model, context, {}).result(),
  );

  assert.equal(reply.stopReason, 'stop');
});
