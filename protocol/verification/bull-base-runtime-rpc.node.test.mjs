import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { observeRuntime } from './bull-base-runtime-rpc.mjs';

const endpoints = ['https://a.example/rpc', 'https://b.example/rpc'];
const hash = '0x' + '11'.repeat(32);
const other = '0x' + '22'.repeat(32);
const code = '0x6000';
const header = (number, h = hash) => ({ number, hash: h });
function fixture(change = () => undefined) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const req = JSON.parse(init.body);
    const side = new URL(url).hostname[0];
    const count = calls.filter(x => x.side === side && x.method === req.method).length;
    calls.push({ side, method: req.method, params: req.params, redirect: init.redirect });
    const defaults = req.method === 'eth_chainId' ? '0x2105' : req.method === 'eth_getCode' ? code :
      req.params[0] === 'finalized' ? header(side === 'a' ? '0x12' : '0x10', side === 'a' ? other : hash) : header('0x10');
    const override = change({ side, count, req, defaults });
    if (override instanceof Response) return override;
    return new Response(JSON.stringify({jsonrpc:'2.0',id:req.id,result:override === undefined ? defaults : override}));
  };
  return { calls, fetchImpl };
}
const run = f => observeRuntime({endpoints, expectedRuntime:code, fetchImpl:f.fetchImpl});
const exec = promisify(execFile);

