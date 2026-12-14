import { existingAdmission, type NativeAdmissionRecovery } from './admission-recovery.ts';
import * as v from 'valibot';
import type { NativeResearchAuthority, NativeResearchSelector } from './native-research-contract.ts';
import type { RuntimeConversation } from './bridge.ts';
import { canonicalJson, nativeConversationError, requireCondition } from './contracts.ts';
import { parseResearchBinding, researchAdmissionSchema, researchSelectorSchema } from './research-contracts.ts';

function hasMethods(value: unknown, methods: readonly string[]): boolean {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    return methods.every(method => typeof record[method] === 'function');
  } catch {
    return false;
  }
}

export class NativeResearchBridge {
  private native: NativeResearchAuthority;
  private conversation: (id: string) => RuntimeConversation;
  private readonly recoverAdmission?: NativeAdmissionRecovery;
  constructor(native: NativeResearchAuthority, conversation: (id: string) => RuntimeConversation, recoverAdmission?: NativeAdmissionRecovery) {
    requireCondition(
      hasMethods(native, ['resolve', 'prepare', 'admitted', 'admission', 'stop']),
      'NATIVE_RESEARCH_AUTHORITY_UNAVAILABLE',
    );
    requireCondition(typeof conversation === 'function', 'NATIVE_RESEARCH_CONVERSATION_UNAVAILABLE');
    this.native = native;
    this.conversation = conversation;
    this.recoverAdmission = recoverAdmission;
  }
  private openConversation(id: string): RuntimeConversation {
    let conv: RuntimeConversation;
    try {
      conv = this.conversation(id);
    } catch (error) {
      throw nativeConversationError(error, 'NATIVE_RESEARCH_CONVERSATION_UNAVAILABLE');
    }
    requireCondition(hasMethods(conv, ['dispatch', 'read', 'abort']), 'NATIVE_RESEARCH_CONVERSATION_UNAVAILABLE');
    return conv;
  }
  private async resolveBinding(selector: NativeResearchSelector, operation: 'dispatch' | 'read' | 'abort') {
    let requestedJson: string;
    try {
      requestedJson = canonicalJson(selector);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('NATIVE_JSON_')) throw error;
      throw new Error('NATIVE_RESEARCH_SELECTOR_INVALID');
    }
    const parsed = v.safeParse(researchSelectorSchema, JSON.parse(requestedJson));
    requireCondition(parsed.success, 'NATIVE_RESEARCH_SELECTOR_INVALID');
    const requested = parsed.output;
    const binding = await parseResearchBinding(await this.native.resolve({ ...requested }, operation), {
      allowLegacyDateLabel: operation !== 'dispatch',
    });
    requireCondition(canonicalJson(binding.selector) === canonicalJson(requested), 'NATIVE_RESEARCH_SCOPE_MISMATCH');
    return binding;
  }
  async send(selector: NativeResearchSelector) {
    const binding = await this.resolveBinding(selector, 'dispatch');
    const intent = { selector: { ...binding.selector }, binding_ref: binding.binding_ref,
      binding_hash: binding.binding_hash, conversation_id: binding.conversation_id,
      delivery_key: binding.delivery_key };
    const recoverExpired = async () => {
      const recorded = await existingAdmission(() => this.native.admission({ ...binding.selector }),
        'NATIVE_RESEARCH_ADMISSION_NOT_RECORDED');
      if (recorded) return recorded;
      const recovered = await this.recoverAdmission?.({ binding_ref: intent.binding_ref, binding_hash: intent.binding_hash,
        conversation_id: intent.conversation_id, delivery_key: intent.delivery_key });
      requireCondition(recovered, 'NATIVE_RESEARCH_DEADLINE_EXCEEDED');
      const receipt = v.parse(researchAdmissionSchema, recovered);
      await this.native.admitted(structuredClone(intent), structuredClone(receipt));
      return receipt;
    };
    if (Date.now() >= binding.deadline_ms) return recoverExpired();
    const conversation = this.openConversation(binding.conversation_id);
    await this.native.prepare(structuredClone(intent));
    if (Date.now() >= binding.deadline_ms) return recoverExpired();
    const receipt = v.parse(researchAdmissionSchema, await conversation.dispatch({
      message: binding.message, initialData: { binding_ref: binding.binding_ref,
        binding_hash: binding.binding_hash, system_instructions: binding.system_instructions },
      idempotencyKey: binding.delivery_key,
    }));
    await this.native.admitted(structuredClone(intent), structuredClone(receipt));
    return receipt;
  }
  async read(selector: NativeResearchSelector) {
    const binding = await this.resolveBinding(selector, 'read');
    // The authority answers null for a run it never admitted.
    const admission = await this.native.admission({ ...binding.selector });
    requireCondition(admission !== null && admission !== undefined, 'NATIVE_RESEARCH_ADMISSION_NOT_RECORDED');
    const receipt = v.parse(researchAdmissionSchema, admission);
    return this.openConversation(binding.conversation_id).read(receipt.submissionId);
  }
  async abort(selector: NativeResearchSelector) {
    const binding = await this.resolveBinding(selector, 'abort');
    // Validate the handle before any side-effect, but still attempt both
    // cancellations: an unavailable handle must not skip the native stop,
    // and a failing native stop must not leave the live conversation
    // running. A native stop failure surfaces first, as on main: the run
    // may still be active, which outranks an unavailable handle.
    let conversation: RuntimeConversation | undefined;
    let failure: unknown;
    let failed = false;
    let stopFailure: unknown;
    let stopFailed = false;
    try {
      conversation = this.openConversation(binding.conversation_id);
    } catch (error) {
      failure = error;
      failed = true;
    }
    try {
      await this.native.stop({ ...binding.selector });
    } catch (error) {
      stopFailure = error;
      stopFailed = true;
    }
    if (conversation) {
      try {
        await conversation.abort();
      } catch (error) {
        if (!failed) { failure = error; failed = true; }
      }
    }
    if (stopFailed) throw stopFailure;
    if (failed) throw failure;
  }
}
