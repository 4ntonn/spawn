import * as v from 'valibot';
import { preferenceTaskMessage } from './work-preference.ts';
import {
  bindingIdentity, parseBinding, receiptSchema, requireCondition,
  type NativeAuthority, type NativeDispatchReceipt,
} from './contracts.ts';

export interface RuntimeConversation {
  dispatch(input: { message: string; initialData: unknown; idempotencyKey: string }): Promise<NativeDispatchReceipt>;
  read(submissionId: string): Promise<unknown>;
  abort(): Promise<void>;
}

const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;

function assertIdentifier(value: unknown, code: string): asserts value is string {
  requireCondition(typeof value === 'string' && IDENTIFIER_PATTERN.test(value), code);
}

export class NativeRuntimeBridge {
  private native: NativeAuthority;
  private conversation: (id: string) => RuntimeConversation;

  constructor(native: NativeAuthority, conversation: (id: string) => RuntimeConversation) {
    requireCondition(
      native !== null &&
        typeof native === 'object' &&
        !Array.isArray(native) &&
        typeof native.resolveWork === 'function' &&
        typeof native.prepareDispatch === 'function' &&
        typeof native.recordAdmission === 'function' &&
        typeof native.readAdmission === 'function' &&
        typeof native.stop === 'function',
      'NATIVE_AUTHORITY_UNAVAILABLE',
    );
    requireCondition(typeof conversation === 'function', 'NATIVE_CONVERSATION_UNAVAILABLE');
    this.native = native;
    this.conversation = conversation;
  }

  private openConversation(id: string): RuntimeConversation {
    const conv = this.conversation(id);
    requireCondition(
      conv !== null && typeof conv === 'object' && !Array.isArray(conv) &&
      typeof conv.dispatch === 'function' && typeof conv.read === 'function' && typeof conv.abort === 'function',
      'NATIVE_CONVERSATION_UNAVAILABLE',
    );
    return conv;
  }

  async send(bindingRef: string): Promise<NativeDispatchReceipt> {
    assertIdentifier(bindingRef, 'NATIVE_BINDING_REF_INVALID');
    const binding = parseBinding(await this.native.resolveWork(bindingRef, 'dispatch'), bindingRef);
    const intent = await bindingIdentity(binding);
    const pin = binding.work_preference;
    // Validate the conversation handle before any authority side-effect: a
    // failed send must not leave a prepared intent with no dispatch behind.
    const conversation = this.openConversation(intent.conversation_id);
    let message = binding.message;
    if (pin) {
      requireCondition(typeof this.native.preparePreferenceDispatch === 'function', 'NATIVE_PREFERENCE_AUTHORITY_REQUIRED');
      const text = await this.native.preparePreferenceDispatch(intent, structuredClone(pin));
      message = preferenceTaskMessage(binding.message, text, pin);
    } else {
      await this.native.prepareDispatch(intent);
    }
    const receipt = v.parse(receiptSchema, await conversation.dispatch({
      message,
      initialData: { binding_ref: binding.binding_ref, binding_hash: intent.binding_hash,
        tool_version: binding.tool_version, ...(pin ? { work_preference: pin } : {}) },
      idempotencyKey: intent.delivery_key,
    }));
    await this.native.recordAdmission(intent, receipt);
    return receipt;
  }

  async read(bindingRef: string, submissionId: string): Promise<unknown> {
    assertIdentifier(bindingRef, 'NATIVE_BINDING_REF_INVALID');
    assertIdentifier(submissionId, 'NATIVE_SUBMISSION_ID_INVALID');
    const binding = parseBinding(await this.native.resolveWork(bindingRef, 'read'), bindingRef);
    const intent = await bindingIdentity(binding);
    // Work that was never admitted has no receipt to read, as in NativeResearchBridge.read.
    const pin = binding.work_preference;
    if (pin) requireCondition(typeof this.native.readPreferenceAdmission === 'function', 'NATIVE_PREFERENCE_AUTHORITY_REQUIRED');
    const admission = pin
      ? await this.native.readPreferenceAdmission!(structuredClone(intent), structuredClone(pin))
      : await this.native.readAdmission(binding.binding_ref);
    requireCondition(admission !== null && admission !== undefined, 'NATIVE_ADMISSION_NOT_RECORDED');
    const receipt = v.parse(receiptSchema, admission);
    requireCondition(receipt.submissionId === submissionId, 'NATIVE_SUBMISSION_MISMATCH');
    const output = await this.openConversation(intent.conversation_id).read(receipt.submissionId);
    if (pin) {
      const currentAdmission = await this.native.readPreferenceAdmission!(structuredClone(intent), structuredClone(pin));
      requireCondition(currentAdmission !== null && currentAdmission !== undefined, 'NATIVE_ADMISSION_NOT_RECORDED');
      const current = v.parse(receiptSchema, currentAdmission);
      requireCondition(current.submissionId === receipt.submissionId && current.uid === receipt.uid &&
        current.acceptedAt === receipt.acceptedAt, 'NATIVE_SUBMISSION_MISMATCH');
    }
    return output;
  }

  async abort(bindingRef: string): Promise<void> {
    assertIdentifier(bindingRef, 'NATIVE_BINDING_REF_INVALID');
    const binding = parseBinding(await this.native.resolveWork(bindingRef, 'abort'), bindingRef);
    const intent = await bindingIdentity(binding);
    // Stop the native run first: it is the one effect that still works when
    // the conversation handle is broken, and the run may already be live.
    // The refusal still surfaces below when the conversation cannot be
    // opened, so a broken handle is never reported as a clean abort.
    await this.native.stop(binding.binding_ref);
    const conversation = this.openConversation(intent.conversation_id);
    await conversation.abort();
  }
}
