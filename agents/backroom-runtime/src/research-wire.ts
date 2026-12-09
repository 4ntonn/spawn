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

function readResearchSystemContent(content: unknown): string {
  if (typeof content === 'string') return content;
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
    texts.push(textDesc.value);
  }
  return texts.join('\n');
}

function readResearchSystemSections(rawSections: unknown): Record<string, string | null> | undefined {
  if (rawSections === undefined) return undefined;
  requireCondition(rawSections !== null && typeof rawSections === 'object' && !Array.isArray(rawSections),
    'NATIVE_RESEARCH_SYSTEM_CHANGED');
  const sections: Record<string, string | null> = Object.create(null);
  for (const key of Object.keys(rawSections)) {
    const desc = Object.getOwnPropertyDescriptor(rawSections, key);
    requireCondition(
      desc !== undefined && 'value' in desc && desc.enumerable && (desc.value === null || typeof desc.value === 'string'),
      'NATIVE_RESEARCH_SYSTEM_CHANGED',
    );
    sections[key] = desc.value;
  }
  return sections;
}

/** Closed Flue 2.3.0 normalization. The native side already retains the entire
 * route-specific wire; this only verifies that Flue asked for that exact input. */
export async function selectResearchOriginal(binding: NativeResearchBinding, callSite: string,
  model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions): Promise<NativeResearchModelSelector> {
  requireCondition(callSite === 'root' &&
    model !== null && typeof model === 'object' && !Array.isArray(model) &&
    model.provider === NATIVE_RESEARCH_PROVIDER &&
    model.id === NATIVE_RESEARCH_MODEL && model.api === NATIVE_RESEARCH_PROTOCOL,
    'NATIVE_RESEARCH_MODEL_NOT_QUALIFIED');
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
  requireCondition(context !== null && typeof context === 'object' && !Array.isArray(context),
    'NATIVE_RESEARCH_SINGLE_CALL_REQUIRED');
  const rawMessages = context.messages;
  requireCondition(Array.isArray(rawMessages), 'NATIVE_RESEARCH_SINGLE_CALL_REQUIRED');
  const snapshotMessages: TranscriptContext['messages'] = [];
  for (let i = 0; i < rawMessages.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(rawMessages, String(i));
    requireCondition(
      desc !== undefined && 'value' in desc && desc.enumerable &&
      desc.value !== null && typeof desc.value === 'object' && !Array.isArray(desc.value),
      'NATIVE_RESEARCH_SINGLE_CALL_REQUIRED',
    );
    snapshotMessages.push(desc.value as TranscriptContext['messages'][number]);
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
  const systemMessages = snapshotMessages.filter(message => message.role === 'system');
  requireCondition(systemMessages.length === 1 && snapshotMessages[0]?.role === 'system',
    'NATIVE_RESEARCH_SYSTEM_CHANGED');
  const sysMsg = systemMessages[0] as { content?: unknown; sections?: unknown; timestamp?: unknown };
  let sysText: string;
  let sysSections: Record<string, string | null> | undefined;
  let sysTimestamp: unknown;
  try {
    sysText = readResearchSystemContent(sysMsg.content);
    sysSections = readResearchSystemSections(sysMsg.sections);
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
  const prefix = binding.system_instructions + '\n\n' + NATIVE_RESEARCH_EMPTY_ROSTER + '\n\nDate: ';
  requireCondition(typeof system === 'string' && system.startsWith(prefix) &&
    isValidCalendarDateLabel(system.slice(prefix.length)),
    'NATIVE_RESEARCH_SYSTEM_CHANGED');
  const user = snapshotMessages.filter(message => message.role !== 'system');
  requireCondition(user.length === 1 && user[0].role === 'user', 'NATIVE_RESEARCH_SINGLE_CALL_REQUIRED');
  const content = user[0].content;
  let text: unknown;
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content) && content.length === 1 && Object.hasOwn(content, 0)) {
    const part = content[0] as unknown;
    if (part !== null && typeof part === 'object' && !Array.isArray(part) &&
      Object.keys(part).sort().join(',') === 'text,type' &&
      (part as { type?: unknown }).type === 'text') {
      text = (part as { text?: unknown }).text;
    }
  }
  requireCondition(text === binding.message, 'NATIVE_RESEARCH_INPUT_CHANGED');
  requireCondition(nativeResearchSystem(binding.system_instructions, binding.date_label) ===
    prefix + binding.date_label, 'NATIVE_RESEARCH_SYSTEM_CHANGED');
  // The exact built-in task declaration is deliberately omitted from the wire:
  // this owner has no tool or subagent grant and never accepts tool-call output.
  return { selector: binding.selector, binding_ref: binding.binding_ref,
    binding_hash: binding.binding_hash, wire_sha256: binding.wire_sha256 };
}
