import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkCatalog } from './check-catalog.mjs';

const CLI_PATH = fileURLToPath(new URL('./check-catalog.mjs', import.meta.url));
const CONTRACT_PATH = fileURLToPath(new URL('../agents/mcp-contract/spawn-mcp-tools.v1.json', import.meta.url));
const REAL_CONTRACT = JSON.parse(readFileSync(CONTRACT_PATH, 'utf8'));

function makeCapture(scopes = ['jobs:read_assigned']) {
  const scopeSet = new Set(scopes);
  const tools = REAL_CONTRACT.tools
    .filter(t => t.required_scopes.every(s => scopeSet.has(s)))
    .map(({ name, inputSchema }) => ({ name, inputSchema: structuredClone(inputSchema) }));
  const identity = {
    owner_id: 'fixture_owner',
    project_id: 'fixture_project',
    bot_id: 'fixture_bot',
    installation_id: 'fixture_install',
    grant_id: 'fixture_grant',
    grant_epoch: 1,
    room_policy_revision: 1,
    room_ids: ['r1'],
    job_ids: [],
    room_access: 'selected',
    room_creation_allowed: false,
    home_room_id: 'r1',
    scopes: [...scopes],
  };
  return {
    schema_version: 'spawn.host-catalog-observation.v1',
    before: identity,
    after: structuredClone(identity),
    pages: [{ cursor: null, tools }],
  };
}

function runCli(filePath) {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, filePath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return { status: err.status, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

test('final page with malformed non-string or empty nextCursor fails with cursor_invalid instead of incomplete_catalog', () => {
  for (const badNextCursor of ['', 123, false, {}, []]) {
    const capture = makeCapture();
    capture.pages[0].nextCursor = badNextCursor;
    assert.throws(
      () => checkCatalog(capture, REAL_CONTRACT),
      (err) => err instanceof Error && err.message === 'cursor_invalid',
      `expected cursor_invalid for nextCursor=${JSON.stringify(badNextCursor)}`,
    );
  }

  // A valid non-empty string cursor on the final page still reports incomplete_catalog.
  const truncated = makeCapture();
  truncated.pages[0].nextCursor = 'more-pages';
  assert.throws(
    () => checkCatalog(truncated, REAL_CONTRACT),
    (err) => err instanceof Error && err.message === 'incomplete_catalog',
  );
});

test('CLI rejects capture files containing invalid UTF-8 byte sequences with invalid_json', () => {
  const dir = mkdtempSync(join(tmpdir(), 'check-catalog-utf8-'));
  try {
    const capture = makeCapture();
    // Place invalid UTF-8 bytes inside a valid string field (client_id) so lossy decoding
    // would silently turn them into U+FFFD and pass JSON.parse.
    const jsonText = JSON.stringify({
      ...capture,
      before: { ...capture.before, client_id: 'MARKER' },
      after: { ...capture.after, client_id: 'MARKER' },
    });
    const parts = jsonText.split('MARKER');
    assert.equal(parts.length, 3);
    const badBytes = Buffer.from([0xff, 0xfe]);
    const payload = Buffer.concat([
      Buffer.from(parts[0], 'utf8'),
      badBytes,
      Buffer.from(parts[1], 'utf8'),
      badBytes,
      Buffer.from(parts[2], 'utf8'),
    ]);
    const filePath = join(dir, 'corrupt-utf8.json');
    writeFileSync(filePath, payload);

    const res = runCli(filePath);
    assert.equal(res.status, 2);
    assert.deepEqual(JSON.parse(res.stderr), {
      status: 'comparison_refused',
      reason: 'invalid_json',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI continues to reject UTF-8 BOM-prefixed capture files with invalid_json', () => {
  const dir = mkdtempSync(join(tmpdir(), 'check-catalog-bom-'));
  try {
    const capture = makeCapture();
    const payload = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(JSON.stringify(capture), 'utf8'),
    ]);
    const filePath = join(dir, 'bom-prefixed.json');
    writeFileSync(filePath, payload);

    const res = runCli(filePath);
    assert.equal(res.status, 2);
    assert.deepEqual(JSON.parse(res.stderr), {
      status: 'comparison_refused',
      reason: 'invalid_json',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
