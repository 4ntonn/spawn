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
    objectSha256: view.objectSha256, source: { ...view.source }, recipient: { ...view.recipient }, childId: scope.childId,
    acceptedRevision: accepted.revision, reviewReceipt: accepted.reviewReceipt,
    acceptanceReceipt: accepted.acceptanceReceipt, authorityReceipt: accepted.authorityReceipt,
  };
}
