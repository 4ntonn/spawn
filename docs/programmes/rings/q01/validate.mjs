import { realpathSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(readFileSync(join(directory, 'schema.json'), 'utf8'));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const UTC_ISO_SECONDS = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;
function parseUtcTimestamp(value) {
  const m = UTC_ISO_SECONDS.exec(value);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m.map(Number);
  // Date.UTC maps years 0-99 to 1900-1999; setUTCFullYear takes the year as written.
  const dt = new Date(0);
  dt.setUTCFullYear(y, mo - 1, d);
  dt.setUTCHours(h, mi, s, 0);
  const ms = dt.getTime();
  if (!Number.isFinite(ms)) return null;
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() + 1 !== mo ||
    dt.getUTCDate() !== d ||
    dt.getUTCHours() !== h ||
    dt.getUTCMinutes() !== mi ||
    dt.getUTCSeconds() !== s
  ) return null;
  return ms;
}

export function parseProjectionJson(text) {
  const value = JSON.parse(text);
  const stack = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length) {
        if (text.charCodeAt(j) === 92) { j += 2; continue; }
        if (text[j] === '"') break;
        j++;
      }
      const key = JSON.parse(text.slice(i, j + 1));
      const top = stack.at(-1);
      if (top?.kind === 'object' && top.expectingKey) {
        if (top.keys.has(key)) throw new Error('duplicate key "' + key + '"');
        top.keys.add(key);
        top.expectingKey = false;
      }
      i = j + 1;
      continue;
    }
    if (ch === '{') stack.push({ kind: 'object', keys: new Set(), expectingKey: true });
    else if (ch === '[') stack.push({ kind: 'array' });
    else if (ch === '}' || ch === ']') stack.pop();
    else if (ch === ',') {
      const top = stack.at(-1);
      if (top?.kind === 'object') top.expectingKey = true;
    }
    i++;
  }
  return value;
}

function shape(value, rule, path, errors) {
  if (rule.$ref) return shape(value, schema.$defs[rule.$ref.split('/').at(-1)], path, errors);
  if ('const' in rule && !same(value, rule.const)) errors.push(`${path}: unexpected constant`);
  if (rule.enum && !rule.enum.some((candidate) => same(candidate, value))) errors.push(`${path}: unsupported value`);
  const types = rule.type ? [].concat(rule.type) : [];
  const isType = (type) => type === 'object' ? record(value) : type === 'array' ? Array.isArray(value) : type === 'null' ? value === null : type === 'integer' ? Number.isSafeInteger(value) : type === 'number' ? typeof value === 'number' && Number.isFinite(value) : typeof value === type;
  if (types.length && !types.some(isType)) { errors.push(`${path}: wrong type`); return; }
  if (typeof value === 'string') {
    // A lone surrogate (JSON "\ud800") is not a Unicode scalar value: UTF-8
    // encoding writes it as U+FFFD, so the projection would carry different
    // text than it was validated with and distinct values would collide.
    // Other C0/C1 controls and the bidi embedding/override/isolate controls
    // corrupt or spoof the listing the text is rendered into. Same set
    // backrooms/check.mjs refuses in template text; tabs/newlines stay legal.
    if (!value.isWellFormed()) errors.push(`${path}: lone surrogate`);
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value)) errors.push(`${path}: control characters`);
    if (rule.minLength && value.length < rule.minLength) errors.push(`${path}: empty value`);
    // Plain whitespace keeps its existing field-specific diagnostic below.
    // Non-whitespace annotation/filler text must not count as content.
    if (rule.minLength && value.trim() && !value.replace(/[\p{Default_Ignorable_Code_Point}\p{Mn}\p{Me}\u2800\u115f\u3164\uffa0\ufff9-\ufffb\u{13430}-\u{1343f}]/gu, '').trim()) {
      errors.push(`${path}: blank-rendering-only value`);
    }
    if (rule.pattern && !new RegExp(rule.pattern).test(value)) errors.push(`${path}: invalid format`);
  }
  if (typeof value === 'number' && rule.minimum !== undefined && value < rule.minimum) errors.push(`${path}: below minimum`);
  if (Array.isArray(value)) {
    if (rule.minItems && value.length < rule.minItems) errors.push(`${path}: missing records`);
    if (rule.items) {
      for (let i = 0; i < value.length; i++) shape(value[i], rule.items, `${path}[${i}]`, errors);
    }
  }
  if (record(value) && rule.properties) {
    for (const key of rule.required ?? []) if (!Object.hasOwn(value, key)) errors.push(`${path}.${key}: missing field`);
    for (const [key, item] of Object.entries(value)) {
      if (Object.hasOwn(rule.properties, key)) shape(item, rule.properties[key], `${path}.${key}`, errors);
      else if (rule.additionalProperties === false) errors.push(`${path}.${key}: unsupported field`);
    }
  }
}

