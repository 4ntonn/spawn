/** Native-only transition helper. The port must authenticate facts, not accept client assertions. */
export type RecipientScope = Readonly<{ ownerId: string; projectId: string; childId: string }>;
export type SourcePin = Readonly<{ releaseDigest: string; revisionDigest: string }>;
type Review = Readonly<{
  candidate: string;
  predecessor: string | null;
  epoch: number;
  sources: readonly SourcePin[];
  reviewReceipt: string;
  verdict: "supports" | "opposes" | "uncertain";
}>;
type Accepted = Readonly<Review & { revision: string; acceptanceReceipt: string; authorityReceipt: string }>;
export type RecipientState = Readonly<{
  initialCandidate: string;
  initialSources: readonly SourcePin[];
  epoch: number;
  known: readonly SourcePin[];
  blocked: readonly SourcePin[];
  pending: Review | null;
  accepted: Accepted | null;
  /** Candidates built from a genesis that a pre-acceptance correction amended. Absent until then. */
  retiredCandidates?: readonly string[];
}>;
export type RecipientCommand =
  | { kind: "review"; id: string; review: Review }
  | { kind: "accept"; id: string; candidate: string; predecessor: string | null; epoch: number; reviewReceipt: string; revision: string; acceptanceReceipt: string; authorityReceipt: string }
  | { kind: "correction"; id: string; target: SourcePin; noticeReceipt: string; authorityReceipt: string; correction: "retracted" | "superseded"; replacement: SourcePin | null };
export type RecipientReply =
  | { state: "reviewed"; candidate: string }
  | { state: "accepted"; revision: string }
  | { state: "correction_recorded"; quarantined: boolean }
  | { state: "refused"; reason: "invalid" | "stale" | "unrelated" | "quarantined" | "not_authorized" | "changed_request" };
export type RecipientTransition = { next: RecipientState; reply: RecipientReply };

/** Only an authenticated canonical host may implement this port. In one durable
 * transaction: check recipient scope and current authority, verify all command
 * facts (including local predecessor, review subject, separate acceptance and
 * correction signatures/lineage), replay an exact retained original or apply
 * transition and append immutable command/receipt. Never return a stored reply
 * to a revoked caller. Corrections and retrieval quarantine must be atomic.
 * The host maps donor notices to local pins without disclosing descendant IDs.
 * Verify new source pins and dependencies against actual current release rights;
 * replacement metadata is not a grant. No client-supplied trust assertions.
 */
export interface KnowledgeRecipientPort {
  transact(scope: RecipientScope, command: RecipientCommand, key: string, fingerprint: string,
    transition: (current: RecipientState) => RecipientTransition): Promise<RecipientReply>;
}
const hex = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
const opaque = (x: unknown): x is string => typeof x === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(x);
const pinKey = (x: SourcePin) => `${x.releaseDigest}:${x.revisionDigest}`;
const validPin = (x: SourcePin) => !!x && typeof x === "object" && !Array.isArray(x) && hex(x.releaseDigest) && hex(x.revisionDigest);
const intersects = (a: readonly SourcePin[], b: readonly SourcePin[]) => {
  const keys = new Set(b.map(pinKey));
  return a.some(pin => keys.has(pinKey(pin)));
};
function union(a: readonly SourcePin[], b: readonly SourcePin[]): SourcePin[] {
  return [...new Map([...a, ...b].map(pin => [pinKey(pin), pin])).values()].sort((x,y) => pinKey(x) < pinKey(y) ? -1 : pinKey(x) > pinKey(y) ? 1 : 0);
}
function validSources(pins: readonly SourcePin[]): boolean {
  if (!Array.isArray(pins) || pins.length > 128) return false;
  for (let i = 0; i < pins.length; i++) {
    if (!Object.hasOwn(pins, i)) return false;
    const pin = pins[i]!;
    if (!validPin(pin)) return false;
    if (i > 0 && !(pinKey(pins[i - 1]!) < pinKey(pin))) return false;
  }
  return true;
}
function samePins(a: readonly SourcePin[], b: readonly SourcePin[]): boolean {
  return a.length === b.length && a.every((pin, i) => pinKey(pin) === pinKey(b[i]!));
}
const validEpoch = (x: number) => Number.isSafeInteger(x) && x >= 0;
function safeClone<T>(value: T): { ok: true; value: T } | { ok: false } {
  try {
    return { ok: true, value: structuredClone(value) };
  } catch {
    return { ok: false };
  }
}
export function initialRecipientState(candidate: string, sources: readonly SourcePin[]): RecipientState {
  const clonedSources = safeClone(sources);
  if (!hex(candidate) || !clonedSources.ok || !validSources(clonedSources.value) || clonedSources.value.length === 0) throw Error("INVALID_RECIPIENT_GENESIS");
  const normalized = clonedSources.value.map(pin => ({ releaseDigest: pin.releaseDigest, revisionDigest: pin.revisionDigest }));
  return { initialCandidate: candidate, initialSources: normalized, epoch: 0, known: normalized.map(pin => ({ ...pin })), blocked: [], pending: null, accepted: null };
}
/** This is only the local correction gate. The canonical host must additionally
 * authorize each retrieval against current grants and rights in the same fence. */
