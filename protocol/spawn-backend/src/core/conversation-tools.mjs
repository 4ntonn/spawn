import { hash } from './offline-conversation.mjs';
import { ConversationNegotiation, NEGOTIATION_VERSION, termsDigest } from './conversation-negotiation.mjs';

// Serves the seven generated `spawn_*` conversation descriptors from
// `agents/mcp-contract/reference-conversation-tools.v1.json` over one ConversationNegotiation.
// The host injects the parsed catalog; arguments are checked against each
// descriptor's own `inputSchema` before the state machine sees them. A local
// match is reference evidence only: it does not enable these tools on a host.
export const CONVERSATION_TOOLS_VERSION = 'spawn.conversation-tools.v1';
/** Digest of the seven conversation descriptors this implementation serves:
 * name, description, required_scopes, annotations and inputSchema, in sorted
 * canonical JSON. A regenerated catalog that changes any of them is refused
 * until this implementation is checked against it and the digest updated. */
export const CONVERSATION_CONTRACT_SHA256 = 'sha256:f1e2105c76cd4aa15311f2dd4f8f702dd6ee92ee1e4543d69f04e1debeff47ff';

const READ = 'conversations:read', WRITE = 'conversations:write';
/** Tool -> the single scope its generated descriptor requires. */
export const CONVERSATION_TOOL_SCOPES = Object.freeze({
  spawn_agree_conversation: WRITE,
  spawn_draft_conversation_proposal: WRITE,
  spawn_list_conversation_targets: READ,
  spawn_list_conversations: READ,
  spawn_open_conversation: WRITE,
  spawn_read_conversation: READ,
  spawn_send_message: WRITE,
});
const NAMES = Object.keys(CONVERSATION_TOOL_SCOPES).sort();

const fail = code => { throw Error(code); };
const check = (ok, code = 'CONVERSATION_INVALID') => { if (!ok) fail(code); };
const plain = x => x !== null && typeof x === 'object' && !Array.isArray(x) && [Object.prototype, null].includes(Object.getPrototypeOf(x));
const REF = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_DEPTH = 16;
const MAX_NODES = 10_000;

/** Fresh plain-JSON copy of own data only: no accessors, inherited fields,
 * holes, cycles, non-finite numbers or lone surrogates. */
function jsonCopy(v, code, depth = 0, budget = { nodes: 0 }) {
  // Depth alone does not bound the copy: a shared-object DAG within the
  // depth limit expands exponentially (13 objects at fan-out 3 already copy
  // to megabytes), so count every copied node against one budget. Real
  // descriptors, options and schema-valid arguments are far below it.
  check(depth <= MAX_DEPTH && ++budget.nodes <= MAX_NODES, code);
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'string') { check(v.isWellFormed(), code); return v; }
  if (typeof v === 'number') { check(Number.isFinite(v), code); return v; }
  check(typeof v === 'object', code);
  const own = k => { const d = Object.getOwnPropertyDescriptor(v, k); check(d && 'value' in d && d.enumerable, code); return d.value; };
  if (Array.isArray(v)) {
    check(Object.getPrototypeOf(v) === Array.prototype && Reflect.ownKeys(v).length === v.length + 1 && v.length <= MAX_NODES - budget.nodes, code);
    return Array.from({length: v.length}, (_, i) => jsonCopy(own(String(i)), code, depth + 1, budget));
  }
  check(plain(v) && Reflect.ownKeys(v).every(k => typeof k === 'string'), code);
  const keys = Object.keys(v);
  check(keys.length <= MAX_NODES - budget.nodes, code);
  const out = {};
  for (const k of keys.sort()) Object.defineProperty(out, k, {value: jsonCopy(own(k), code, depth + 1, budget), enumerable: true, writable: true, configurable: true});
  return out;
}

