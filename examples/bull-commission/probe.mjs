import { parseManifestJson } from '../../connectors/check-catalog.mjs';
import { isCliEntry } from './cli-entry.mjs';
import { fixture } from './demo.mjs';
import { planCommission } from './plan.mjs';

// Bull publishes the program in /api/v1/trust. This probe only compares public
// quote metadata for the example. It discards all returned transaction bytes.
const solanaAgreement = '6uhj2rB3axeVpHrF4vye1o8nrPkCHHUKNL8HazqDVWvf';
const solanaUsdc = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

export function summarizeFixtureQuote(plan, quote, now = Date.now()) {
  const { payer, amount } = plan.request.body;
  const [whole, fraction = ''] = amount.split('.');
  const atomic = BigInt(whole + fraction.padEnd(6, '0')).toString();
  if (quote?.cluster !== 'mainnet-beta' || quote.agreement !== solanaAgreement ||
      quote.asset !== solanaUsdc || quote.amountRaw !== atomic ||
      quote.termsHash !== plan.expectedSolanaTermsHash) {
    throw new Error('Bull quote metadata does not match the example commission');
  }
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new Error('Bull quote check requires a valid clock');
  }
  const quoteExpiry = quote.quoteExpiresAt;
  if (!Number.isSafeInteger(quoteExpiry) || quoteExpiry <= Math.floor(now / 1_000)) {
    throw new Error('Bull quote is missing its expiry or has expired');
  }
  // The agreement expiry is part of the requested terms (expiryHours), not
  // display metadata: a quote expiring in a minute, or in a year, is not the
  // escrow the plan asked for even when every other field matches. Bull
  // stamps it when it answers, so allow a minute of skew either way, the
  // same tolerance readBullHireQuote applies.
  const agreementExpiry = quote.expiresAt;
  if (!Number.isSafeInteger(agreementExpiry) ||
      Math.abs(agreementExpiry - Math.floor(now / 1_000) - plan.request.body.expiryHours * 3600) > 60) {
    throw new Error('Bull quote agreement expiry does not match the requested expiryHours');
  }
  const step = quote.steps?.[0];
  if (quote.steps?.length !== 1 || step?.name !== 'createAgreement' ||
      step.transaction?.feePayer !== payer || step.transaction?.from !== payer) {
    throw new Error('Expected one createAgreement step for the example payer');
  }
  return {
    state: 'unsigned_quote',
    chain: 'solana',
    asset: 'USDC',
    amount,
    orderHash: plan.orderHash,
    termsHash: quote.termsHash,
    quoteExpiresAt: quoteExpiry,
    agreementExpiresAt: agreementExpiry,
    agreementProgram: quote.agreement,
  };
}

// Bound the planner response before parsing it, like the registry audit's
// 256 KiB read bound: response.json() would buffer an arbitrarily large body
// from the network before summarizeFixtureQuote ever sees it.
export async function readQuoteJson(response, maxBytes = 256 * 1024) {
  if (!response.body) throw new Error('Bull template planner returned no body');
  const reader = response.body.getReader();
  const chunks = [];
  let emptyChunks = 0;
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      // Empty chunks add no bytes, so bound their count too: otherwise a
      // body of endless empty chunks spins without reaching the byte cap.
      // Only empty chunks count (and they are not buffered), so a body
      // within the cap is never refused for how it was chunked.
      if (size > maxBytes || (value.byteLength === 0 && ++emptyChunks > maxBytes)) throw new Error('Bull template planner response exceeds ' + maxBytes + ' bytes');
      if (value.byteLength > 0) chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  // Reject duplicate object keys at any depth, like the sibling Bull
  // readers: JSON.parse keeps only the last duplicate, so a quote naming
  // amountRaw twice would be summarized as the second amount while a
  // reader that keeps the first sees a different quote.
  return parseManifestJson(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
}

if (isCliEntry(import.meta)) {
  // No arguments: --help or any flag must not POST the example commission
  // to the live planner.
  if (process.argv.length > 2) throw new Error('Usage: node examples/bull-commission/probe.mjs');
  const sample = fixture();
  const deliveryWindow = sample.order.deadline_at - sample.now;
  sample.now = Date.now();
  sample.order.deadline_at = sample.now + deliveryWindow;
  const plan = planCommission(sample);
  const response = await fetch(plan.request.url, {
    method: plan.request.method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(plan.request.body),
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error('Bull template planner returned HTTP ' + response.status);
  console.log(JSON.stringify(summarizeFixtureQuote(plan, await readQuoteJson(response)), null, 2));
}