// Run the real CLI with its real fixture and replace only external RPC transport.
// A temporary copy lets a corrupted/missing fixture exercise the actual file boundary.
async function cli(t, {fixtureState = 'retained', transport = 'match', via = 'direct'} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'bull-runtime-cli-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const verification = join(dir, 'verification');
  const fixtures = join(dir, 'spawn-backend/tests/fixtures');
  await mkdir(verification, {recursive:true});
  await mkdir(fixtures, {recursive:true});
  const script = join(verification, 'bull-base-runtime-rpc.mjs');
  await copyFile(new URL('./bull-base-runtime-rpc.mjs', import.meta.url), script);
  if (fixtureState !== 'missing') {
    const raw = await readFile(new URL('../spawn-backend/tests/fixtures/bull-v5-base-layout-sourcify.json', import.meta.url));
    await writeFile(join(fixtures, 'bull-v5-base-layout-sourcify.json'), fixtureState === 'changed' ? Buffer.concat([raw, Buffer.from('\n')]) : raw);
  }
  const callsPath = join(dir, 'calls.jsonl');
  await writeFile(callsPath, '');
  const preload = join(dir, 'transport.mjs');
  await writeFile(preload, `
    import {appendFileSync, readFileSync} from 'node:fs';
    globalThis.fetch = async (url, init) => {
      const req = JSON.parse(init.body);
      appendFileSync(new URL('./calls.jsonl', import.meta.url), JSON.stringify(req)+'\\n');
      if (${JSON.stringify(transport)} === 'error') throw new Error(String(url)+' PROVIDER_SECRET');
      let result;
      if (req.method === 'eth_chainId') result = '0x2105';
      else if (req.method === 'eth_getBlockByNumber') result = {number:'0x10',hash:'0x'+'11'.repeat(32)};
      else if (req.method === 'eth_getCode') result = JSON.parse(readFileSync(new URL('./spawn-backend/tests/fixtures/bull-v5-base-layout-sourcify.json', import.meta.url))).onchainBytecode;
      else throw new Error('Unexpected RPC method');
      return new Response(JSON.stringify({jsonrpc:'2.0',id:req.id,result}));
    };
  `);
  // Reach the same script through a directory alias or a file link, as a symlinked checkout or a bin link does.
  let entry = script;
  if (via === 'directory') {
    const alias = join(dir, 'linked-checkout');
    await symlink(dir, alias, 'dir');
    entry = join(alias, 'verification', 'bull-base-runtime-rpc.mjs');
  } else if (via === 'file') {
    entry = join(dir, 'linked-bull-base-runtime-rpc.mjs');
    await symlink(script, entry);
  }
  let outcome;
  try {
    outcome = {code:0, ...await exec(process.execPath, ['--import', pathToFileURL(preload).href, entry], {
      cwd:tmpdir(), timeout:5000,
      env:{BULL_BASE_RPC_A:'https://a.example/SECRET_A', BULL_BASE_RPC_B:'https://b.example/?key=SECRET_B'},
    })};
  } catch (error) { outcome = error; }
  const calls = (await readFile(callsPath, 'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
  return {...outcome, calls};
}

test('uses the common finalized anchor, exact code and canonical hash; never authorizes submission', async () => {
  const f = fixture();
  const report = await run(f);
  assert.equal(report.disposition, 'runtime_match_observed');
  assert.equal(report.block_number, '0x10');
  assert.equal(report.block_hash, hash);
  assert.equal(report.independent_administration, 'unverified');
  assert.equal(report.submission_authorized, false);
  assert.equal(f.calls.length, 12);
  assert.ok(f.calls.every(c => c.redirect === 'error' && ['eth_chainId','eth_getBlockByNumber','eth_getCode'].includes(c.method)));
  for (const call of f.calls.filter(c=>c.method==='eth_getCode')) assert.deepEqual(call.params[1],{blockHash:hash,requireCanonical:true});
  assert.ok(!JSON.stringify(report).includes('example'));
});

test('wrong chain fails closed', async () => {
  await assert.rejects(run(fixture(({side,req})=>side==='b'&&req.method==='eth_chainId'?'0x1':undefined)), /CHAIN_MISMATCH/);
});
test('different anchor or runtime fails closed', async () => {
  await assert.rejects(run(fixture(({side,req})=>side==='b'&&req.method==='eth_getBlockByNumber'&&req.params[0]==='0x10'?header('0x10',other):undefined)), /ANCHOR_MISMATCH/);
  await assert.rejects(run(fixture(({side,req})=>side==='b'&&req.method==='eth_getCode'?'0x6001':undefined)), /RUNTIME_MISMATCH/);
});
test('canonical recheck and finalized regression cannot be accepted', async () => {
  await assert.rejects(run(fixture(({side,count,req})=>side==='b'&&req.method==='eth_getBlockByNumber'&&req.params[0]==='0x10'&&count===3?header('0x10',other):undefined)), /ANCHOR_CHANGED/);
  await assert.rejects(run(fixture(({side,count,req})=>side==='b'&&req.method==='eth_getBlockByNumber'&&req.params[0]==='finalized'&&count===2?header('0xf'):undefined)), /FINALITY_REGRESSED/);
  await assert.rejects(run(fixture(({side,count,req})=>side==='a'&&req.method==='eth_getBlockByNumber'&&req.params[0]==='finalized'&&count===2?header('0x12',hash):undefined)), /FINALITY_REGRESSED/);
});

test('CLI loads the pinned runtime independent of cwd and emits only non-authoritative evidence', async t => {
  const result = await cli(t);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  const report = JSON.parse(result.stdout);
  assert.equal(report.fixture_blob, '0293518444ec282a2a77b364375da1773245ac41');
  assert.equal(report.chain_id, 8453);
  assert.equal(report.contract, '0x6d2497add067d06490b6d9ed2a1f80710b4ec404');
  assert.equal(report.runtime_bytes, 22902);
  assert.equal(report.runtime_sha256, '00e9195303797aa9fc0837d0f5f9660db5e7f65ec3f1c6156f7acf6fbdcff9dc');
  assert.equal(report.submission_authorized, false);
  assert.equal(report.independent_administration, 'unverified');
  assert.ok(Number.isFinite(Date.parse(report.observed_at)));
  assert.doesNotMatch(result.stdout, /SECRET|example/);
  assert.equal(result.calls.length, 12);
  const codeCalls = result.calls.filter(call=>call.method==='eth_getCode');
  assert.equal(codeCalls.length, 2);
  for (const call of codeCalls) assert.deepEqual(call.params, ['0x6d2497add067d06490b6d9ed2a1f80710b4ec404', {blockHash:hash,requireCanonical:true}]);
});

for (const via of ['directory', 'file']) {
  test(`CLI reached through a ${via} alias reports and holds exactly as when run directly`, async t => {
    const matched = await cli(t, {via});
    assert.equal(matched.code, 0, matched.stderr);
    assert.equal(matched.stderr, '');
    const report = JSON.parse(matched.stdout);
    assert.equal(report.fixture_blob, '0293518444ec282a2a77b364375da1773245ac41');
    assert.equal(report.submission_authorized, false);
    assert.equal(matched.calls.length, 12);
    const held = await cli(t, {via, fixtureState:'changed'});
    assert.equal(held.code, 1);
    assert.equal(held.stdout, '');
    assert.equal(held.stderr, 'BULL_BASE_RUNTIME_OBSERVATION_HELD\n');
    assert.deepEqual(held.calls, []);
  });
}

for (const fixtureState of ['changed', 'missing']) {
  test(`CLI holds a ${fixtureState} fixture before any RPC`, async t => {
    const result = await cli(t, {fixtureState});
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'BULL_BASE_RUNTIME_OBSERVATION_HELD\n');
    assert.deepEqual(result.calls, []);
  });
}

test('CLI redacts endpoint and provider exception details without emitting a report', async t => {
  const result = await cli(t, {transport:'error'});
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'BULL_BASE_RUNTIME_OBSERVATION_HELD\n');
  assert.equal(result.calls.length, 2);
  assert.ok(result.calls.every(call=>call.method==='eth_chainId'));
});
test('error response, wrong response id and oversized body are rejected without leaking response text', async () => {
  for (const response of [new Response('secret', {status:429}),new Response(JSON.stringify({jsonrpc:'2.0',id:999,result:'secret'})),new Response(JSON.stringify({jsonrpc:'2.0',id:1,error:{code:-32601,message:'secret'}})),new Response('s'.repeat(131073))]) {
    await assert.rejects(run(fixture(({side,req})=>side==='a'&&req.method==='eth_chainId'?response:undefined)), err=>/RPC_/.test(err.message)&&!err.message.includes('secret'));
  }
});
test('an occasional empty chunk is accepted, an empty-chunk flood is refused', async () => {
  const streamed = chunks => new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  }));
  const ok = fixture(({side, req}) => side === 'a' && req.method === 'eth_chainId'
    ? streamed([new Uint8Array(0), new TextEncoder().encode(JSON.stringify({jsonrpc:'2.0', id:req.id, result:'0x2105'}))])
    : undefined);
  assert.equal((await run(ok)).disposition, 'runtime_match_observed');
  let reads = 0;
  const flood = new Response(new ReadableStream({
    pull(controller) {
      reads += 1;
      if (reads <= 131073) controller.enqueue(new Uint8Array(0));
      else {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({jsonrpc:'2.0', id:1, result:'0x2105'})));
        controller.close();
      }
    },
  }));
  await assert.rejects(
    run(fixture(({side, req}) => side === 'a' && req.method === 'eth_chainId' ? flood : undefined)),
    /RPC_OBSERVATION_FAILED/,
  );
  // At most MAX_BODY + 1 chunks can carry a body within the byte cap;
  // the reader must stop there rather than draining every empty chunk.
  assert.ok(reads <= 131075, `reader drained ${reads} chunks`);
});
test('duplicate JSON keys in an RPC reply are refused, not last-wins', async () => {
  // JSON.parse keeps only the last duplicate, so a reply naming the wrong
  // chain (or a different anchor hash) first and the expected value second
  // would be observed as a match while a first-value reader sees otherwise.
  const dupResult = fixture(({side, req}) => side === 'a' && req.method === 'eth_chainId'
    ? new Response(`{"jsonrpc":"2.0","id":${req.id},"result":"0x1","result":"0x2105"}`)
    : undefined);
  await assert.rejects(run(dupResult), /RPC_OBSERVATION_FAILED/);
  const dupNested = fixture(({side, req}) => side === 'a' && req.method === 'eth_getBlockByNumber' && req.params[0] === '0x10'
    ? new Response(`{"jsonrpc":"2.0","id":${req.id},"result":{"number":"0x10","hash":"${other}","hash":"${hash}"}}`)
    : undefined);
  await assert.rejects(run(dupNested), /RPC_OBSERVATION_FAILED/);
  const dupEscaped = fixture(({side, req}) => side === 'a' && req.method === 'eth_chainId'
    ? new Response(`{"jsonrpc":"2.0","id":${req.id},"result":"0x1","res\\u0075lt":"0x2105"}`)
    : undefined);
  await assert.rejects(run(dupEscaped), /RPC_OBSERVATION_FAILED/);
});
test('same host and unsafe URL fail before dispatch', async () => {
  for (const bad of [['https://a.example/1','https://a.example/2'],['https://a.example','https://a.example.'],['http://a.example','https://b.example'],['https://user:secret@a.example','https://b.example']]) {
    await assert.rejects(observeRuntime({endpoints:bad,expectedRuntime:code,fetchImpl:()=>assert.fail('unexpected network')}),/ENDPOINT/);
  }
});

