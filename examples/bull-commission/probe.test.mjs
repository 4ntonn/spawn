import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixture } from './demo.mjs';
import { planCommission } from './plan.mjs';
import { readQuoteJson, summarizeFixtureQuote } from './probe.mjs';

const plan = planCommission(fixture());
const now = fixture().now;
const payer = plan.request.body.payer;
const response = {
  cluster: 'mainnet-beta',
  agreement: '6uhj2rB3axeVpHrF4vye1o8nrPkCHHUKNL8HazqDVWvf',
  asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  amountRaw: '25000000',
  termsHash: plan.expectedSolanaTermsHash,
  quoteExpiresAt: now / 1000 + 600,
  expiresAt: now / 1000 + plan.request.body.expiryHours * 3600,
  steps: [{ name: 'createAgreement', transaction: { feePayer: payer, from: payer } }],
};

test('reports matching quote metadata and discards transactions', () => {
  const summary = summarizeFixtureQuote(plan, response, now);
  assert.equal(summary.state, 'unsigned_quote');
  assert.equal(summary.termsHash, plan.expectedSolanaTermsHash);
  assert.equal('steps' in summary, false);
});

test('rejects substituted quote metadata, steps and payer', () => {
  for (const key of ['agreement', 'cluster', 'asset', 'amountRaw', 'termsHash']) {
    assert.throws(() => summarizeFixtureQuote(plan, { ...response, [key]: 'different' }, now));
  }
  assert.throws(() => summarizeFixtureQuote(plan, { ...response, steps: [] }, now));
  const steps = [{ name: 'createAgreement', transaction: { from: payer, feePayer: 'other' } }];
  assert.throws(() => summarizeFixtureQuote(plan, { ...response, steps }, now));
});

test('rejects an expired quote at the exact deadline', () => {
  assert.throws(() => summarizeFixtureQuote(plan, response, response.quoteExpiresAt * 1000), /expired/);
});

test('rejects a malformed clock instead of treating the quote as unexpired', () => {
  for (const badNow of [NaN, null, -1, 'x', -Infinity, 1.5]) {
    assert.throws(() => summarizeFixtureQuote(plan, response, badNow), /valid clock/);
  }
});

test('readQuoteJson parses a bounded body and refuses an oversized one', async () => {
  const ok = new Response(JSON.stringify({ quote: true }));
  assert.deepEqual(await readQuoteJson(ok), { quote: true });
  const oversized = new Response('x'.repeat(1025));
  await assert.rejects(() => readQuoteJson(oversized, 1024), /exceeds 1024 bytes/);
  await assert.rejects(() => readQuoteJson(new Response(null)), /no body/);
});

test('readQuoteJson refuses a body of unbounded empty chunks', async () => {
  const empty = new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < 10; i++) controller.enqueue(new Uint8Array());
      controller.close();
    },
  }));
  await assert.rejects(() => readQuoteJson(empty, 4), /exceeds 4 bytes/);
  // Empty chunks beside a body within the cap do not refuse it, however
  // many chunks the delivery used in total.
  const mixed = new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < 10; i++) controller.enqueue(new Uint8Array());
      for (const byte of new TextEncoder().encode('{"ok":true}')) controller.enqueue(new Uint8Array([byte]));
      controller.close();
    },
  }));
  assert.deepEqual(await readQuoteJson(mixed, 16), { ok: true });
});

test('rejects a quote whose agreement expiry does not match the requested expiryHours', () => {
  for (const expiresAt of [undefined, now / 1000 + 60, now / 1000 + 365 * 24 * 3600, 'soon', 1.5]) {
    assert.throws(
      () => summarizeFixtureQuote(plan, { ...response, expiresAt }, now),
      /agreement expiry/,
      `accepted expiresAt=${expiresAt}`,
    );
  }
  // Bull stamps the agreement expiry when it answers, so a minute of
  // clock/processing skew either way still matches the request.
  const summary = summarizeFixtureQuote(plan, { ...response, expiresAt: response.expiresAt + 60 }, now);
  assert.equal(summary.agreementExpiresAt, response.expiresAt + 60);
});

test('readQuoteJson refuses duplicate object keys in a quote response', async () => {
  // JSON.parse keeps only the last duplicate, so a quote naming amountRaw
  // twice would be summarized as the second amount while a reader that
  // keeps the first sees a different quote.
  await assert.rejects(
    () => readQuoteJson(new Response('{"amountRaw":"1","amountRaw":"25000000"}')),
    /duplicate key "amountRaw"/,
  );
  await assert.rejects(
    () => readQuoteJson(new Response('{"steps":[{"name":"other","name":"createAgreement"}]}')),
    /duplicate key "name"/,
  );
});

// The probe CLI takes no arguments: --help (or any flag) must print usage
// and exit before any network call, never POST the example commission to
// the live planner. A preload stub makes any fetch attempt visible.
test('probe CLI rejects arguments before fetching', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'spawn-probe-args-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stub = join(dir, 'no-fetch.mjs');
  writeFileSync(stub, "globalThis.fetch = async () => { throw new Error('FETCH_ATTEMPTED'); };\n");
  const script = fileURLToPath(new URL('./probe.mjs', import.meta.url));
  for (const args of [['--help'], ['--unknown'], ['extra']]) {
    const result = spawnSync(process.execPath, ['--import', stub, script, ...args], { encoding: 'utf8' });
    assert.notEqual(result.status, 0, args.join(' '));
    assert.ok(result.stderr.includes('Usage: node examples/bull-commission/probe.mjs'), args.join(' ') + ': ' + result.stderr);
    assert.ok(!result.stderr.includes('FETCH_ATTEMPTED'), args.join(' ') + ' fetched despite bad arguments');
  }
});
