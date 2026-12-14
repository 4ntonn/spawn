import { readFileSync } from 'node:fs';
import { SqliteWorkbenchStore } from '../spawn-backend/src/core/offline-workbench.mjs';
import { ConversationNegotiation, principalKey } from '../spawn-backend/src/core/conversation-negotiation.mjs';
import { ConversationTools } from '../spawn-backend/src/core/conversation-tools.mjs';

// Local fixture host for ordinary conversations between two projects. It
// implements the two ports the conversation modules take: SQLite storage and
// a synchronous access port. Every identity is synthetic. No credential,
// network authority, model or funded work is involved, and nothing here shows
// that a deployed host serves these tools.
const READ = 'conversations:read', WRITE = 'conversations:write';
export const CONVERSATION_SCOPES = Object.freeze([READ, WRITE]);
/** Synthetic participants. `lookalike` reuses A's installation id under
 * another project; `outsider` is enrolled but takes part in nothing. */
export const PARTICIPANTS = Object.freeze({
  a: Object.freeze({project_ref: 'project-a', installation_ref: 'inst-a'}),
  b: Object.freeze({project_ref: 'project-b', installation_ref: 'inst-b'}),
  b_private: Object.freeze({project_ref: 'project-b', installation_ref: 'inst-b-private'}),
  outsider: Object.freeze({project_ref: 'project-c', installation_ref: 'inst-c'}),
  lookalike: Object.freeze({project_ref: 'project-c', installation_ref: 'inst-a'}),
  backroom: Object.freeze({project_ref: 'spawn-backrooms', installation_ref: 'al1c3'}),
});
const installation = installation_id => Object.freeze({kind: 'installation', installation_id});
/** How `spawn_open_conversation` addresses each registered target. */
export const TARGETS = Object.freeze({
  a: installation('inst-a'), b: installation('inst-b'), b_private: installation('inst-b-private'),
  backroom: Object.freeze({kind: 'backroom', alias: 'al1c3'}), missing: installation('inst-missing'),
});
const REGISTERED = [
  ['a', {target_ref: 'inst-a', visibility: 'public', label: 'Project A'}],
  ['b', {target_ref: 'inst-b', visibility: 'public', label: 'Project B'}],
  ['b_private', {target_ref: 'inst-b-private', visibility: 'private', label: 'Project B, private'}],
  ['backroom', {target_ref: 'backroom-al1c3', visibility: 'public', label: 'AL1C3'}],
];
const HOST_SCOPE = {project_ref: 'conversation-host', room_ref: 'host'};
const FIXTURE_TIME = 1_800_000_000_000;
const CATALOG = new URL('../../agents/mcp-contract/reference-conversation-tools.v1.json', import.meta.url);
const GRANTS = 'fixture-conversation-grants';
const fail = code => { throw Error(code); };

/**
 * Open (or reopen) the fixture host on one SQLite file.
 *
 * Grants are stored in that file, so a restart reissues the opaque subjects
 * without renewing a revoked grant. A store that holds conversation rows but
 * no grant record is refused, never treated as new authority.
 */