// ---- the JSON Schema subset the conversation descriptors use ---------------
// Any other keyword fails closed at construction, so a generated schema can
// never carry a constraint this validator silently ignores.
const KEYWORDS = new Set(['$schema', 'type', 'properties', 'required', 'additionalProperties', 'pattern', 'minLength', 'maxLength', 'minItems', 'maxItems', 'items', 'const', 'enum', 'oneOf', 'anyOf']);
const TYPES = new Set(['object', 'string', 'array', 'boolean', 'null']);
const count = x => Number.isSafeInteger(x) && x >= 0;
function compile(s, depth = 0) {
  const bad = 'CONVERSATION_CONTRACT_UNSUPPORTED';
  check(plain(s) && depth <= MAX_DEPTH, bad);
  for (const k of Object.keys(s)) check(KEYWORDS.has(k) && (k !== '$schema' || depth === 0), bad);
  if ('type' in s) check(TYPES.has(s.type), bad);
  if ('additionalProperties' in s) check(s.additionalProperties === false, bad);
  if ('required' in s) check(Array.isArray(s.required) && s.required.every(k => typeof k === 'string' && Object.hasOwn(s.properties ?? {}, k)), bad);
  for (const k of ['minLength', 'maxLength', 'minItems', 'maxItems']) if (k in s) check(count(s[k]), bad);
  if ('enum' in s) check(Array.isArray(s.enum) && s.enum.length > 0 && s.enum.every(e => typeof e === 'string'), bad);
  if ('const' in s) check(typeof s.const === 'string', bad);
  const out = {...s};
  if ('pattern' in s) { check(typeof s.pattern === 'string', bad); try { out.pattern = new RegExp(s.pattern, 'u'); } catch { fail(bad); } }
  if ('properties' in s) { check(plain(s.properties), bad); out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, compile(v, depth + 1)])); }
  if ('items' in s) out.items = compile(s.items, depth + 1);
  for (const k of ['oneOf', 'anyOf']) if (k in s) { check(Array.isArray(s[k]) && s[k].length > 0, bad); out[k] = s[k].map(x => compile(x, depth + 1)); }
  return out;
}
const codePoints = x => { let n = 0; for (const _ of x) n++; return n; };
function valid(s, v) {
  switch (s.type) {
    case undefined: break;
    case 'object': if (!plain(v)) return false; break;
    case 'array': if (!Array.isArray(v)) return false; break;
    case 'null': if (v !== null) return false; break;
    default: if (typeof v !== s.type) return false;
  }
  if ('const' in s && v !== s.const) return false;
  if ('enum' in s && !s.enum.includes(v)) return false;
  if (typeof v === 'string') {
    if (('minLength' in s || 'maxLength' in s) && (codePoints(v) < (s.minLength ?? 0) || codePoints(v) > (s.maxLength ?? Infinity))) return false;
    if (s.pattern && !s.pattern.test(v)) return false;
  }
  if (Array.isArray(v)) {
    if (v.length < (s.minItems ?? 0) || v.length > (s.maxItems ?? Infinity)) return false;
    if (s.items && !v.every(x => valid(s.items, x))) return false;
  }
  if (plain(v)) {
    if (s.required && !s.required.every(k => Object.hasOwn(v, k))) return false;
    if (s.additionalProperties === false && !Object.keys(v).every(k => Object.hasOwn(s.properties ?? {}, k))) return false;
    if (s.properties && !Object.entries(s.properties).every(([k, sub]) => !Object.hasOwn(v, k) || valid(sub, v[k]))) return false;
  }
  if (s.oneOf && s.oneOf.filter(x => valid(x, v)).length !== 1) return false;
  if (s.anyOf && !s.anyOf.some(x => valid(x, v))) return false;
  return true;
}

