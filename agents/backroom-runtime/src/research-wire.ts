import {
  getCurrentSystemPrompt, getCurrentTools, type Api, type Model,
  type SimpleStreamOptions, type TranscriptContext,
} from '@earendil-works/pi-ai';
import {
  NATIVE_RESEARCH_PROVIDER, NATIVE_RESEARCH_MODEL, NATIVE_RESEARCH_PROTOCOL,
  NATIVE_RESEARCH_FRAMEWORK_TOOL_HASH, NATIVE_RESEARCH_EMPTY_ROSTER,
  nativeResearchSystem, type NativeResearchBinding, type NativeResearchModelSelector,
} from './native-research-contract.ts';
import { canonicalJson, requireCondition, sha256 } from './contracts.ts';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
const DATE_LABEL_PATTERN = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([1-9][0-9]?), ([0-9]{4})$/;

// Date.UTC reads years 0-99 as 1900-1999; setUTCFullYear keeps the year as
// written, matching the date_label check in research-contracts.ts.
function utcDateFor(year: number, monthIndex: number, day: number): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, monthIndex, day);
  return date;
}

function isValidCalendarDateLabel(value: string): boolean {
  const match = DATE_LABEL_PATTERN.exec(value);
  if (!match) return false;
  const [, weekday, month, dayText, yearText] = match;
  const monthIndex = MONTHS.indexOf(month as typeof MONTHS[number]);
  const day = Number(dayText);
  const year = Number(yearText);
  const date = utcDateFor(year, monthIndex, day);
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === monthIndex &&
    date.getUTCDate() === day &&
    WEEKDAYS[date.getUTCDay()] === weekday;
}

function readOwnData(obj: object, key: string, code: string): unknown {
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(obj, key);
  } catch {
    throw new Error(code);
  }
  requireCondition(desc !== undefined && 'value' in desc && desc.enumerable, code);
  return desc.value;
}

// The only accepted system prompt is the exact prefix plus a date label
// (at most 17 characters), so retained system text can be charged against
// that bound as it is read. Repeated references to one long string would
// otherwise expand far beyond the in-memory graph when the parts/sections
// are joined, before the exact prefix check below could refuse them.
// Charges stay at or below each piece's contribution to the rendered
// prompt, so no prompt the prefix check would accept is refused.
class SystemBudget {
  used = 0;
  limit: number;
  constructor(limit: number) { this.limit = limit; }
  charge(length: number): void {
    this.used += length;
    requireCondition(this.used <= this.limit, 'NATIVE_RESEARCH_SYSTEM_CHANGED');
  }
}

function readResearchSystemContent(content: unknown, budget: SystemBudget): string {
  if (typeof content === 'string') {
    budget.charge(content.length);
    return content;
  }
  requireCondition(Array.isArray(content), 'NATIVE_RESEARCH_SYSTEM_CHANGED');
  const texts: string[] = [];
  for (let i = 0; i < content.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(content, String(i));
    requireCondition(desc !== undefined && 'value' in desc && desc.enumerable, 'NATIVE_RESEARCH_SYSTEM_CHANGED');
    const part = desc.value;
    requireCondition(
      part !== null && typeof part === 'object' && !Array.isArray(part) &&
      Object.keys(part).sort().join(',') === 'text,type',
      'NATIVE_RESEARCH_SYSTEM_CHANGED',
    );
    const typeDesc = Object.getOwnPropertyDescriptor(part, 'type');
    const textDesc = Object.getOwnPropertyDescriptor(part, 'text');
    requireCondition(
      typeDesc !== undefined && 'value' in typeDesc && typeDesc.value === 'text' &&
      textDesc !== undefined && 'value' in textDesc && typeof textDesc.value === 'string',
      'NATIVE_RESEARCH_SYSTEM_CHANGED',
    );
    budget.charge(textDesc.value.length + (texts.length > 0 ? 1 : 0));
    texts.push(textDesc.value);
  }
  return texts.join('\n');
}

function readResearchSystemSections(rawSections: unknown, budget: SystemBudget): Record<string, string | null> | undefined {
  if (rawSections === undefined) return undefined;
  requireCondition(rawSections !== null && typeof rawSections === 'object' && !Array.isArray(rawSections),
    'NATIVE_RESEARCH_SYSTEM_CHANGED');
  const sections: Record<string, string | null> = Object.create(null);
  // Reflect.ownKeys, not Object.keys: the latter reads every descriptor up
  // front, before any section can be charged against the budget.
  for (const key of Reflect.ownKeys(rawSections)) {
    if (typeof key !== 'string') continue;
    const desc = Object.getOwnPropertyDescriptor(rawSections, key);
    if (desc !== undefined && !desc.enumerable) continue;
    requireCondition(
      desc !== undefined && 'value' in desc && (desc.value === null || typeof desc.value === 'string'),
      'NATIVE_RESEARCH_SYSTEM_CHANGED',
    );
    if (desc.value !== null) budget.charge(desc.value.length);
    sections[key] = desc.value;
  }
  return sections;
}

