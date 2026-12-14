import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { verifyOfflineKnowledgeRelease } from '../spawn-backend/src/backroom-privacy/knowledge-release-offline.ts';

const usage = 'node verify-knowledge-release.mjs --rings <trusted-built-backrooms-dir> --release <receipt.json> --trust <receiver-policy.json>';
// Accommodates a fully JSON-escaped 65,536-byte Rings manifest and its signatures.
const maxJsonBytes = 512 * 1024;

// JSON.parse alone discards duplicate members (last value wins), so a receipt
// or policy could carry two values for one field and only the last would be
// verified. Refuse duplicate object keys at any depth before parsing.
function parseJson(text) {
  let i = 0;
  const skipWs = () => { while (i < text.length && ' \t\n\r'.includes(text[i])) i++; };
  const readString = () => {
    const start = i;
    i++;
    while (i < text.length) {
      if (text[i] === '\\') i += 2;
      else if (text[i] === '"') { i++; return JSON.parse(text.slice(start, i)); }
      else i++;
    }
    throw Error('unterminated_string');
  };
  const readValue = () => {
    skipWs();
    if (text[i] === '{') {
      i++;
      const keys = new Set();
      skipWs();
      if (text[i] === '}') { i++; return; }
      for (;;) {
        skipWs();
        const key = readString();
        if (keys.has(key)) throw Error('duplicate_key');
        keys.add(key);
        skipWs();
        if (text[i] !== ':') throw Error('expected_colon');
        i++;
        readValue();
        skipWs();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === '}') { i++; return; }
        throw Error('expected_comma_or_brace');
      }
    }
    if (text[i] === '[') {
      i++;
      skipWs();
      if (text[i] === ']') { i++; return; }
      for (;;) {
        readValue();
        skipWs();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ']') { i++; return; }
        throw Error('expected_comma_or_bracket');
      }
    }
    if (text[i] === '"') { readString(); return; }
    while (i < text.length && !',}] \t\n\r'.includes(text[i])) i++;
  };
  readValue();
  return JSON.parse(text);
}

async function readJson(path) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await file.stat()).isFile()) throw Error('not_a_regular_file');
    const bytes = Buffer.alloc(maxJsonBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > maxJsonBytes) throw Error('input_too_large');
    return parseJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
  } finally {
    await file.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return 0;
  }
  const options = { rings: { type: 'string' }, release: { type: 'string' }, trust: { type: 'string' } };
  let paths;
  try {
    const { values, tokens } = parseArgs({ args, options, tokens: true });
    if (tokens.length !== 3 || !values.rings || !values.release || !values.trust) throw Error();
    paths = values;
  } catch {
    console.error(usage);
    return 2;
  }

  // The operator selects executable codec code independently of both JSON files.
  let codec;
  try {
    codec = await import(pathToFileURL(resolve(paths.rings, 'dist/client/knowledge-release-attestation.js')).href);
    if (typeof codec.verifyAttestedKnowledgeRelease !== 'function') throw Error();
  } catch {
    console.error('Unable to load the selected Rings verifier. Check --rings and build the pinned backrooms package.');
    return 2;
  }
  let receipt, policy;
  try {
    [receipt, policy] = await Promise.all([readJson(paths.release), readJson(paths.trust)]);
  } catch {
    console.error('Each input must be a readable UTF-8 JSON file of at most 512 KiB.');
    return 2;
  }
  const result = await verifyOfflineKnowledgeRelease(codec, receipt, policy);
  console.log(JSON.stringify(result));
  return result.ok ? 0 : 1;
}

process.exitCode = await main();