/** The conversation slice of a generated catalog and its digest. */
export function conversationContract(catalog) {
  const bad = 'CONVERSATION_CONTRACT_CHANGED';
  const own = (x, k) => { check(plain(x), bad); const d = Object.getOwnPropertyDescriptor(x, k); check(d && 'value' in d, bad); return d.value; };
  const version = own(catalog, 'schema_version');
  if (version === 'spawn.mcp-reference-profile.v1') {
    check(own(catalog, 'profile_id') === 'public-conversation.v1' && own(catalog, 'component') === 'registerConversationTools', bad);
  } else {
    // Older complete catalogues remain compatible only when the exact seven
    // descriptors still match this implementation's recorded digest.
    check(version === 'spawn.mcp-contract.v1', bad);
  }
  const all = own(catalog, 'tools');
  check(Array.isArray(all) && Object.getPrototypeOf(all) === Array.prototype, bad);
  const tools = NAMES.map(name => {
    const found = Array.from(all).filter(t => plain(t) && Object.hasOwn(t, 'name') && t.name === name);
    check(found.length === 1, bad);
    const t = found[0];
    // jsonCopy sorts keys, so the digest is over sorted-key JSON. Unlike the
    // wire canonicalJson, it accepts schema keys such as `$schema`.
    return jsonCopy({name, description: own(t, 'description'), required_scopes: own(t, 'required_scopes'), annotations: own(t, 'annotations'), inputSchema: own(t, 'inputSchema')}, bad);
  });
  return {tools, sha256: hash(JSON.stringify(tools))};
}

