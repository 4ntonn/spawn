import { createHash } from 'node:crypto';
import { recipientLocalReuse, type RecipientScope, type RecipientState } from './knowledge-recipient-lifecycle.ts';

/** Only the receiving host supplies this projection, from its current authenticated Rings readPreference operation. */
export interface RetrievedWorkPreference {
  selectionId: string;
  releaseId: string;
  operationId: string;
  manifestSha256: string;
  revisionBindingDigest: string;
  objectSha256: string;
  mediaType: 'text/plain';
  purpose: 'retrieve';
  text: string;
  source: { ownerId: string; projectId: string; roomId: string };
  recipient: { ownerId: string; projectId: string; audienceId: string };
}

/** Create the immutable pin before sealing the native work binding. This helper is for a directly accepted
 * preference (candidate = its exact UTF-8 bytes), rather than a procedure derived from several sources.
 * The caller reads state under the recipient's authorization for this child. A pin never grants retrieval. */
export function buildAcceptedPreferencePin(scope: RecipientScope, state: RecipientState, view: RetrievedWorkPreference) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope) ||
      !state || typeof state !== 'object' || Array.isArray(state) ||
      !state.accepted || typeof state.accepted !== 'object' || Array.isArray(state.accepted) ||
      !Array.isArray(state.accepted.sources) ||
      !view || typeof view !== 'object' || Array.isArray(view) ||
      !view.recipient || typeof view.recipient !== 'object' || Array.isArray(view.recipient) ||
      !view.source || typeof view.source !== 'object' || Array.isArray(view.source)) {
    throw Error('WORK_PREFERENCE_NOT_ACCEPTED');
  }
  const accepted = state.accepted;
  const source = accepted?.sources[0];
  // Identity fields are sealed into the immutable pin, so a blank,
  // blank-rendering (e.g. U+2800, Hangul fillers, zero-width chars, U+0085),
  // control-only (C0/C1), format-only (U+FFF9-U+FFFB, U+13430-U+1343F), or
  // non-string value must fail here rather than pinning an unnamed selection,
  // release, operation, source room, audience or child. A visible value that
  // still embeds a C0/C1 control, a bidi embedding/override/isolate, or a
  // line/paragraph separator is refused too: sealed verbatim, it would spoof
  // or split whatever listing the pin's identity is rendered into. A lone
  // surrogate is not a Unicode scalar value, so UTF-8 encoding would seal
  // U+FFFD in its place and distinct identities would collide.
  const named = (value: unknown): value is string =>
    typeof value === 'string' &&
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value) &&
    !/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(value) &&
    value
      .replace(/[\p{Default_Ignorable_Code_Point}\u2800\p{White_Space}\p{Cc}\p{Cf}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu, '')
      .trim().length > 0;
  // Scope and recipient owner/project are checked for non-blank values
  // before their equality test below: matching whitespace on both sides
  // must not satisfy it and seal a blank recipient into the pin.
  if (!named(scope.ownerId) || !named(scope.projectId) || !named(scope.childId) ||
      !named(view.selectionId) || !named(view.releaseId) ||
      !named(view.operationId) || !named(view.source.ownerId) || !named(view.source.projectId) ||
      !named(view.source.roomId) || !named(view.recipient.ownerId) ||
      !named(view.recipient.projectId) || !named(view.recipient.audienceId)) {
    throw Error('WORK_PREFERENCE_NOT_ACCEPTED');
  }
  if (!accepted || recipientLocalReuse(state) !== accepted.revision || view.purpose !== 'retrieve' ||
      view.mediaType !== 'text/plain' || view.recipient.ownerId !== scope.ownerId ||
      view.recipient.projectId !== scope.projectId || accepted.candidate !== view.objectSha256 ||
      typeof view.text !== 'string' ||
      createHash('sha256').update(view.text, 'utf8').digest('hex') !== view.objectSha256 ||
      accepted.sources.length !== 1 || !source || source.releaseDigest !== view.manifestSha256 ||
      source.revisionDigest !== view.revisionBindingDigest) {
    throw Error('WORK_PREFERENCE_NOT_ACCEPTED');
  }
  return {
    version: 'spawn.accepted-work-preference.v1' as const, selectionId: view.selectionId, releaseId: view.releaseId,
    operationId: view.operationId, manifestSha256: view.manifestSha256, revisionBindingDigest: view.revisionBindingDigest,
    objectSha256: view.objectSha256,
    // Project only the declared fields: undeclared properties on the
    // supplied view must not ride into the sealed pin.
    source: { ownerId: view.source.ownerId, projectId: view.source.projectId, roomId: view.source.roomId },
    recipient: { ownerId: view.recipient.ownerId, projectId: view.recipient.projectId, audienceId: view.recipient.audienceId },
    childId: scope.childId,
    acceptedRevision: accepted.revision, reviewReceipt: accepted.reviewReceipt,
    acceptanceReceipt: accepted.acceptanceReceipt, authorityReceipt: accepted.authorityReceipt,
  };
}