export function openConversationHost(path, options = {}) {
  if (typeof path !== 'string' || path.length === 0) fail('FIXTURE_OPTIONS');
  // Snapshot the one option exactly once, normalizing hostile options
  // (revoked Proxy, throwing getters) to FIXTURE_OPTIONS like the fixture
  // workbench host does. Reading pageSize twice let a mutable getter hand
  // the negotiation a different limit than the one that was checked.
  let pageSize;
  try {
    if (options === null || typeof options !== 'object' || Array.isArray(options)) fail('FIXTURE_OPTIONS');
    if (Object.keys(options).some(k => k !== 'pageSize')) fail('FIXTURE_OPTIONS');
    pageSize = options.pageSize;
  } catch {
    // Never inspect the thrown value: its accessors may themselves throw,
    // and rethrowing it would make the public error type caller-controlled.
    fail('FIXTURE_OPTIONS');
  }
  // The negotiation owns the page-size range and its CONVERSATION_INVALID code.
  const limits = pageSize === undefined ? {} : {pageSize};
  const catalog = JSON.parse(readFileSync(CATALOG, 'utf8'));
  let store, negotiation, tools, subjects, identities, armed, observed;

  const principal = who => Object.hasOwn(PARTICIPANTS, who) ? PARTICIPANTS[who] : fail('FIXTURE_PARTICIPANT');
  const scope = s => CONVERSATION_SCOPES.includes(s) ? s : fail('FIXTURE_SCOPE');
  function grants() {
    const raw = store.getMeta(GRANTS);
    if (raw === null) fail('FIXTURE_AUTHORITY_STATE_UNAVAILABLE');
    let parsed;
    try { parsed = JSON.parse(raw); } catch { fail('FIXTURE_AUTHORITY_STATE_UNAVAILABLE'); }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) fail('FIXTURE_AUTHORITY_STATE_UNAVAILABLE');
    return parsed;
  }
  const granted = (p, s) => { const held = grants()[principalKey(p)]; return Array.isArray(held) && held.includes(s) && !observed.has(principalKey(p) + ' ' + s); };
  function setGrant(who, s, on) {
    const key = principalKey(principal(who)); scope(s);
    store.atomic(() => {
      const all = grants(), held = new Set(Array.isArray(all[key]) ? all[key] : []);
      if (on) held.add(s); else held.delete(s);
      all[key] = [...held].sort();
      store.setMeta(GRANTS, JSON.stringify(all));
    });
  }
  // The access port. `identify` knows only subjects this process issued.
  // `authorize` reads the stored grant on every call, including the recheck
  // the state machine makes after each write.
  const access = {
    identify: subject => identities.get(subject) ?? null,
    authorize(capability, _action, p) {
      if (!CONVERSATION_SCOPES.includes(capability) || !granted(p, capability)) return false;
      // A revocation that lands during a call is observed at once and stored
      // after the call, outside the transaction it interrupted. A pending
      // revocation is keyed by (principal, scope): a read-only call answers
      // yes for READ, not for the armed scope, so it must not consume it.
      const key = principalKey(p) + ' ' + capability, pending = armed.get(key);
      if (pending) { armed.delete(key); observed.set(key, pending); }
      return true;
    },
  };
  function settle() { for (const [k, {who, scope: s}] of observed) { observed.delete(k); setGrant(who, s, false); } }
  function run(fn) { try { return fn(); } finally { settle(); } }
  function open() {
    store = new SqliteWorkbenchStore(path, HOST_SCOPE, () => FIXTURE_TIME);
    try {
      subjects = new Map(); identities = new Map(); armed = new Map(); observed = new Map();
      for (const [who, p] of Object.entries(PARTICIPANTS)) { const s = Object.freeze({}); subjects.set(who, s); identities.set(s, p); }
      // A first open commits its grants and targets together, so a refused
      // first open leaves no grant record that would hide the missing targets.
      store.atomic(() => {
        const fresh = store.getMeta(GRANTS) === null;
        if (fresh) {
          const retained = Array.from(store.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'conversation_%'")).length > 0;
          if (retained) fail('FIXTURE_AUTHORITY_STATE_UNAVAILABLE');
          store.setMeta(GRANTS, JSON.stringify(Object.fromEntries(Object.values(PARTICIPANTS).map(p => [principalKey(p), [...CONVERSATION_SCOPES]]))));
        } else {
          // A store left by an earlier interrupted first open holds grants but
          // misses some or all targets. It is refused, not repaired: open a
          // new database path.
          const table = Array.from(store.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='conversation_targets_v1'")).length > 0;
          if (!table || REGISTERED.some(([, t]) => Array.from(store.sql.exec('SELECT 1 FROM conversation_targets_v1 WHERE target_ref=?', t.target_ref)).length === 0)) fail('FIXTURE_INCOMPLETE_STORE_NEW_PATH_REQUIRED');
        }
        negotiation = new ConversationNegotiation(store, access, limits);
        tools = new ConversationTools(negotiation, catalog, {backrooms: {al1c3: 'backroom-al1c3'}});
        if (fresh) for (const [who, target] of REGISTERED) negotiation.registerTarget(target, subjects.get(who));
      });
    } catch (error) { store.close(); store = undefined; throw error; }
  }
  const close = () => { if (store) { store.close(); store = undefined; } };
  open();
  return {
    get store() { return store; },
    get negotiation() { return negotiation; },
    get tools() { return tools; },
    get pageSize() { return negotiation.limits.pageSize; },
    targets: TARGETS,
    /** The opaque subject this process issued for a participant. */
    subject: who => { principal(who); return subjects.get(who); },
    /** Call a generated conversation tool as a participant. `stranger` is a
     * subject this host never issued. */
    call: (who, name, args) => run(() => tools.call(name, args, who === 'stranger' ? Object.freeze({}) : (principal(who), subjects.get(who)))),
    revoke: (who, s) => setGrant(who, s, false),
    grant: (who, s) => setGrant(who, s, true),
    /** Revoke a scope right after the host next answers yes for that
     * participant: between the entry check and the recheck after the write. */
    revokeAfterNextCheck(who, s) { armed.set(principalKey(principal(who)) + ' ' + scope(s), {who, scope: scope(s)}); },
    /** Host-side membership revocation: the participant leaves the conversation. */
    leave: (who, conversationId) => run(() => negotiation.leave(conversationId, (principal(who), subjects.get(who)))),
    /** Close every handle and open the same file again, as after a restart. */
    restart() { close(); open(); },
    close,
  };
}
