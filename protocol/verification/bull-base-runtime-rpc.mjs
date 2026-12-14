import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const CONTRACT = '0x6d2497add067d06490b6d9ed2a1f80710b4ec404';
const FIXTURE_BLOB = '0293518444ec282a2a77b364375da1773245ac41';
const MAX_BODY = 131072;
const TIMEOUT_MS = 10000;
const METHODS = new Set(['eth_chainId', 'eth_getBlockByNumber', 'eth_getCode']);
const check = (condition, code) => { if (!condition) throw new Error(code); };
const quantity = value => typeof value === 'string' && /^0x(?:0|[1-9a-f][0-9a-f]{0,15})$/.test(value);
const bytes = value => typeof value === 'string' && /^0x(?:[0-9a-fA-F]{2})+$/.test(value) && value.length <= MAX_BODY;
const blockHash = value => typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value);

// Parse an RPC reply, rejecting duplicate object keys at any depth.
// JSON.parse keeps only the last duplicate, so a reply naming the wrong
// chain or anchor hash first and the expected value second would be
// observed as a match while a reader that keeps the first value sees a
// different observation. Same guard parseManifestJson applies to catalog
// captures; kept local so this CLI stays a standalone file.
function parseRpcJson(text) {
  const value = JSON.parse(text);
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let end = i + 1;
      while (text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top?.object && top.expectingKey) {
        const key = JSON.parse(text.slice(i, end + 1));
        if (top.keys.has(key)) throw new Error('RPC_DUPLICATE_KEY');
        top.keys.add(key);
        top.expectingKey = false;
      }
      i = end;
    } else if (ch === '{') stack.push({ object: true, keys: new Set(), expectingKey: true });
    else if (ch === '[') stack.push({ object: false });
    else if (ch === '}' || ch === ']') stack.pop();
    else if (ch === ',') {
      const top = stack[stack.length - 1];
      if (top?.object) top.expectingKey = true;
    }
  }
  return value;
}

function endpoint(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new Error('ENDPOINT_INVALID'); }
  check(url.protocol === 'https:' && !url.username && !url.password && !url.hash, 'ENDPOINT_INVALID');
  return url;
}

async function rpc(url, method, params, id, fetchImpl) {
  check(METHODS.has(method), 'RPC_METHOD_DENIED');
  try {
    const response = await fetchImpl(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {'content-type':'application/json'}, body: JSON.stringify({jsonrpc:'2.0',id,method,params}),
    });
    if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new Error('RPC_UNAVAILABLE'); }
    check(response.body, 'RPC_UNAVAILABLE');
    const reader = response.body.getReader();
    let size = 0;
    const chunks = [];
    let emptyChunks = 0;
    try {
      while (true) {
        const {done,value} = await reader.read();
        if (done) break;
        size += value.byteLength;
        // The byte cap alone never trips on empty chunks, so bound their
        // count too: otherwise a stream of them spins until the timeout.
        // Only empty chunks count (and they are not buffered), so a body
        // within the cap is never refused for how it was chunked.
        check(size <= MAX_BODY && (value.byteLength > 0 || ++emptyChunks <= MAX_BODY), 'RPC_BODY_TOO_LARGE');
        if (value.byteLength > 0) chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    const body = parseRpcJson(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,size)));
    check(body && body.jsonrpc === '2.0' && body.id === id && Object.hasOwn(body,'result') && !Object.hasOwn(body,'error'), 'RPC_ENVELOPE_INVALID');
    return body.result;
  } catch { throw new Error('RPC_OBSERVATION_FAILED'); }
}

function header(value) {
  check(value && quantity(value.number) && blockHash(value.hash), 'INVALID_HEADER');
  return {number:BigInt(value.number),hash:value.hash.toLowerCase()};
}

