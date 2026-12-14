import * as v from 'valibot';
import {
  createAssistantMessageEventStream, createProvider,
  type AssistantMessage, type Provider, type ProviderStreams,
} from '@earendil-works/pi-ai';
import {
  MODEL_ID, PROVIDER_ID, SUMMARY_MODEL_ID, WIRE_PROTOCOL,
  bindingIdentity, interruptible, modelResultSchema, parseBinding, requireCondition, sha256, signalAborted,
  type NativeAuthority,
} from './contracts.ts';
import { nativeExecutionContext } from './execution-context.ts';
import { assistantFromResponse, prepareModelRequest } from './wire.ts';

// trim() removes neither default-ignorable format characters (U+200B,
// U+2060, joiners on their own) nor blank fillers (U+2800) nor lone
// combining marks (Mn/Me, e.g. U+0301), so a conversation ID made only
// of them passed the blank check while naming nothing visible. Strip
// them from a validation copy only, so marks on a visible base and
// joiners inside visible text keep working, and the ID itself is
// passed through unchanged.
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\p{Mn}\p{Me}\u2800\u115f\u1160\u3164\uffa0\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
const hasVisibleText = (value: string): boolean =>
  value.replace(BLANK_RENDERING, '').trim().length > 0;

// As in nativeResearchProvider: an abort settles the turn even while the
// authority has not answered resolveConversation yet.
function abortable<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  // The signal is caller-supplied: a broken stand-in whose aborted getter or
  // listener registration throws must fail closed as an abort, never throw
  // out of a promise callback and leave the turn unsettled.
  if (signalAborted(signal)) {
    void pending.catch(() => {});
    return Promise.reject(new Error('NATIVE_MODEL_ABORTED'));
  }
  if (!signal) return pending;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (complete: () => void) => {
      if (settled) return;
      settled = true;
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Listener cleanup must not prevent settlement.
      }
      complete();
    };
    const onAbort = () => finish(() => reject(new Error('NATIVE_MODEL_ABORTED')));
    try {
      signal.addEventListener('abort', onAbort, { once: true });
    } catch {
      finish(() => reject(new Error('NATIVE_MODEL_ABORTED')));
    }
    pending.then(
      value => finish(() => resolve(value)),
      error => finish(() => reject(error)),
    );
  });
}

function safeModelId(model: unknown): string {
  try {
    if (model === null || typeof model !== 'object') return '';
    const id = (model as { id?: unknown }).id;
    return typeof id === 'string' ? id : '';
  } catch {
    return '';
  }
}

