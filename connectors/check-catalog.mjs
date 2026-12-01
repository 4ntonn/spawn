/** Offline comparison of host-captured tool lists with the published contract. */
import { constants, realpathSync } from 'node:fs';
import { lstat, open, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const groups = {
  assigned_work: ['spawn_identity', 'spawn_access_status', 'spawn_list_jobs', 'spawn_get_job', 'spawn_get_input', 'spawn_assess_job', 'spawn_accept_job', 'spawn_resume_job', 'spawn_heartbeat', 'spawn_report_progress', 'spawn_abandon_job'],
  delivery: ['spawn_prepare_upload', 'spawn_upload_text', 'spawn_finalize_manifest', 'spawn_submit_result'],
  proposals: ['spawn_open_jobs', 'spawn_open_job', 'spawn_job_proposal', 'spawn_propose_job'],
  children: ['spawn_find_backrooms', 'spawn_draft_child_commissions', 'spawn_get_child_commissions'],
};
const MAX_PAGES = 8, MAX_TOOLS = 256, MAX_BYTES = 8 * 1024 * 1024, MAX_DEPTH = 64;
const IDENTITY_FIELDS = new Set([
  'owner_id', 'project_id', 'bot_id', 'installation_id', 'grant_id',
  'grant_epoch', 'room_access', 'room_policy_revision',
  'room_creation_allowed', 'home_room_id', 'scopes', 'room_ids', 'job_ids',
  'client_id',
]);
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const string = v => typeof v === 'string' && v.length > 0 && v.length <= 2048;
const uint = v => Number.isSafeInteger(v) && v >= 0;
const strings = v => Array.isArray(v) && v.every(string) && new Set(v).size === v.length;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
function requireCondition(ok, reason) { if (!ok) throw new Error(reason); }

function canonical(v, depth = 0) {
  requireCondition(depth <= MAX_DEPTH, 'depth_exceeded');
  if (Array.isArray(v)) return v.map(item => canonical(item, depth + 1));
  if (object(v)) {
    return Object.fromEntries(
      Object.keys(v).sort().map(k => [k, canonical(v[k], depth + 1)])
    );
  }
  return v;
}
const equal = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

function binding(identity) {
  requireCondition(object(identity), 'identity_missing');
  requireCondition(Object.keys(identity).every(k => IDENTITY_FIELDS.has(k)), 'identity_extra_fields');
  const fields = ['owner_id', 'project_id', 'bot_id', 'installation_id', 'grant_id', 'room_access'];
  requireCondition(fields.every(k => string(identity[k])), 'identity_binding_missing');
  requireCondition(uint(identity.grant_epoch) && uint(identity.room_policy_revision), 'identity_revision_missing');
  requireCondition(typeof identity.room_creation_allowed === 'boolean' &&
    (identity.home_room_id === null || string(identity.home_room_id)), 'room_policy_missing');
  const ids = ['scopes', 'room_ids', 'job_ids'];
  requireCondition(ids.every(k => strings(identity[k])), 'identity_sets_invalid');
  requireCondition(identity.client_id === undefined || string(identity.client_id), 'client_id_invalid');
  return {
    ...Object.fromEntries(fields.map(k => [k, identity[k]])),
    grant_epoch: identity.grant_epoch, room_policy_revision: identity.room_policy_revision,
    room_creation_allowed: identity.room_creation_allowed, home_room_id: identity.home_room_id,
    client_id: identity.client_id ?? null,
    ...Object.fromEntries(ids.map(k => [k, [...identity[k]].sort()])),
  };
}

function collect(pages) {
  requireCondition(Array.isArray(pages) && pages.length > 0 && pages.length <= MAX_PAGES, 'page_bound');
  const tools = new Map(), cursors = new Set();
  let cursor = null;
  for (const [i, page] of pages.entries()) {
    requireCondition(object(page) && page.cursor === cursor && Array.isArray(page.tools), 'page_chain_invalid');
    for (const tool of page.tools) {
      requireCondition(object(tool) && string(tool.name) && object(tool.inputSchema), 'tool_invalid');
      requireCondition(!tools.has(tool.name), 'duplicate_tool');
      tools.set(tool.name, tool.inputSchema);
      requireCondition(tools.size <= MAX_TOOLS, 'tool_bound');
    }
    cursor = page.nextCursor ?? null;
    if (i === pages.length - 1) requireCondition(cursor === null, 'incomplete_catalog');
    else {
      requireCondition(string(cursor) && !cursors.has(cursor), 'cursor_invalid');
      cursors.add(cursor);
    }
  }
  return tools;
}

export function checkCatalog(capture, contract) {
  // Inputs are self-reported observations, not trusted evidence of authorization.
  requireCondition(object(capture) && capture.schema_version === 'spawn.host-catalog-observation.v1', 'capture_version');
  requireCondition(object(contract) && contract.schema_version === 'spawn.mcp-contract.v1' && Array.isArray(contract.tools), 'contract_version');
  const before = binding(capture.before), after = binding(capture.after);
  requireCondition(equal(before, after), 'authority_changed');
  const scopes = new Set(before.scopes), tools = collect(capture.pages), expected = new Map();
  for (const tool of contract.tools) {
    requireCondition(object(tool) && string(tool.name) && strings(tool.required_scopes) && object(tool.inputSchema), 'contract_invalid');
    requireCondition(!expected.has(tool.name), 'contract_duplicate_tool');
    expected.set(tool.name, tool);
  }
  // The public contract is a snapshot, not a complete live feature inventory.
  // Unknown tool names are counted, not printed or invoked.
  const outsideScope = [...tools.keys()].filter(n => expected.has(n) && expected.get(n).required_scopes.some(s => !scopes.has(s))).sort();
  const unknownCount = [...tools.keys()].filter(n => !expected.has(n)).length;
  const allInScopeMissing = [], allInScopeSchemaMismatch = [];
  for (const [name, ref] of expected) {
    if (ref.required_scopes.some(s => !scopes.has(s))) continue;
    if (!tools.has(name)) allInScopeMissing.push(name);
    else if (!equal(ref.inputSchema, tools.get(name))) allInScopeSchemaMismatch.push(name);
  }
  allInScopeMissing.sort();
  allInScopeSchemaMismatch.sort();
  const all_in_scope = {
    matches: !allInScopeMissing.length && !allInScopeSchemaMismatch.length,
    missing: allInScopeMissing,
    schemaMismatch: allInScopeSchemaMismatch,
  };
  const features = {};
  for (const [group, names] of Object.entries(groups)) {
    const missing = [], schemaMismatch = [], absentFromReference = [], missingScope = [];
    for (const name of names) {
      const ref = expected.get(name);
      if (!ref) { absentFromReference.push(name); continue; }
      if (ref.required_scopes.some(s => !scopes.has(s))) missingScope.push(name);
      if (!tools.has(name)) missing.push(name);
      else if (!equal(ref.inputSchema, tools.get(name))) schemaMismatch.push(name);
    }
    features[group] = {
      matches: [missing, schemaMismatch, absentFromReference, missingScope].every(a => !a.length),
      missing, schemaMismatch, absentFromReference, missingScope,
    };
  }
  const overallMatch = !outsideScope.length &&
    features.assigned_work.matches &&
    features.delivery.matches &&
    all_in_scope.matches;
  return {
    status: 'offline_comparison_only', authenticated: false, executionQualified: false,
    clientIdObserved: before.client_id !== null, unknownToolCount: unknownCount,
    overallMatch, outsideScope, all_in_scope, features,
  };
}

async function readRegularFileBounded(filePath, maxBytes) {
  const info = await lstat(filePath);
  requireCondition(info.isFile(), 'file_not_regular');
  requireCondition(info.size <= maxBytes, 'capture_too_large');
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0);
  const handle = await open(filePath, flags);
  try {
    const fdInfo = await handle.stat();
    requireCondition(fdInfo.isFile(), 'file_not_regular');
    requireCondition(fdInfo.size <= maxBytes, 'capture_too_large');
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    requireCondition(offset <= maxBytes, 'capture_too_large');
    return buf.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

async function run() {
  requireCondition(process.argv.length === 3, 'usage_error');
  const captureBytes = await readRegularFileBounded(process.argv[2], MAX_BYTES);
  const contractBytes = await readFile(new URL('../agents/mcp-contract/spawn-mcp-tools.v1.json', import.meta.url));
  let capture, contract;
  try { capture = JSON.parse(captureBytes); contract = JSON.parse(contractBytes); }
  catch { throw new Error('invalid_json'); }
  const result = checkCatalog(capture, contract);
  console.log(JSON.stringify({ ...result, referenceSha256: sha256(contractBytes) }, null, 2));
  if (!result.overallMatch) process.exitCode = 1;
}

/** Node resolves symlinks for import.meta.url but keeps process.argv[1] as typed, so a lexical
 * comparison skipped run() for a checkout reached through a symlinked directory (macOS TMPDIR, a
 * linked worktree) and exited 0, which qualification.md defines as "everything matched". */
function isCliEntry(entryArg) {
  if (!entryArg) return false;
  const self = fileURLToPath(import.meta.url), entry = resolve(entryArg);
  try { return realpathSync(self) === realpathSync(entry); } catch { return self === entry; }
}

if (isCliEntry(process.argv[1])) {
  try { await run(); } catch (error) {
    // Never echo paths, captured identities, credentials or arbitrary exception text.
    const reason = ['ENOENT', 'EACCES', 'EISDIR', 'ELOOP', 'ENOTDIR'].includes(error?.code)
      ? 'file_unavailable'
      : typeof error?.message === 'string' && /^[a-z_]+$/.test(error.message)
        ? error.message
        : 'invalid_capture_or_usage';
    console.error(JSON.stringify({ status: 'comparison_refused', reason }));
    process.exitCode = 2;
  }
}