export function recipientLocalReuse(state: RecipientState): string | null {
  if (!state || typeof state !== "object" || Array.isArray(state)) return null;
  const accepted = state.accepted;
  if (!accepted || typeof accepted !== "object" || Array.isArray(accepted)) return null;
  const verdict = accepted.verdict;
  const revision = accepted.revision;
  if (verdict !== "supports" || !hex(revision)) return null;
  const clonedSources = safeClone(accepted.sources);
  if (!clonedSources.ok || !validSources(clonedSources.value) || clonedSources.value.length === 0) return null;
  const clonedBlocked = safeClone(state.blocked);
  if (!clonedBlocked.ok || !Array.isArray(clonedBlocked.value)) return null;
  const blocked = clonedBlocked.value;
  for (let i = 0; i < blocked.length; i++) {
    if (!Object.hasOwn(blocked, i) || !validPin(blocked[i]!)) return null;
  }
  return !intersects(clonedSources.value, blocked) ? revision : null;
}
const retired = (state: RecipientState): readonly string[] =>
  Array.isArray(state.retiredCandidates) ? state.retiredCandidates : [];
function refusal(state: RecipientState, reason: Extract<RecipientReply,{state:"refused"}>["reason"]): RecipientTransition {
  return { next: state, reply: { state: "refused", reason } };
}
function reviewTuple(r: Review): unknown[] {
  return [r.candidate,r.predecessor,r.epoch,r.sources.map(pinKey),r.reviewReceipt,r.verdict];
}
function commandIdentity(command: RecipientCommand): [string,string] {
  if (command.kind === "review") return [`review:${command.id}`, JSON.stringify(reviewTuple(command.review))];
  if (command.kind === "accept") return [`accept:${command.id}`, JSON.stringify([command.candidate,command.predecessor,command.epoch,command.reviewReceipt,command.revision,command.acceptanceReceipt,command.authorityReceipt])];
  return [`correction:${command.id}`, JSON.stringify([pinKey(command.target),command.noticeReceipt,command.authorityReceipt,command.correction,command.replacement && pinKey(command.replacement)])];
}
function validCommand(c: RecipientCommand): boolean {
  if (!c || typeof c !== "object" || Array.isArray(c) || !opaque(c.id)) return false;
  if (c.kind === "review") {
    const r = c.review;
    return !!r && typeof r === "object" && !Array.isArray(r) && hex(r.candidate) && (r.predecessor === null || hex(r.predecessor)) && validEpoch(r.epoch) && validSources(r.sources) && r.sources.length > 0 && hex(r.reviewReceipt) && ["supports","opposes","uncertain"].includes(r.verdict);
  }
  if (c.kind === "accept") return hex(c.candidate) && (c.predecessor === null || hex(c.predecessor)) && validEpoch(c.epoch) && hex(c.reviewReceipt) && hex(c.revision) && hex(c.acceptanceReceipt) && hex(c.authorityReceipt) && c.reviewReceipt !== c.acceptanceReceipt && c.acceptanceReceipt !== c.authorityReceipt && c.reviewReceipt !== c.authorityReceipt;
  return c.kind === "correction" && validPin(c.target) && hex(c.noticeReceipt) && hex(c.authorityReceipt) && c.noticeReceipt !== c.authorityReceipt &&
    (c.correction === "retracted" ? c.replacement === null : c.correction === "superseded" && c.replacement !== null && validPin(c.replacement) && pinKey(c.target) !== pinKey(c.replacement));
}
function transition(state: RecipientState, c: RecipientCommand): RecipientTransition {
  const predecessor = state.accepted?.revision ?? null;
  if (c.kind === "review") {
    const r = c.review;
    if (r.predecessor !== predecessor || r.epoch !== state.epoch) return refusal(state,"stale");
    // The genesis check binds the first review to the recipient's genesis, as amended by
    // authorized corrections. The source pins stay bound until the first acceptance: a
    // correction bumps the epoch, so gating them on epoch === 0 let a correction retire
    // the guard and smuggle in any source pins. The candidate is bound only while the
    // genesis is unamended (epoch 0): a pre-acceptance correction changes the genesis
    // sources, so the candidate built from them (for example the exact bytes of a
    // superseded source) must be rebuilt, or a supersede bricks the recipient.
    // A candidate built from the genesis before such a correction (the original one, or
    // a reviewed one the correction fenced) is stale and stays refused.
    if (!state.accepted && ((state.epoch === 0 && r.candidate !== state.initialCandidate) ||
      retired(state).includes(r.candidate) || !samePins(r.sources,state.initialSources))) return refusal(state,"invalid");
    if (intersects(r.sources,state.blocked)) return refusal(state,"quarantined");
    return { next: { ...state, pending: r, known: union(state.known,r.sources) }, reply: { state: "reviewed", candidate: r.candidate } };
  }
  if (c.kind === "accept") {
    const r = state.pending;
    if (!r || c.predecessor !== predecessor || c.predecessor !== r.predecessor || c.epoch !== state.epoch || c.epoch !== r.epoch || c.candidate !== r.candidate || c.reviewReceipt !== r.reviewReceipt || c.revision === predecessor) return refusal(state,"stale");
    if (r.verdict !== "supports") return refusal(state,"invalid");
    if (intersects(r.sources,state.blocked)) return refusal(state,"quarantined");
    const accepted = { ...r, revision: c.revision, acceptanceReceipt: c.acceptanceReceipt, authorityReceipt: c.authorityReceipt };
    return { next: { ...state, accepted, pending: null }, reply: { state: "accepted", revision: c.revision } };
  }
  if (!intersects(state.known,[c.target])) return refusal(state,"unrelated");
  const blocked = union(state.blocked,[c.target]);
  const active = state.accepted?.sources ?? state.initialSources;
  const newlyAffected = !intersects(state.blocked,[c.target]) && (intersects(active,[c.target]) || !!state.pending && intersects(state.pending.sources,[c.target]));
  if (newlyAffected && state.epoch === Number.MAX_SAFE_INTEGER) throw Error("RECIPIENT_EPOCH_EXHAUSTED");
  // A pre-acceptance correction amends the genesis the guard above enforces: a superseded
  // genesis source is replaced by its authorized replacement, a retracted one is dropped.
  // Without this, the amended genesis could never be reviewed (the guard would demand the
  // original pins, one of which is now blocked), so a legitimate supersede would brick the
  // recipient. Post-acceptance the genesis guard is off and initialSources is never read
  // (active comes from the accepted sources), so no update is needed there.
  let initialSources = state.initialSources;
  let known = state.known;
  if (!state.accepted && intersects(state.initialSources,[c.target])) {
    if (c.correction === "superseded" && c.replacement) {
      initialSources = union(state.initialSources.filter((pin) => pinKey(pin) !== pinKey(c.target)), [c.replacement]);
      // The replacement is now part of the amended genesis, so it must also be
      // known: otherwise a later correction retracting it is refused as
      // unrelated, the pin is never blocked, and a review with it passes the
      // genesis guard and can be accepted with a retracted pin.
      known = union(state.known, [c.replacement]);
    } else {
      initialSources = state.initialSources.filter((pin) => pinKey(pin) !== pinKey(c.target));
    }
  }
  // Before acceptance, a correction that affects the genesis or the pending review makes
  // the candidates built from those sources stale: the rebuilt candidate must differ.
  const retiredCandidates = !state.accepted && newlyAffected
    ? [...new Set([...retired(state), state.initialCandidate, ...(state.pending ? [state.pending.candidate] : [])])].sort()
    : state.retiredCandidates;
  const next = { ...state, blocked, initialSources, known, epoch: state.epoch + (newlyAffected ? 1 : 0), pending: newlyAffected ? null : state.pending,
    ...(retiredCandidates ? { retiredCandidates } : {}) };
  return { next, reply: { state: "correction_recorded", quarantined: recipientLocalReuse(next) === null } };
}
/** The durable port owns the original, not this process. Lost acknowledgements
 * propagate; retry with the same scope and exact command. A historical accepted
 * reply does not establish current usability. */
export async function applyRecipientCommand(port: KnowledgeRecipientPort, scope: RecipientScope, input: RecipientCommand): Promise<RecipientReply> {
  const clonedScope = safeClone(scope), clonedInput = safeClone(input);
  if (!clonedScope.ok || !clonedInput.ok) return { state: "refused", reason: "invalid" };
  const s = clonedScope.value, c = clonedInput.value;
  if (!s || typeof s !== "object" || Array.isArray(s) || !opaque(s.ownerId) || !opaque(s.projectId) || !opaque(s.childId) || !validCommand(c)) return { state: "refused", reason: "invalid" };
  const [key,fingerprint] = commandIdentity(c);
  return port.transact(s,structuredClone(c),key,fingerprint,state => transition(state,structuredClone(c)));
}