export function nativeFundedProvider(authority: () => NativeAuthority): Provider {
  const stream: ProviderStreams['stream'] = (model, context, options) => {
    const output = createAssistantMessageEventStream();
    const execution = nativeExecutionContext();
    void (async () => {
      const signal = options !== null && typeof options === 'object' ? options.signal : undefined;
      requireCondition(typeof authority === 'function', 'NATIVE_AUTHORITY_UNAVAILABLE');
      const native = authority();
      requireCondition(
        native !== null &&
          typeof native === 'object' &&
          !Array.isArray(native) &&
          typeof native.resolveConversation === 'function' &&
          typeof native.executeModel === 'function',
        'NATIVE_AUTHORITY_UNAVAILABLE',
      );
      requireCondition(
        execution.flue !== null && typeof execution.flue === 'object' && !Array.isArray(execution.flue),
        'NATIVE_INSTANCE_CONTEXT_REQUIRED',
      );
      const eventContext = execution.flue.eventContext;
      requireCondition(
        eventContext === undefined ||
          (eventContext !== null && typeof eventContext === 'object' && !Array.isArray(eventContext)),
        'NATIVE_INSTANCE_CONTEXT_REQUIRED',
      );
      const eventId = eventContext?.id;
      const runtimeInstanceId = execution.flue.instanceId;
      requireCondition(
        (eventId === undefined || (typeof eventId === 'string' && hasVisibleText(eventId))) &&
          (runtimeInstanceId === undefined || (typeof runtimeInstanceId === 'string' && hasVisibleText(runtimeInstanceId))),
        'NATIVE_INSTANCE_CONTEXT_REQUIRED',
      );
      requireCondition(
        eventId === undefined || runtimeInstanceId === undefined || eventId === runtimeInstanceId,
        'NATIVE_CONVERSATION_MISMATCH',
      );
      const instanceId = eventId ?? runtimeInstanceId;
      requireCondition(instanceId, 'NATIVE_INSTANCE_CONTEXT_REQUIRED');
      requireCondition(!signalAborted(signal), 'NATIVE_MODEL_ABORTED');
      const binding = parseBinding(await abortable(Promise.resolve(native.resolveConversation(instanceId)), signal));
      const identity = await bindingIdentity(binding);
      requireCondition(identity.conversation_id === instanceId, 'NATIVE_CONVERSATION_MISMATCH');
      const request = await prepareModelRequest(binding, identity.binding_hash, execution.callSite, model, context, options);
      requireCondition(!signalAborted(signal), 'NATIVE_MODEL_ABORTED');
      requireCondition(Date.now() < binding.deadline_ms, 'NATIVE_MODEL_DEADLINE_EXCEEDED');
      const pin = binding.work_preference;
      if (pin) requireCondition(typeof native.executePreferenceModel === 'function', 'NATIVE_PREFERENCE_AUTHORITY_REQUIRED');
      const pending = pin ? native.executePreferenceModel!(request, pin) : native.executeModel(request);
      const result = v.parse(modelResultSchema, await interruptible(pending, binding.deadline_ms, signal));
      requireCondition(result.request_key === request.request_key && result.wire_sha256 === request.wire_sha256,
        'NATIVE_ORIGINAL_MISMATCH');
      requireCondition(result.state === 'recorded', 'NATIVE_EFFECT_OUTCOME_UNKNOWN');
      requireCondition(await sha256(result.response_text) === result.response_sha256, 'NATIVE_RESPONSE_HASH_MISMATCH');
      const message = assistantFromResponse(result.response_text, model, result.http_status);
      // The prepared wire caps this funded call's generation at the lower of
      // the binding cap and any caller maxTokens (wire.ts). A recorded
      // response reporting more completion tokens than that effective limit
      // captured in the prepared request cannot describe the authorized
      // call, so its usage is not accounting evidence for it.
      let effectiveLimit: unknown;
      try { effectiveLimit = JSON.parse(request.wire_text)?.max_tokens; } catch { effectiveLimit = undefined; }
      requireCondition(Number.isSafeInteger(effectiveLimit) && (effectiveLimit as number) > 0 &&
        (effectiveLimit as number) <= binding.max_output_tokens &&
        message.usage.output <= (effectiveLimit as number), 'NATIVE_USAGE_REQUIRED');
      // An OpenAI-shape context error carries no top-level id, and assistantFromResponse
      // leaves responseId unset for it. Only that error may omit the id; any id that is
      // present, and every completion, must match the recorded provider request.
      requireCondition(message.responseId === result.provider_request_id ||
        (message.stopReason === 'error' && message.responseId === undefined), 'NATIVE_PROVIDER_RECEIPT_MISMATCH');
      requireCondition(!signalAborted(signal), 'NATIVE_MODEL_ABORTED');
      requireCondition(Date.now() < binding.deadline_ms, 'NATIVE_MODEL_DEADLINE_EXCEEDED');
      message.usage.cost.total = Number(result.cost_micro_usd) / 1_000_000;
      if (message.stopReason === 'error') {
        output.push({ type: 'error', reason: 'error', error: message });
        return;
      }
      const reason = message.stopReason;
      requireCondition(reason === 'stop' || reason === 'length' || reason === 'toolUse', 'NATIVE_FINISH_REASON_INVALID');
      output.push({ type: 'start', partial: message });
      for (let index = 0; index < message.content.length; index++) {
        const part = message.content[index];
        if (part.type === 'text') {
          output.push({ type: 'text_start', contentIndex: index, partial: message });
          output.push({ type: 'text_delta', contentIndex: index, delta: part.text, partial: message });
          output.push({ type: 'text_end', contentIndex: index, content: part.text, partial: message });
        } else if (part.type === 'toolCall') {
          output.push({ type: 'toolcall_start', contentIndex: index, partial: message });
          output.push({ type: 'toolcall_end', contentIndex: index, toolCall: part, partial: message });
        }
      }
      output.push({ type: 'done', reason, message });
    })().catch(error => {
      const code = error instanceof Error && /^NATIVE_[A-Z_]+$/.test(error.message)
        ? error.message : 'NATIVE_PROVIDER_FAILED';
      const reason = code === 'NATIVE_MODEL_ABORTED' ? 'aborted' : 'error';
      const modelId = safeModelId(model);
      const message: AssistantMessage = {
        role: 'assistant', content: [], api: WIRE_PROTOCOL, provider: PROVIDER_ID, model: modelId,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: reason, errorMessage: code, timestamp: 0,
      };
      output.push({ type: 'error', reason, error: message });
    });
    return output;
  };
  return createProvider({
    id: PROVIDER_ID,
    auth: { apiKey: { name: 'Native funding service binding', resolve: async () => ({ auth: {} }) } },
    models: [MODEL_ID, SUMMARY_MODEL_ID].map(id => ({
      id, name: id, api: WIRE_PROTOCOL, provider: PROVIDER_ID, baseUrl: 'https://native.invalid',
      reasoning: false, input: ['text'] as ['text'], contextWindow: 16_384, maxTokens: 2048,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    })),
    api: { stream, streamSimple: stream },
  });
}
