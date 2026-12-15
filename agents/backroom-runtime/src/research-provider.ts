import * as v from 'valibot';
import { createAssistantMessageEventStream, createProvider,
  type AssistantMessage, type Provider, type ProviderStreams } from '@earendil-works/pi-ai';
import { NATIVE_RESEARCH_MODEL, NATIVE_RESEARCH_PROTOCOL, NATIVE_RESEARCH_PROVIDER,
  type NativeResearchAuthority } from './native-research-contract.ts';
import { interruptible, requireCondition, sha256, signalAborted } from './contracts.ts';
import { nativeExecutionContext } from './execution-context.ts';
import { parseResearchBinding, researchReplySchema } from './research-contracts.ts';
import { selectResearchOriginal } from './research-wire.ts';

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

function abortable<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  // The signal is caller-supplied: a broken stand-in whose aborted getter or
  // listener registration throws must fail closed as an abort, never throw
  // out of a promise callback and leave the turn unsettled.
  if (signalAborted(signal)) {
    void pending.catch(() => {});
    return Promise.reject(new Error('NATIVE_RESEARCH_ABORTED'));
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
    const onAbort = () => finish(() => reject(new Error('NATIVE_RESEARCH_ABORTED')));
    try {
      signal.addEventListener('abort', onAbort, { once: true });
    } catch {
      finish(() => reject(new Error('NATIVE_RESEARCH_ABORTED')));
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

export function nativeResearchProvider(authority: () => NativeResearchAuthority): Provider {
  const stream: ProviderStreams['stream'] = (model, context, options) => {
    const output = createAssistantMessageEventStream(), execution = nativeExecutionContext();
    void (async () => {
      const signal = options !== null && typeof options === 'object' ? options.signal : undefined;
      requireCondition(typeof authority === 'function', 'NATIVE_RESEARCH_AUTHORITY_UNAVAILABLE');
      const native = authority();
      requireCondition(
        native !== null &&
          typeof native === 'object' &&
          !Array.isArray(native) &&
          typeof native.resolveConversation === 'function' &&
          typeof native.executeModel === 'function',
        'NATIVE_RESEARCH_AUTHORITY_UNAVAILABLE',
      );
      requireCondition(
        execution.flue !== null && typeof execution.flue === 'object' && !Array.isArray(execution.flue),
        'NATIVE_RESEARCH_CONTEXT_REQUIRED',
      );
      const eventContext = execution.flue.eventContext;
      requireCondition(
        eventContext === undefined ||
          (eventContext !== null && typeof eventContext === 'object' && !Array.isArray(eventContext)),
        'NATIVE_RESEARCH_CONTEXT_REQUIRED',
      );
      const eventId = eventContext?.id;
      const runtimeInstanceId = execution.flue.instanceId;
      requireCondition(
        (eventId === undefined || (typeof eventId === 'string' && hasVisibleText(eventId))) &&
          (runtimeInstanceId === undefined || (typeof runtimeInstanceId === 'string' && hasVisibleText(runtimeInstanceId))),
        'NATIVE_RESEARCH_CONTEXT_REQUIRED',
      );
      requireCondition(
        eventId === undefined || runtimeInstanceId === undefined || eventId === runtimeInstanceId,
        'NATIVE_RESEARCH_CONTEXT_CHANGED',
      );
      const instance = eventId ?? runtimeInstanceId;
      requireCondition(instance, 'NATIVE_RESEARCH_CONTEXT_REQUIRED');
      requireCondition(!signalAborted(signal), 'NATIVE_RESEARCH_ABORTED');
      const rawBinding = await abortable(Promise.resolve(native.resolveConversation(instance)), signal);
      requireCondition(!signalAborted(signal), 'NATIVE_RESEARCH_ABORTED');
      const binding = await parseResearchBinding(rawBinding);
      requireCondition(binding.conversation_id === instance, 'NATIVE_RESEARCH_CONTEXT_CHANGED');
      requireCondition(!signalAborted(signal), 'NATIVE_RESEARCH_ABORTED');
      requireCondition(Date.now() < binding.deadline_ms, 'NATIVE_RESEARCH_DEADLINE_EXCEEDED');
      const original = await selectResearchOriginal(binding, execution.callSite, model, context, options);
      requireCondition(!signalAborted(signal), 'NATIVE_RESEARCH_ABORTED');
      requireCondition(Date.now() < binding.deadline_ms, 'NATIVE_RESEARCH_DEADLINE_EXCEEDED');
      const result = v.parse(researchReplySchema, await interruptible(
        native.executeModel(original),
        binding.deadline_ms,
        signal,
        { aborted: 'NATIVE_RESEARCH_ABORTED', deadlineExceeded: 'NATIVE_RESEARCH_DEADLINE_EXCEEDED' },
      ));
      requireCondition(result.binding_hash === binding.binding_hash && result.wire_sha256 === binding.wire_sha256 &&
        result.output_hash === await sha256(result.output) &&
        // The binding caps this single funded call; a reply reporting more
        // output tokens than the cap cannot describe the authorized call.
        result.output_tokens <= binding.max_output_tokens &&
        result.input_tokens <= 131_072 &&
        // The binding always carries system instructions and a visible
        // message, so a settled reply claiming the prompt cost zero input
        // tokens cannot describe the funded call, the mirror of the settled
        // zero-output-token refusal. Held accounting is not settled yet.
        (result.accounting !== 'settled' || result.input_tokens > 0),
      'NATIVE_RESEARCH_ORIGINAL_CHANGED');
      requireCondition(!signalAborted(signal), 'NATIVE_RESEARCH_ABORTED');
      requireCondition(Date.now() < binding.deadline_ms, 'NATIVE_RESEARCH_DEADLINE_EXCEEDED');
      const message: AssistantMessage = {
        role: 'assistant', content: [{ type: 'text', text: result.output }],
        api: NATIVE_RESEARCH_PROTOCOL, provider: NATIVE_RESEARCH_PROVIDER, model: NATIVE_RESEARCH_MODEL,
        responseId: result.operation_id, stopReason: 'stop', timestamp: 0,
        usage: { input: result.input_tokens, output: result.output_tokens,
          cacheRead: 0, cacheWrite: 0, totalTokens: result.input_tokens + result.output_tokens,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      output.push({ type: 'start', partial: message });
      output.push({ type: 'text_start', contentIndex: 0, partial: message });
      output.push({ type: 'text_delta', contentIndex: 0, delta: result.output, partial: message });
      output.push({ type: 'text_end', contentIndex: 0, content: result.output, partial: message });
      output.push({ type: 'done', reason: 'stop', message });
    })().catch(error => {
      const code = error instanceof Error && /^NATIVE_[A-Z_]+$/.test(error.message)
        ? error.message : 'NATIVE_RESEARCH_PROVIDER_FAILED';
      const reason = code === 'NATIVE_RESEARCH_ABORTED' ? 'aborted' : 'error';
      const modelId = safeModelId(model);
      const message: AssistantMessage = {
        role: 'assistant', content: [], api: NATIVE_RESEARCH_PROTOCOL,
        provider: NATIVE_RESEARCH_PROVIDER, model: modelId,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: reason, errorMessage: code, timestamp: 0,
      };
      output.push({ type: 'error', reason, error: message });
    });
    return output;
  };
  return createProvider({
    id: NATIVE_RESEARCH_PROVIDER,
    auth: { apiKey: { name: 'Native research authority binding', resolve: async () => ({ auth: {} }) } },
    models: [{ id: NATIVE_RESEARCH_MODEL, name: NATIVE_RESEARCH_MODEL,
      api: NATIVE_RESEARCH_PROTOCOL, provider: NATIVE_RESEARCH_PROVIDER, baseUrl: 'https://native.invalid',
      reasoning: false, input: ['text'], contextWindow: 131_072, maxTokens: 2048,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    api: { stream, streamSimple: stream },
  });
}