function qualifyResearchOptions(binding: NativeResearchBinding, options: SimpleStreamOptions | undefined): void {
  requireCondition(options === undefined || (options !== null && typeof options === 'object' && !Array.isArray(options)),
    'NATIVE_RESEARCH_OVERRIDE_NOT_QUALIFIED');
  const opts = options as (SimpleStreamOptions & {
    onProviderStreamEvent?: unknown;
    metadata?: unknown;
    thinkingBudgets?: unknown;
    transport?: unknown;
    cacheRetention?: unknown;
    websocketConnectTimeoutMs?: unknown;
    timeoutMs?: unknown;
    maxRetryDelayMs?: unknown;
  }) | undefined;
  requireCondition(opts?.apiKey === undefined && opts?.fetch === undefined && opts?.env === undefined &&
    opts?.headers === undefined && opts?.onPayload === undefined && opts?.onResponse === undefined &&
    opts?.onProviderStreamEvent === undefined && opts?.samplingParams === undefined &&
    opts?.reasoning === undefined && opts?.deferred === undefined && opts?.temperature === undefined &&
    opts?.toolChoice === undefined && opts?.metadata === undefined && opts?.thinkingBudgets === undefined &&
    (opts?.transport === undefined || opts.transport === 'auto') && opts?.cacheRetention === undefined &&
    opts?.websocketConnectTimeoutMs === undefined && opts?.timeoutMs === undefined &&
    opts?.maxRetryDelayMs === undefined &&
    (opts?.maxTokens === undefined || opts.maxTokens === binding.max_output_tokens),
    'NATIVE_RESEARCH_OVERRIDE_NOT_QUALIFIED');
}

/** Closed Flue 2.3.0 normalization. The native side already retains the entire
 * route-specific wire; this only verifies that Flue asked for that exact input. */
