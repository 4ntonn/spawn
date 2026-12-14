import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  cp,
  mkdir,
  readFile,
  readdir,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Miniflare, Log, LogLevel, convertV4MiniflareOptions } from 'miniflare';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const directory = path.resolve(
  process.env.PRIVATE_AGENT_RESULTS ??
    path.join(root, '.private-agent-results'),
  'run-' + Date.now(),
);
const fixture = path.join(directory, 'fixture');
await mkdir(fixture, { recursive: true });
for (const name of [
  'src',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'vite.config.ts',
])
  await cp(path.join(root, name), path.join(fixture, name), {
    recursive: true,
  });
await mkdir(path.join(fixture, 'tests'));
for (const name of [
  'private-agent-mounted-cloudflare.ts',
  'private-agent-mounted-app.ts',
])
  await cp(path.join(root, 'tests', name), path.join(fixture, 'tests', name));
await symlink(
  path.join(root, 'node_modules'),
  path.join(fixture, 'node_modules'),
  'dir',
);
await writeFile(
  path.join(fixture, 'flue.config.ts'),
  `import { defineConfig } from '@flue/runtime/config';
export default defineConfig({ target: 'cloudflare', providers: [], tracing: false,
  app: './tests/private-agent-mounted-app.ts', cloudflare: './tests/private-agent-mounted-cloudflare.ts' });\n`,
);
await writeFile(
  path.join(fixture, 'wrangler.jsonc'),
  JSON.stringify(
    {
      name: 'spawn-private-agent-fixture',
      compatibility_date: '2026-06-01',
      compatibility_flags: ['nodejs_compat'],
      workers_dev: false,
      preview_urls: false,
      durable_objects: {
        bindings: [
          { name: 'NATIVE_RECORDS', class_name: 'PrivateAgentFixtureRecords' },
        ],
      },
      services: [
        {
          binding: 'PRIVATE_AGENTS',
          service: 'spawn-private-agent-fixture',
          entrypoint: 'PrivateAgentFixtureAuthority',
        },
        {
          binding: 'RUNTIME',
          service: 'spawn-private-agent-fixture',
          entrypoint: 'PrivateNativeRuntime',
        },
      ],
      migrations: [
        {
          tag: 'private-test-v1',
          new_sqlite_classes: [
            'FlueSpawnBackroomV1Agent',
            'FlueSpawnNativeResearchV2Agent',
            'FlueSpawnPrivateNativeV1Agent',
            'PrivateAgentFixtureRecords',
          ],
        },
      ],
    },
    null,
    2,
  ),
);
try {
  const result = await promisify(execFile)(
    process.execPath,
    [path.join(root, 'node_modules/vite/bin/vite.js'), 'build'],
    {
      cwd: fixture,
      timeout: 120000,
      maxBuffer: 8000000,
      env: {
        ...process.env,
        CI: 'true',
        WRANGLER_SEND_METRICS: 'false',
        CLOUDFLARE_CF_FETCH_ENABLED: 'false',
      },
    },
  );
  await writeFile(
    path.join(directory, 'build.log'),
    result.stdout + result.stderr,
  );
} catch (error) {
  await writeFile(
    path.join(directory, 'build.log'),
    String(error.stdout ?? '') + String(error.stderr ?? ''),
  );
  throw error;
}
const redirect = JSON.parse(
  await readFile(path.join(fixture, '.wrangler/deploy/config.json'), 'utf8'),
);
const configPath = path.resolve(
    fixture,
    '.wrangler/deploy',
    redirect.configPath,
  ),
  config = JSON.parse(await readFile(configPath, 'utf8'));
const script = path.resolve(path.dirname(configPath), config.main);
const modules = [
  { type: 'ESModule', path: script },
  ...(await readdir(path.dirname(script), { recursive: true }))
    .filter(
      (name) =>
        name.endsWith('.js') &&
        path.resolve(path.dirname(script), name) !== script,
    )
    .map((name) => ({
      type: 'ESModule',
      path: path.join(path.dirname(script), name),
    })),
];
const persist = path.join(directory, 'state');
let externalRequests = 0,
  runtime;
const start = () =>
  new Miniflare(
    convertV4MiniflareOptions({
      host: '127.0.0.1',
      port: 0,
      inspectorPort: 0,
      cf: false,
      log: new Log(LogLevel.ERROR),
      resourcePersistencePath: persist,
      workers: [
        {
          name: 'fixture',
          modules,
          modulesRoot: path.dirname(script),
          compatibilityDate: config.compatibility_date,
          compatibilityFlags: config.compatibility_flags,
          durableObjects: Object.fromEntries(
            config.durable_objects.bindings.map((binding) => [
              binding.name,
              { className: binding.class_name, useSQLite: true },
            ]),
          ),
          serviceBindings: {
            PRIVATE_AGENTS: {
              name: 'fixture',
              entrypoint: 'PrivateAgentFixtureAuthority',
            },
            RUNTIME: { name: 'fixture', entrypoint: 'PrivateNativeRuntime' },
          },
          outboundService() {
            externalRequests++;
            throw new Error('PRIVATE_RUNTIME_EXTERNAL_NETWORK_FORBIDDEN');
          },
        },
      ],
    }),
  );