// This operator-only observation has no signer, transaction journal, or authority port.
// Distinct endpoint hostnames are merely an anti-misconfiguration check, not independence evidence.
export async function observeRuntime({endpoints, expectedRuntime, fetchImpl = fetch}) {
  check(Array.isArray(endpoints) && endpoints.length === 2, 'ENDPOINT_COUNT');
  const urls = endpoints.map(endpoint);
  check(urls[0].hostname.replace(/\.$/,'') !== urls[1].hostname.replace(/\.$/,''), 'ENDPOINT_HOSTS_IDENTICAL');
  check(bytes(expectedRuntime), 'EXPECTED_RUNTIME_INVALID');
  let id = 0;
  const pair = (method,params) => Promise.all(urls.map(url=>rpc(url,method,params,++id,fetchImpl)));
  check((await pair('eth_chainId',[])).every(x=>x==='0x2105'), 'CHAIN_MISMATCH');
  const tips = (await pair('eth_getBlockByNumber',['finalized',false])).map(header);
  const height = tips[0].number < tips[1].number ? tips[0].number : tips[1].number;
  const number = '0x'+height.toString(16);
  const anchors = (await pair('eth_getBlockByNumber',[number,false])).map(header);
  const anchor = anchors[0].hash;
  check(anchors.every(x=>x.number===height && x.hash===anchor) && tips.every(x=>x.number!==height || x.hash===anchor), 'ANCHOR_MISMATCH');
  const runtimes = await pair('eth_getCode',[CONTRACT,{blockHash:anchor,requireCanonical:true}]);
  check(runtimes.every(x=>bytes(x) && x.toLowerCase()===expectedRuntime.toLowerCase()), 'RUNTIME_MISMATCH');
  const after = (await pair('eth_getBlockByNumber',['finalized',false])).map(header);
  check(after.every((x,i)=>x.number>=tips[i].number && (x.number!==tips[i].number || x.hash===tips[i].hash) && (x.number!==height || x.hash===anchor)), 'FINALITY_REGRESSED');
  const again = (await pair('eth_getBlockByNumber',[number,false])).map(header);
  check(again.every(x=>x.number===height && x.hash===anchor), 'ANCHOR_CHANGED');
  return {
    schema:'spawn.bull-base-runtime-rpc-observation.v1', disposition:'runtime_match_observed',
    chain_id:8453, contract:CONTRACT, block_number:number, block_hash:anchor,
    runtime_bytes:(expectedRuntime.length-2)/2,
    runtime_sha256:createHash('sha256').update(Buffer.from(expectedRuntime.slice(2),'hex')).digest('hex'),
    independent_administration:'unverified', submission_authorized:false,
  };
}

async function main() {
  const raw = await readFile(new URL('../spawn-backend/tests/fixtures/bull-v5-base-layout-sourcify.json',import.meta.url));
  const gitBlob = createHash('sha1').update("blob "+raw.length+"\0").update(raw).digest('hex');
  check(gitBlob === FIXTURE_BLOB, 'FIXTURE_PIN_MISMATCH');
  const fixture = JSON.parse(raw);
  const report = await observeRuntime({endpoints:[process.env.BULL_BASE_RPC_A,process.env.BULL_BASE_RPC_B],expectedRuntime:fixture.onchainBytecode});
  console.log(JSON.stringify({...report,fixture_blob:FIXTURE_BLOB,observed_at:new Date().toISOString()},null,2));
}
// Node resolves symlinks for import.meta.url but keeps process.argv[1] as typed, so a checkout
// reached through a directory alias or a linked script compared unequal here and the CLI exited 0
// without reading the fixture, calling either endpoint or printing the held disposition.
function isCliEntry(entryArg) {
  if (import.meta.main === true) return true;
  if (!entryArg || process.execArgv.some(arg => /^(?:-[ep]+|--eval|--print)(?:=|$)/.test(arg))) return false;
  // Node drops empty URL delimiters when resolving module identity.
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
  main().catch(()=>{ console.error('BULL_BASE_RUNTIME_OBSERVATION_HELD'); process.exitCode=1; });
}