export class ConversationTools {
  /**
   * @param negotiation the ConversationNegotiation that holds every state change.
   * @param catalog     the parsed generated catalog (`reference-conversation-tools.v1.json`).
   * @param options     `terms`: the participation terms this host offers on
   *                    `spawn_open_conversation`; `backrooms`: public Backroom
   *                    alias -> registered target ref on this host.
   */
  constructor(negotiation, catalog, options = {}) {
    check(negotiation instanceof ConversationNegotiation, 'CONVERSATION_STORE_REQUIRED');
    const opts = jsonCopy(options, 'CONVERSATION_INVALID');
    check(plain(opts) && Object.keys(opts).every(k => k === 'terms' || k === 'backrooms'));
    const contract = conversationContract(catalog);
    const schemas = new Map(contract.tools.map(t => [t.name, compile(t.inputSchema)]));
    check(contract.sha256 === CONVERSATION_CONTRACT_SHA256, 'CONVERSATION_CONTRACT_CHANGED');
    for (const t of contract.tools) check(Array.isArray(t.required_scopes) && t.required_scopes.length === 1 && t.required_scopes[0] === CONVERSATION_TOOL_SCOPES[t.name], 'CONVERSATION_CONTRACT_CHANGED');
    this.terms = opts.terms ?? {purpose: 'Ordinary Backroom conversation. Grants no execution, funding or publication authority.'};
    check(plain(this.terms) && Object.keys(this.terms).join() === 'purpose' && typeof this.terms.purpose === 'string' && this.terms.purpose.replace(/[\u200B\u200C\u200D\u2800\u115F\u1160\u3164\uFFA0]|\p{Mn}|\p{Me}/gu, '').trim().length > 0 && !/(?![\u200C\u200D])[\p{Cf}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(this.terms.purpose) && codePoints(this.terms.purpose) <= 1000);
    const aliases = schemas.get('spawn_open_conversation').properties.target.oneOf.find(s => s.properties.kind.const === 'backroom').properties.alias.enum;
    const backrooms = opts.backrooms ?? {};
    check(plain(backrooms) && Object.entries(backrooms).every(([alias, ref]) => aliases.includes(alias) && typeof ref === 'string' && REF.test(ref)));
    this.backrooms = new Map(Object.entries(backrooms));
    this.aliasOf = new Map([...this.backrooms].map(([alias, ref]) => [ref, alias]));
    check(this.aliasOf.size === this.backrooms.size);
    this.negotiation = negotiation; this.store = negotiation.store; this.schemas = schemas;
    this.descriptors = contract.tools; this.contractSha256 = contract.sha256;
  }

  /** What this implementation serves: the exact generated descriptors. */
  list() { return {contract_sha256: this.contractSha256, implementation: [CONVERSATION_TOOLS_VERSION, NEGOTIATION_VERSION], tools: structuredClone(this.descriptors)}; }

  /** Validate `args` against the tool's generated schema, then run it. The
   * subject is the host's opaque caller; nothing in `args` names the caller. */
  call(name, args, subject) {
    check(typeof name === 'string' && Object.hasOwn(CONVERSATION_TOOL_SCOPES, name), 'CONVERSATION_TOOL_UNKNOWN');
    const a = jsonCopy(args, 'CONVERSATION_INVALID');
    check(valid(this.schemas.get(name), a));
    const n = this.negotiation;
    switch (name) {
      case 'spawn_list_conversation_targets': return this.listTargets(subject);
      case 'spawn_list_conversations': {
        const page = n.listConversations(subject, a.cursor === undefined ? {} : {after: a.cursor});
        return {conversations: page.items, next_cursor: page.next};
      }
      case 'spawn_open_conversation': return this.open(a, subject);
      case 'spawn_read_conversation': return this.read(a.conversation_id, subject);
      case 'spawn_send_message': return n.send(a, subject);
      case 'spawn_agree_conversation': return n.agree(a.conversation_id, a.transcript_hash, subject);
      case 'spawn_draft_conversation_proposal': return n.draftProposal(a, subject);
    }
  }

  /** Every public target, addressed the way `spawn_open_conversation` takes it. */
  listTargets(subject) {
    return this.store.atomic(() => {
      const targets = [];
      for (let after = null; ;) {
        const page = this.negotiation.listTargets(subject, after === null ? {} : {after});
        for (const t of page.targets) {
          const alias = this.aliasOf.get(t.target_ref);
          targets.push({target: alias ? {kind: 'backroom', alias} : {kind: 'installation', installation_id: t.target_ref}, label: t.label});
        }
        if (page.next === null) return {targets};
        after = page.next;
      }
    });
  }
  /** A Backroom is reached only by its alias and an installation only by its
   * own ref, so neither can stand in for the other. */
  resolve(target) {
    const ref = target.kind === 'backroom' ? this.backrooms.get(target.alias) : this.aliasOf.has(target.installation_id) ? undefined : target.installation_id;
    check(ref !== undefined, 'CONVERSATION_TARGET_UNAVAILABLE');
    return ref;
  }
  /** Invitation, then the caller's participation agreement to this host's
   * terms, then the optional message: three transitions, one transaction. An
   * invitee who opens back toward the initiator joins with these terms; a
   * thread under other terms is refused, not silently joined. A message is
   * delivered only once the counterparty has joined. */
  open(a, subject) {
    const n = this.negotiation;
    return this.store.atomic(() => {
      // The whole descriptor call is one original, so a retry that changes
      // the target or adds, drops or edits the message conflicts.
      const who = n.gate('open', subject), ref = this.resolve(a.target);
      const o = n.original('spawn_open_conversation', who, a.idempotency_key, {target_ref: ref, message: a.message ?? null});
      if (o.prior) {
        n.participant(o.prior.conversation_id, who, ['invited', 'joined']);
        return o.prior;
      }
      const opened = n.open({idempotency_key: a.idempotency_key, target_ref: ref, terms: this.terms}, subject);
      n.join(opened.conversation_id, termsDigest(opened.conversation_id, this.terms), subject);
      const message = a.message === undefined ? null : n.send({conversation_id: opened.conversation_id, idempotency_key: a.idempotency_key, body: a.message}, subject, 'open_message');
      const response = {conversation_id: opened.conversation_id, terms_sha256: opened.terms_sha256, message};
      return n.remember(o, response);
    });
  }
  /** The newest page of a conversation the caller has joined. The generated
   * schema has no cursor, so older messages are reported, not returned. */
  read(conversationId, subject) {
    const n = this.negotiation;
    return this.store.atomic(() => {
      const head = n.read(conversationId, {limit: 1}, subject);
      const after = Math.max(0, head.messages - n.limits.pageSize);
      const page = n.read(conversationId, {after_seq: after}, subject);
      const {items, next_after_seq, messages: message_count, ...summary} = page;
      return {...summary, message_count, messages: items, earlier_messages: after};
    });
  }
}
