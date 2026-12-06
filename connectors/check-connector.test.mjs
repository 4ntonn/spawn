import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CONNECTOR_SCHEMA_VERSION,
  SPAWN_MCP_ENDPOINT,
  readConnectorFileBounded,
  validateConnectorManifest,
} from './check-connector.mjs';

const CLI_PATH = fileURLToPath(new URL('./check-connector.mjs', import.meta.url));
const CONTRACT = JSON.parse(
  readFileSync(new URL('../agents/mcp-contract/spawn-mcp-tools.v1.json', import.meta.url), 'utf8'),
);
const ALLOWED_SCOPES = CONTRACT.auth.scopes;

function makeManifest(overrides = {}) {
  return {
    schema_version: CONNECTOR_SCHEMA_VERSION,
    host_id: 'example-agent',
    display_name: 'Example Agent',
    transport: 'streamable_http',
    mcp_endpoint: SPAWN_MCP_ENDPOINT,
    auth_flow: 'oauth2_pkce_s256',
    client_id: 'example-agent',
    loopback_port_mode: 'fixed',
    redirect_uris: ['http://127.0.0.1:27950/callback'],
    requested_scopes: ['rooms:read_selected', 'rooms:manage_own'],
    status: 'documented',
    setup_command: 'example-agent mcp add spawn --url https://spawnbackrooms.com/api/v1/external-work/mcp',
    docs_url: 'https://modelcontextprotocol.io/specification',
    ...overrides,
  };
}

test('all published connector manifests and template validate against the live MCP contract', () => {
  const stdout = execFileSync(process.execPath, [CLI_PATH, '--all'], { encoding: 'utf8' });
  const report = JSON.parse(stdout);
  assert.equal(report.status, 'ok');
  assert.ok(report.count >= 6);
  const ids = new Set(report.connectors.map((c) => c.host_id));
  for (const expected of ['claude', 'codex', 'cursor', 'grok-bot', 'hermes', 'openai', 'example-agent']) {
    assert.ok(ids.has(expected), `missing manifest for ${expected}`);
  }
});

test('rejects unknown scopes, wildcards, non-loopback HTTP, query/hash/userinfo, and endpoint drift', () => {
  assert.throws(
    () => validateConnectorManifest(makeManifest({ requested_scopes: ['admin:all'] }), ALLOWED_SCOPES),
    /requested_scope_unknown:admin:all/,
  );
  assert.throws(
    () => validateConnectorManifest(makeManifest({ redirect_uris: ['http://127.0.0.1:27950/*'] }), ALLOWED_SCOPES),
    /redirect_uri_wildcard_forbidden/,
  );
  assert.throws(
    () => validateConnectorManifest(makeManifest({ redirect_uris: ['http://example.com:8080/callback'] }), ALLOWED_SCOPES),
    /redirect_uri_non_loopback_http/,
  );
  assert.throws(
    () => validateConnectorManifest(makeManifest({ redirect_uris: ['https://user:pass@agent.example/cb'] }), ALLOWED_SCOPES),
    /redirect_uri_components_forbidden/,
  );
  assert.throws(
    () => validateConnectorManifest(makeManifest({ redirect_uris: ['https://agent.example/cb?foo=1'] }), ALLOWED_SCOPES),
    /redirect_uri_components_forbidden/,
  );
  assert.throws(
    () => validateConnectorManifest(makeManifest({ redirect_uris: ['https://agent.example/cb#frag'] }), ALLOWED_SCOPES),
    /redirect_uri_components_forbidden/,
  );
  assert.throws(
    () => validateConnectorManifest(makeManifest({ mcp_endpoint: 'https://evil.example/mcp' }), ALLOWED_SCOPES),
    /mcp_endpoint_invalid/,
  );
});

test('rejects client_secret, unknown keys, none/loopback mismatch, and unverified claims', () => {
  assert.throws(
    () => validateConnectorManifest(makeManifest({ client_secret: 'secret' }), ALLOWED_SCOPES),
    /manifest_unknown_field:client_secret/,
  );
  assert.throws(
    () => validateConnectorManifest(makeManifest({ loopback_port_mode: 'none', redirect_uris: ['http://127.0.0.1:27950/callback'] }), ALLOWED_SCOPES),
    /loopback_redirect_forbidden_for_none_mode/,
  );
  assert.throws(
    () => validateConnectorManifest(makeManifest({ loopback_port_mode: 'fixed', redirect_uris: ['https://agent.example/callback'] }), ALLOWED_SCOPES),
    /loopback_redirect_required/,
  );
  assert.throws(
    () => validateConnectorManifest(makeManifest({ status: 'verified', client_id: null }), ALLOWED_SCOPES),
    /verified_requires_client_id/,
  );
  assert.throws(
    () => validateConnectorManifest(makeManifest({ status: 'verified' }), ALLOWED_SCOPES),
    /verified_requires_host_version/,
  );
});

test('refuses symlinks, BOMs, and invalid UTF-8 files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'spawn-connector-test-'));
  try {
    const validPath = join(dir, 'valid.json');
    const bomPath = join(dir, 'bom.json');
    const badUtf8Path = join(dir, 'bad-utf8.json');
    const linkPath = join(dir, 'link.json');

    writeFileSync(validPath, JSON.stringify(makeManifest()));
    writeFileSync(bomPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(makeManifest()))]));
    writeFileSync(badUtf8Path, Buffer.from([0x7b, 0xff, 0x7d]));
    symlinkSync(validPath, linkPath);

    await assert.rejects(() => readConnectorFileBounded(linkPath), /file_not_regular/);
    await assert.rejects(() => readConnectorFileBounded(bomPath), /invalid_json/);
    await assert.rejects(() => readConnectorFileBounded(badUtf8Path), /invalid_json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects non-canonical loopback http redirect URIs and accepts canonical ones', () => {
  for (const canonical of [
    'http://127.0.0.1:27950/callback',
    'http://localhost:27950/callback',
    'http://[::1]:27950/callback',
    'http://127.0.0.1:27950/',
  ]) {
    assert.equal(
      validateConnectorManifest(makeManifest({ redirect_uris: [canonical] }), ALLOWED_SCOPES).redirect_count,
      1,
      canonical,
    );
  }
  for (const nonCanonical of [
    'http://127.0.0.1:27950/a/../callback',
    'http://localhost:27950/callback ',
    'http://127.0.0.1:27950/callback\\extra',
    'http://127.0.0.1:27950',
    'http://127.0.0.1:80/callback',
  ]) {
    assert.throws(
      () => validateConnectorManifest(makeManifest({ redirect_uris: [nonCanonical] }), ALLOWED_SCOPES),
      /redirect_uri_non_canonical/,
      nonCanonical,
    );
  }
});
