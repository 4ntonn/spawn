import * as v from 'valibot';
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
    await this.native.prepareDispatch(intent);
    const receipt = v.parse(receiptSchema, await this.openConversation(intent.conversation_id).dispatch({
      message: binding.message,
      initialData: { binding_ref: binding.binding_ref, binding_hash: intent.binding_hash,
        tool_version: binding.tool_version },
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
    const admission = await this.native.readAdmission(binding.binding_ref);
    requireCondition(admission !== null && admission !== undefined, 'NATIVE_ADMISSION_NOT_RECORDED');
    const receipt = v.parse(receiptSchema, admission);
    requireCondition(receipt.submissionId === submissionId, 'NATIVE_SUBMISSION_MISMATCH');
    return this.openConversation(intent.conversation_id).read(receipt.submissionId);
  }

  async abort(bindingRef: string): Promise<void> {
    assertIdentifier(bindingRef, 'NATIVE_BINDING_REF_INVALID');
    const binding = parseBinding(await this.native.resolveWork(bindingRef, 'abort'), bindingRef);
    const intent = await bindingIdentity(binding);
    await this.native.stop(binding.binding_ref);
    await this.openConversation(intent.conversation_id).abort();
  }
}