const post = async (endpoint, selector, scenario, statuses = [200]) => {
  const response = await runtime.dispatchFetch(
    'https://private-runtime.invalid' + endpoint,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ selector, ...(scenario ? { scenario } : {}) }),
      signal: AbortSignal.timeout(25000),
    },
  );
  const value = await response.json();
  assert.ok(
    statuses.includes(response.status),
    JSON.stringify({ endpoint, status: response.status, value }),
  );
  return value;
};
const results = [];
const check = async (name, work) => {
  await work();
  results.push({ name, passed: true });
  process.stdout.write('PASS ' + name + '\n');
};
const selector = (name) => ({
  owner_id: 'private_owner',
  project_id: 'private_project',
  room_id: 'private_room_' + name,
  run_id: 'private_run_' + name,
  run_epoch: 1,
});
try {
  runtime = start();
  await runtime.ready;
  await check(
    'actual private Flue agent returns only a constant status and deduplicates delivery',
    async () => {
      const scope = selector('normal');
      await post('/configure', scope);
      const first = await post('/send', scope),
        second = await post('/send', scope);
      assert.equal(first.submissionId, second.submissionId);
      const output = await post('/read', scope);
      assert.equal(output.text, 'Native private work status retained.');
      assert.equal((await post('/snapshot', scope)).effects, 1);
      await post(
        '/send',
        { ...scope, room_id: 'foreign_room' },
        undefined,
        [409],
      );
      await post('/send', { ...scope, run_epoch: 2 }, undefined, [409]);
      assert.equal((await post('/snapshot', scope)).effects, 1);
    },
  );
  await check(
    'lost acknowledgment survives a complete workerd restart with one native effect',
    async () => {
      const scope = selector('lost_ack');
      await post('/configure', scope, 'lost_ack');
      await post('/send', scope, undefined, [409]);
      await runtime.dispose();
      runtime = start();
      await runtime.ready;
      await post('/send', scope);
      assert.equal(
        (await post('/read', scope)).text,
        'Native private work status retained.',
      );
      assert.equal((await post('/snapshot', scope)).effects, 1);
    },
  );
  for (const scenario of ['native_error', 'extra_output'])
    await check(scenario + ' is reduced to a safe runtime error', async () => {
      const scope = selector(scenario);
      await post('/configure', scope, scenario);
      await post('/send', scope);
      const output = await post('/read', scope, undefined, [200, 409]);
      assert.ok(!JSON.stringify(output).includes('SENTINEL_'));
    });
  await runtime.dispose();
  runtime = null;
  const agentDirectory = path.join(
    persist,
    'do/fixture-FlueSpawnPrivateNativeV1Agent',
  );
  let databases = 0,
    rowCount = 0;
  for (const file of (await readdir(agentDirectory)).filter(
    (name) => name.endsWith('.sqlite') && name !== 'metadata.sqlite',
  )) {
    const database = new DatabaseSync(path.join(agentDirectory, file), {
      readOnly: true,
    });
    try {
      for (const { name } of database
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all()) {
        const statement = database.prepare(
          'SELECT * FROM "' + name.replaceAll('"', '""') + '"',
        );
        statement.setReadBigInts(true);
        for (const row of statement.all()) {
          rowCount++;
          for (const value of Object.values(row)) {
            const text =
              value instanceof Uint8Array
                ? new TextDecoder().decode(value)
                : String(value);
            assert.ok(
              !text.includes('PRIVATE_NATIVE_ERROR_SENTINEL_8491') &&
                !text.includes('PRIVATE_NATIVE_OUTPUT_SENTINEL_5728'),
              'private source leaked into actual Flue state',
            );
          }
        }
      }
      databases++;
    } finally {
      database.close();
    }
  }
  assert.ok(databases >= 4 && rowCount > 0);
  assert.equal(externalRequests, 0);
  await writeFile(
    path.join(directory, 'evidence.json'),
    JSON.stringify(
      { results, databases, rowCount, externalRequests, config: configPath },
      null,
      2,
    ),
  );
  process.stdout.write(
    'PASS actual Flue durable database sentinel scan; zero external provider requests\n',
  );
  process.stdout.write(
    'Evidence ' + path.join(directory, 'evidence.json') + '\n',
  );
} finally {
  await runtime?.dispose();
}
