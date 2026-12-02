import { AsyncLocalStorage } from 'node:async_hooks';
import type { FlueExecutionContext, FlueInstrumentation } from '@flue/runtime';
import { requireCondition } from './contracts.ts';

interface NativeExecutionContext {
  flue: FlueExecutionContext;
  callSite: string;
}
const context = new AsyncLocalStorage<NativeExecutionContext>();

export function nativeExecutionContext(): NativeExecutionContext {
  const current = context.getStore();
  requireCondition(current, 'NATIVE_MODEL_CONTEXT_REQUIRED');
  return current;
}

const CALL_SITE_SEGMENT = /^[a-z0-9_.:-]{1,100}$/;
const TOOL_NAME_SEGMENT = /^[A-Za-z0-9_.-]{1,200}$/;
const TOOL_CALL_ID_SEGMENT = /^[A-Za-z0-9_.:-]{1,200}$/;

function isNonArrayObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function withNativeCallSite<T>(name: string, run: () => Promise<T>): Promise<T> {
  const current = nativeExecutionContext();
  requireCondition(typeof name === 'string' && !name.startsWith('tool:') && CALL_SITE_SEGMENT.test(name), 'NATIVE_CALL_SITE_INVALID');
  requireCondition(typeof run === 'function', 'NATIVE_CALL_SITE_INVALID');
  return context.run({ ...current, callSite: `${current.callSite}/${name}` }, run);
}

export function nativeExecutionInstrumentation(): FlueInstrumentation {
  return {
    key: Symbol.for('spawn.native-runtime-context.v1'),
    observe() {},
    async interceptor(operation, flue, next) {
      requireCondition(
        isNonArrayObject(operation) && typeof operation.type === 'string' && operation.type.length > 0,
        'NATIVE_CALL_SITE_INVALID',
      );
      requireCondition(isNonArrayObject(flue), 'NATIVE_MODEL_CONTEXT_REQUIRED');
      requireCondition(typeof next === 'function', 'NATIVE_CALL_SITE_INVALID');
      const current = context.getStore();
      if (operation.type === 'task') {
        requireCondition(current && /\/tool:task:[^/]+$/.test(current.callSite), 'NATIVE_TASK_CALL_SITE_REQUIRED');
      }
      let callSite = current?.callSite ?? 'root';
      if (operation.type === 'tool') {
        requireCondition(
          typeof operation.toolName === 'string' && TOOL_NAME_SEGMENT.test(operation.toolName) &&
          typeof operation.toolCallId === 'string' && TOOL_CALL_ID_SEGMENT.test(operation.toolCallId),
          'NATIVE_CALL_SITE_INVALID',
        );
        callSite = `${callSite}/tool:${operation.toolName}:${operation.toolCallId}`;
      }
      return context.run({ flue, callSite }, next);
    },
    dispose() {},
  };
}