test('importing the module from an inline caller does not run the runtime observation', () => {
  const script = fileURLToPath(new URL('./bull-base-runtime-rpc.mjs', import.meta.url));
  const imported = spawnSync(process.execPath, ['--input-type=module', '-e',
    "import { pathToFileURL } from 'node:url'; const m = await import(pathToFileURL(process.argv[1]).href); console.log(typeof m.observeRuntime);",
    script], { encoding:'utf8', env:{...process.env, BULL_BASE_RPC_A:'', BULL_BASE_RPC_B:''} });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, 'function\n');
  assert.equal(imported.stderr, '');
});

test('preloading the module itself does not suppress the intended CLI invocation', () => {
  const script = fileURLToPath(new URL('./bull-base-runtime-rpc.mjs', import.meta.url));
  const env = { ...process.env, BULL_BASE_RPC_A:'', BULL_BASE_RPC_B:'' };
  const direct = spawnSync(process.execPath, [script], { encoding:'utf8', env });
  const preloaded = spawnSync(process.execPath, ['--import', script, script], { encoding:'utf8', env });
  assert.equal(direct.status, 1);
  assert.equal(direct.stderr, 'BULL_BASE_RUNTIME_OBSERVATION_HELD\n');
  assert.equal(preloaded.status, direct.status);
  assert.equal(preloaded.stdout, direct.stdout);
  assert.equal(preloaded.stderr, direct.stderr);
  // A suffixed --entry-url is a distinct module identity from a plain preload:
  // matching and differing query/fragment suffixes must each report exactly once.
  const url = pathToFileURL(script).href;
  for (const [preload, entry] of [
    [script, url + '?v=2'], [script, url + '#v2'], [url + '?v=1', url + '?v=2'],
    [url + '?v=2', url + '?v=2'], [url + '#v2', url + '#v2'], [url + '#v1', url + '#v2'],
    [url + '?v=2#old', url + '?v=2#new'],
    [url, url + '?'], [url, url + '#'], [url + '?', url + '?'], [url + '#', url + '#'],
    [url + '?', url + '#'], [url + '#', url + '?'], [url + '?', url + '?v=2'], [url + '#v2', url + '#'],
    [url + '?v=2', url + '?v=2#'], [url + '#v2', url + '?#v2'],
  ]) {
    const result = spawnSync(process.execPath, ['--import', preload, '--entry-url', entry], { encoding:'utf8', env });
    assert.equal(result.status, direct.status, entry + ': ' + result.stderr);
    assert.equal(result.stdout, direct.stdout, entry);
    assert.equal(result.stderr.split(direct.stderr).length - 1, 1, entry + ': ' + result.stderr);
  }
  const plain = spawnSync(process.execPath, ['--import', url + '?v=2', script], { encoding:'utf8', env });
  assert.equal(plain.status, direct.status, plain.stderr);
  assert.equal(plain.stdout, direct.stdout);
  assert.equal(plain.stderr.split(direct.stderr).length - 1, 1, plain.stderr);
});