export function validateProjection(data, { requireReconciled = false } = {}) {
  const errors = [];
  shape(data, schema, '$', errors);
  if (errors.length) return { valid: false, errors, summary: null };
  const check = (condition, message) => { if (!condition) errors.push(message); };
  const unique = (values, name) => check(new Set(values).size === values.length, `${name}: duplicate value`);
  const units = new Map(data.units.map((unit) => [unit.id, unit]));
  const handoffs = new Map(data.handoffs.map((handoff) => [handoff.id, handoff]));
  const requiredIds = schema.$defs.unitId.enum;
  const historicalIds = schema.$defs.historicalId.enum;
  unique(data.units.map((unit) => unit.id), 'units');
  unique(data.units.map((unit) => unit.issue_url), 'canonical issue URLs');
  check(data.units.length === requiredIds.length && requiredIds.every((id) => units.has(id)), 'units: incomplete canonical index');
  unique(data.historical_records.map((row) => row.id), 'historical records');
  check(data.historical_records.length === historicalIds.length, 'historical records: incomplete denominator');
  unique(data.handoffs.map((handoff) => handoff.id), 'handoffs');
  check(data.handoffs.length === schema.$defs.handoffId.enum.length && schema.$defs.handoffId.enum.every((id) => handoffs.has(id)), 'handoffs: incomplete mandatory set');
  unique(data.repositories.map((repository) => repository.repository), 'repositories');
  check(data.repositories.length === 2, 'repositories: incomplete or unexpected set');
  for (const repository of data.repositories) {
    unique(repository.prs.map((pr) => pr.number), `${repository.repository} pull requests`);
    for (const pr of repository.prs) {
      check(pr.url === `https://github.com/${repository.repository}/pull/${pr.number}`, `${repository.repository}#${pr.number}: pull request URL mismatch`);
      check(parseUtcTimestamp(pr.updated_at) !== null, `${repository.repository}#${pr.number}: invalid updated_at timestamp`);
      unique(pr.files, `${repository.repository}#${pr.number} changed files`);
    }
  }
  // Each tracker names its own repository's issue, like a unit's canonical
  // issue URL below: the schema pattern allows either repository and an
  // issues/pull/blob path, so the core and rings trackers could swap
  // repositories, or point at a blob or pull request, and still validate.
  check(/^https:\/\/github\.com\/Spawn-Backrooms\/spawn\/issues\/[1-9]\d*$/.test(data.trackers.core), 'trackers.core: canonical tracker repository mismatch');
  check(/^https:\/\/github\.com\/Spawn-Backrooms\/backroom-rings\/issues\/[1-9]\d*$/.test(data.trackers.rings), 'trackers.rings: canonical tracker repository mismatch');
  unique(data.source_refs.map((source) => source.id), 'source references');
  check(data.source_refs.some((source) => source.id === data.room_kinds.source_ref), 'room kinds: unknown source reference');
  unique(data.room_kinds.declared, 'room kinds');
  check(data.room_kinds.declared.length === 6, 'room kinds: declared kind set differs');
  const startedAt = parseUtcTimestamp(data.observed_window.started_at);
  const endedAt = parseUtcTimestamp(data.observed_window.ended_at);
  check(startedAt !== null && endedAt !== null, 'observation window: invalid timestamp');
  if (startedAt !== null && endedAt !== null) check(startedAt <= endedAt, 'observation window: invalid ordering');
  const ownerValid = (owner, name) => check(owner.state === 'assigned' ? typeof owner.identity === 'string' && owner.identity.trim().length > 0 : owner.identity === null, `${name}: owner state and identity disagree`);
  for (const unit of data.units) {
    check(new RegExp(`^https://github\\.com/${unit.repository}/issues/[1-9]\\d*$`).test(unit.issue_url), `${unit.id}: canonical issue repository mismatch`);
    unique(unit.depends_on, `${unit.id} dependencies`);
    ownerValid(unit.accountable_owner, unit.id);
    for (const dep of unit.depends_on) check(units.has(dep), `${unit.id}: unknown dependency ${dep}`);
  }
  const visited = new Set(), active = new Set();
  function visit(id) {
    if (active.has(id)) { errors.push(`dependency cycle at ${id}`); return; }
    if (visited.has(id) || !units.has(id)) return;
    active.add(id);
    for (const dep of units.get(id).depends_on) visit(dep);
    active.delete(id); visited.add(id);
  }
  for (const id of units.keys()) visit(id);
  const relationshipCounts = {};
  for (const row of data.historical_records) {
    ownerValid(row.accountable_owner, row.id);
    relationshipCounts[row.relationship] = (relationshipCounts[row.relationship] ?? 0) + 1;
    unique(row.programme_contributions.map((item) => item.unit_id), `${row.id} contributions`);
    check((row.relationship === 'independent_no_new_delta') === (row.programme_contributions.length === 0), `${row.id}: independent relationship disagrees with contribution mapping`);
    for (const contribution of row.programme_contributions) check(units.get(contribution.unit_id)?.issue_url === contribution.issue_url, `${row.id}: noncanonical contribution link`);
    check(handoffs.has(row.canonical_work.handoff_id), `${row.id}: unknown canonical handoff`);
    check(row.current_requirement.state === 'unresolved' ? row.current_requirement.decision_ref === null : typeof row.current_requirement.decision_ref === 'string' && row.current_requirement.decision_ref.trim().length > 0, `${row.id}: requirement decision is missing or inconsistent`);
    check(row.canonical_work.state === 'public_issue' ? /^https:\/\/github\.com\/Spawn-Backrooms\/[^/]+\/issues\/[1-9]\d*$/.test(row.canonical_work.public_issue_url ?? '') : row.canonical_work.public_issue_url === null, `${row.id}: canonical work state and URL disagree`);
    if (['fulfilled', 'not_applicable'].includes(row.residual_acceptance.state)) {
      check(row.residual_acceptance.evidence_refs.length > 0 && row.residual_acceptance.evidence_refs.every((ref) => typeof ref === 'string' && ref.trim().length > 0), `${row.id}: residual acceptance has no evidence`);
      unique(row.residual_acceptance.evidence_refs, `${row.id} residual acceptance evidence`);
    }
  }
  for (const group of data.linked_acceptance_groups) unique(group, 'linked acceptance group');
  for (const handoff of data.handoffs) {
    ownerValid(handoff.accountable_owner, handoff.id);
    if (handoff.state === 'reconciled') check(handoff.accountable_owner.state === 'assigned' && handoff.public_receipt !== null, `${handoff.id}: reconciled handoff lacks owner or public verdict`);
  }
  const firstWaveIds = ['Q02', 'Q03', 'Q05', 'K01', 'E03'];
  unique(data.first_wave.map((wave) => wave.unit_id), 'first wave');
  check(data.first_wave.length === firstWaveIds.length && firstWaveIds.every((id) => data.first_wave.some((wave) => wave.unit_id === id)), 'first wave: incomplete or unexpected set');
  for (const wave of data.first_wave) {
    unique(wave.handoff_ids, `${wave.unit_id} preparation handoffs`);
    for (const id of wave.handoff_ids) check(handoffs.has(id), `${wave.unit_id}: unknown preparation handoff`);
  }
  check(!/github\.com\/(?!Spawn-Backrooms\/(?:spawn|backroom-rings)(?:\/|["\s]))|chatgpt\.com\/|libfile_|\/workspace\//i.test(JSON.stringify(data)), 'public boundary: restricted reference');
  const unresolvedHistorical = data.historical_records.filter((row) => row.current_requirement.state === 'unresolved' || row.accountable_owner.state !== 'assigned' || row.canonical_work.state === 'unresolved' || row.residual_acceptance.state === 'unreconciled').length;
  const unresolvedHandoffs = data.handoffs.filter((handoff) => handoff.state !== 'reconciled').length;
  const unassignedUnits = data.units.filter((unit) => unit.accountable_owner.state !== 'assigned').length;
  const reconciled = unresolvedHistorical === 0 && unresolvedHandoffs === 0 && unassignedUnits === 0;
  if (data.completion.q01 === 'reconciled' || requireReconciled) check(reconciled, 'Q01 cannot pass with unresolved requirement, owner, residual-acceptance or handoff records');
  const summary = { units: units.size, historical_records: data.historical_records.length, relationships: relationshipCounts, unresolved_historical_records: unresolvedHistorical, unresolved_handoffs: unresolvedHandoffs, unassigned_units: unassignedUnits, q01_completion: reconciled ? 'reconciled' : 'incomplete', programme_completion: 'unassessed', release_readiness: 'unassessed' };
  return { valid: errors.length === 0, errors, summary };
}

/** Node resolves symlinks for import.meta.url but keeps process.argv[1] as typed, so a lexical
 * comparison skipped the CLI body for a checkout reached through a symlinked directory (macOS
 * TMPDIR, a linked worktree) and exited 0, which reads as a passing validation. */
function isCliEntry(entryArg) {
  if (import.meta.main === true) return true;
  if (!entryArg || process.execArgv.some(arg => /^(?:-[ep]+|--eval|--print)(?:=|$)/.test(arg))) return false;
  const moduleUrl = new URL(import.meta.url);
  let entryPath = entryArg, entrySuffix = '';
  if (entryArg.startsWith('file:')) {
    try {
      const url = new URL(entryArg);
      entrySuffix = url.search + url.hash;
      entryPath = fileURLToPath(url);
    } catch { return false; }
  }
  if (moduleUrl.search + moduleUrl.hash !== entrySuffix) return false;
  const self = fileURLToPath(moduleUrl), entry = resolve(entryPath);
  try { return realpathSync(self) === realpathSync(entry); } catch { return self === entry; }
}

if (isCliEntry(process.argv[1])) {
  const args = process.argv.slice(2);
  const requireReconciled = args.includes('--require-reconciled');
  const files = args.filter((arg) => arg !== '--require-reconciled');
  if (files.length > 1 || files.some((arg) => arg.startsWith('--'))) {
    process.stderr.write('Usage: node validate.mjs [baseline.json] [--require-reconciled]\n'); process.exitCode = 2;
  } else {
    try {
      // A lossy read turns invalid bytes into U+FFFD, which every free-text field accepts.
      let text;
      try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(files[0] ?? join(directory, 'baseline.json'))); }
      catch (error) { throw error?.code === 'ERR_ENCODING_INVALID_ENCODED_DATA' ? new Error('not valid UTF-8') : error; }
      const data = parseProjectionJson(text);
      const result = validateProjection(data, { requireReconciled });
      process.stdout.write(JSON.stringify(result, null, 2) + '\n'); process.exitCode = result.valid ? 0 : 1;
    } catch (error) { process.stderr.write(`Invalid projection: ${error.message}\n`); process.exitCode = 1; }
  }
}