export async function selectResearchOriginal(binding: NativeResearchBinding, callSite: string,
  model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions): Promise<NativeResearchModelSelector> {
  // The model and options are caller-supplied, as in prepareModelRequest: a
  // revoked Proxy or a throwing getter must fail the gate with its own code,
  // not surface a raw TypeError that the provider reports as
  // NATIVE_RESEARCH_PROVIDER_FAILED.
  let modelQualified = false;
  try {
    modelQualified = model !== null && typeof model === 'object' && !Array.isArray(model) &&
      model.provider === NATIVE_RESEARCH_PROVIDER &&
      model.id === NATIVE_RESEARCH_MODEL && model.api === NATIVE_RESEARCH_PROTOCOL;
  } catch {
    modelQualified = false;
  }
  requireCondition(callSite === 'root' && modelQualified, 'NATIVE_RESEARCH_MODEL_NOT_QUALIFIED');
  try {
    qualifyResearchOptions(binding, options);
  } catch {
    throw new Error('NATIVE_RESEARCH_OVERRIDE_NOT_QUALIFIED');
  }
  let rawMessages: unknown;
  try {
    requireCondition(context !== null && typeof context === 'object' && !Array.isArray(context),
      'NATIVE_RESEARCH_SINGLE_CALL_REQUIRED');
    rawMessages = context.messages;
  } catch {
    throw new Error('NATIVE_RESEARCH_SINGLE_CALL_REQUIRED');
  }
  const snapshotMessages: TranscriptContext['messages'] = [];
  const roles: unknown[] = [];
  try {
    requireCondition(Array.isArray(rawMessages), 'NATIVE_RESEARCH_SINGLE_CALL_REQUIRED');
    for (let i = 0; i < rawMessages.length; i++) {
      const desc = Object.getOwnPropertyDescriptor(rawMessages, String(i));
      requireCondition(
        desc !== undefined && 'value' in desc && desc.enumerable &&
        desc.value !== null && typeof desc.value === 'object' && !Array.isArray(desc.value),
        'NATIVE_RESEARCH_SINGLE_CALL_REQUIRED',
      );
      const entry = desc.value as object;
      roles.push(readOwnData(entry, 'role', 'NATIVE_RESEARCH_SINGLE_CALL_REQUIRED'));
      snapshotMessages.push(entry as TranscriptContext['messages'][number]);
    }
  } catch (error) {
    if (error instanceof Error && /^NATIVE_[A-Z_]+$/.test(error.message)) throw error;
    throw new Error('NATIVE_RESEARCH_SINGLE_CALL_REQUIRED');
  }
  let tools: ReturnType<typeof getCurrentTools>;
  try {
    tools = getCurrentTools(snapshotMessages);
  } catch {
    throw new Error('NATIVE_RESEARCH_TOOL_NOT_QUALIFIED');
  }
  requireCondition(tools.length === 1 && Object.hasOwn(tools, 0) &&
    tools[0] !== null && typeof tools[0] === 'object' && !Array.isArray(tools[0]) &&
    Object.keys(tools[0]).sort().join(',') === 'description,name,parameters',
    'NATIVE_RESEARCH_TOOL_NOT_QUALIFIED');
  let canonicalTool: string;
  try {
    canonicalTool = canonicalJson(tools[0]);
  } catch {
    throw new Error('NATIVE_RESEARCH_TOOL_NOT_QUALIFIED');
  }
  requireCondition(await sha256(canonicalTool) === NATIVE_RESEARCH_FRAMEWORK_TOOL_HASH,
    'NATIVE_RESEARCH_TOOL_NOT_QUALIFIED');
  // Only this recognized framework suffix may change its date. User text and
  // system instructions, including any dates inside them, stay byte-exact.
  const systemIndices: number[] = [];
  const nonSystemIndices: number[] = [];
  for (let i = 0; i < roles.length; i++) {
    if (roles[i] === 'system') systemIndices.push(i);
    else nonSystemIndices.push(i);
  }
  requireCondition(systemIndices.length === 1 && roles[0] === 'system',
    'NATIVE_RESEARCH_SYSTEM_CHANGED');
  const sysMsg = snapshotMessages[systemIndices[0]] as { content?: unknown; sections?: unknown; timestamp?: unknown };
  const prefix = binding.system_instructions + '\n\n' + NATIVE_RESEARCH_EMPTY_ROSTER + '\n\nDate: ';
  const budget = new SystemBudget(prefix.length + 17);
  let sysText: string;
  let sysSections: Record<string, string | null> | undefined;
  let sysTimestamp: unknown;
  try {
    sysText = readResearchSystemContent(sysMsg.content, budget);
    sysSections = readResearchSystemSections(sysMsg.sections, budget);
    sysTimestamp = sysMsg.timestamp;
  } catch (error) {
    if (error instanceof Error && /^NATIVE_[A-Z_]+$/.test(error.message)) throw error;
    throw new Error('NATIVE_RESEARCH_SYSTEM_CHANGED');
  }
  const researchSystemMessages: TranscriptContext['messages'] = [{
    role: 'system',
    content: sysText,
    ...(sysSections !== undefined ? { sections: sysSections } : {}),
    timestamp: typeof sysTimestamp === 'number' ? sysTimestamp : 0,
  }];
  let system: string;
  try {
    system = getCurrentSystemPrompt(researchSystemMessages);
  } catch {
    throw new Error('NATIVE_RESEARCH_SYSTEM_CHANGED');
  }
  requireCondition(typeof system === 'string' && system.startsWith(prefix) &&
    isValidCalendarDateLabel(system.slice(prefix.length)),
    'NATIVE_RESEARCH_SYSTEM_CHANGED');
  requireCondition(nonSystemIndices.length === 1 && roles[nonSystemIndices[0]] === 'user',
    'NATIVE_RESEARCH_SINGLE_CALL_REQUIRED');
  const userMsg = snapshotMessages[nonSystemIndices[0]] as object;
  let text: unknown;
  try {
    const content = readOwnData(userMsg, 'content', 'NATIVE_RESEARCH_INPUT_CHANGED');
    if (typeof content === 'string') {
      text = content;
    } else if (Array.isArray(content) && content.length === 1) {
      const partDesc = Object.getOwnPropertyDescriptor(content, '0');
      if (partDesc !== undefined && 'value' in partDesc && partDesc.enumerable) {
        const part = partDesc.value as unknown;
        if (part !== null && typeof part === 'object' && !Array.isArray(part) &&
          Object.keys(part).sort().join(',') === 'text,type' &&
          readOwnData(part, 'type', 'NATIVE_RESEARCH_INPUT_CHANGED') === 'text') {
          text = readOwnData(part, 'text', 'NATIVE_RESEARCH_INPUT_CHANGED');
        }
      }
    }
  } catch (error) {
    if (error instanceof Error && /^NATIVE_[A-Z_]+$/.test(error.message)) throw error;
    throw new Error('NATIVE_RESEARCH_INPUT_CHANGED');
  }
  requireCondition(text === binding.message, 'NATIVE_RESEARCH_INPUT_CHANGED');
  requireCondition(nativeResearchSystem(binding.system_instructions, binding.date_label) ===
    prefix + binding.date_label, 'NATIVE_RESEARCH_SYSTEM_CHANGED');
  // The exact built-in task declaration is deliberately omitted from the wire:
  // this owner has no tool or subagent grant and never accepts tool-call output.
  return { selector: binding.selector, binding_ref: binding.binding_ref,
    binding_hash: binding.binding_hash, wire_sha256: binding.wire_sha256 };
}
