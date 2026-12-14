import { createHash } from 'node:crypto';
import { canonicalJson, requireCondition, type AcceptedWorkPreference } from './contracts.ts';

/** The preference is quoted data inside the ordinary user task. It supplies no system instructions or tools. */
// Blank-rendering means nothing remains once default-ignorable code points
// (zero-width/format/bidi controls, variation selectors, Hangul fillers),
// white space, C0/C1 controls, the braille blank U+2800, and the invisible
// format controls outside Default_Ignorable (interlinear annotation
// anchors U+FFF9-U+FFFB, Egyptian format controls U+13430-U+1343F) are
// removed -- the same set sibling #1507 guards. Mn/Me combining marks are
// stripped too: a lone mark has no base character to render on, so a value
// of only combining marks is blank even though they are not
// Default_Ignorable -- the same lone-mark rule the conversation-negotiation
// visible-text check applies. Visible text containing such characters (ZWJ
// emoji, newlines, marks on a base) still passes; only an all-invisible
// string is refused.
const visibleText = (value: string) =>
  value.replace(/[\p{Default_Ignorable_Code_Point}\p{White_Space}\p{Cc}\u2800\uFFF9-\uFFFB\u{13430}-\u{1343F}\p{Mn}\p{Me}]/gu, '').length > 0;

/** Validate the known task before any authority side-effect records intent. */
export function assertPreferenceTask(task: string): void {
  requireCondition(typeof task === 'string' && task.isWellFormed() && visibleText(task),
    'NATIVE_PREFERENCE_TASK_INVALID');
  requireCondition(task.length <= 32_768, 'NATIVE_PREFERENCE_TASK_TOO_LARGE');
  // One visible character is the smallest possible preference. Refuse an
  // impossible envelope before the authority pins intent or releases text.
  const smallest = canonicalJson({ task, work_preference: { kind: 'preference', authority: 'context_only', text: 'x' } });
  requireCondition(smallest.length <= 32_768, 'NATIVE_PREFERENCE_TASK_TOO_LARGE');
}

export function preferenceTaskMessage(task: string, text: string, pin: AcceptedWorkPreference): string {
  assertPreferenceTask(task);
  const pinDescriptor = pin !== null && typeof pin === 'object' && !Array.isArray(pin)
    ? Object.getOwnPropertyDescriptor(pin, 'objectSha256') : undefined;
  const expectedSha = pinDescriptor && pinDescriptor.enumerable && 'value' in pinDescriptor
    ? pinDescriptor.value : undefined;
  requireCondition(typeof expectedSha === 'string' && typeof text === 'string' && text.isWellFormed() &&
    visibleText(text) && text.length <= 32_768 &&
    createHash('sha256').update(text, 'utf8').digest('hex') === expectedSha, 'NATIVE_PREFERENCE_CONTENT_CHANGED');
  const message = canonicalJson({ task, work_preference: { kind: 'preference', authority: 'context_only', text } });
  requireCondition(message.length <= 32_768, 'NATIVE_PREFERENCE_TASK_TOO_LARGE');
  return message;
}
