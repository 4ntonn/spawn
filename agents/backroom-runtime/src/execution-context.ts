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
// The FlueExecutionOperation union: anything else (a padded 'task ', an
// unknown framework phase) must not fall through and inherit the current
// or root call site, which would skip the task guard below and attribute
// model work to the root identity.
const OPERATION_TYPES = new Set(['agent', 'model', 'tool', 'task', 'coordinator']);

function isNonArrayObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  try {
    return !Array.isArray(value);
  } catch {
    return false;
  }
}

function readProperty(obj: Record<string, unknown>, key: string): unknown {
  try {
    return obj[key];
  } catch {
    return undefined;
  }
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
      requireCondition(isNonArrayObject(operation), 'NATIVE_CALL_SITE_INVALID');
      const opType = readProperty(operation, 'type');
      requireCondition(typeof opType === 'string' && OPERATION_TYPES.has(opType), 'NATIVE_CALL_SITE_INVALID');
      requireCondition(isNonArrayObject(flue), 'NATIVE_MODEL_CONTEXT_REQUIRED');
      requireCondition(typeof next === 'function', 'NATIVE_CALL_SITE_INVALID');
      const current = context.getStore();
      if (opType === 'task') {
        requireCondition(current && /\/tool:task:[^/]+$/.test(current.callSite), 'NATIVE_TASK_CALL_SITE_REQUIRED');
      }
      let callSite = current?.callSite ?? 'root';
      if (opType === 'tool') {
        const toolName = readProperty(operation, 'toolName');
        const toolCallId = readProperty(operation, 'toolCallId');
        requireCondition(
          typeof toolName === 'string' && TOOL_NAME_SEGMENT.test(toolName) &&
          typeof toolCallId === 'string' && TOOL_CALL_ID_SEGMENT.test(toolCallId),
          'NATIVE_CALL_SITE_INVALID',
        );
        callSite = `${callSite}/tool:${toolName}:${toolCallId}`;
      }
      return context.run({ flue, callSite }, next);
    },
    dispose() {},
  };
}
