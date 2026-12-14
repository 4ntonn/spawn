import { registerHooks } from 'node:module';

// SPAWN's TypeScript sources use extensionless relative imports. Resolve only
// those imports, only while loading the public commissioning contract in Node.
const source = new URL('../../protocol/spawn-backend/src/', import.meta.url);
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(source.href) && /^\.\.?\/[\w/-]+$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context);
    }
    return nextResolve(specifier, context);
  },
});
let common, commissioning;
try {
  common = await import(new URL('common.ts', source));
  commissioning = await import(new URL('commissioning/protocol.ts', source));
} finally {
  hook.deregister();
}
export const { hash } = common;
const { validateCommissionTerms } = commissioning;

const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function isSolanaAddress(value) {
  if (typeof value !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) return false;
  let decoded = 0n;
  for (const digit of value) decoded = decoded * 58n + BigInt(alphabet.indexOf(digit));
  // The all-zero key is the System Program, not a wallet (as prepareBullHire refuses it).
  if (decoded === 0n) return false;
  const leadingZeros = value.match(/^1*/)[0].length;
  const bytes = decoded === 0n ? 0 : Math.ceil(decoded.toString(16).length / 2);
  return leadingZeros + bytes === 32;
}

function checkCommercialTerms(commercial, now, deadline) {
  const fields = ['payer', 'payee', 'arbiter', 'amount', 'expiryHours'];
  if (!commercial || typeof commercial !== 'object' ||
      Object.keys(commercial).some(field => field !== 'ref' && !fields.includes(field)) ||
      !fields.every(field => Object.hasOwn(commercial, field))) {
    throw new Error('Expected payer, payee, arbiter, amount, expiryHours and optional ref');
  }
  const { payer, payee, arbiter, amount, expiryHours } = commercial;
  const hasRef = Object.hasOwn(commercial, 'ref');
  const ref = hasRef ? commercial.ref : undefined;
  if (hasRef && (typeof ref !== 'string' || !/^0x[\da-fA-F]{40}$/.test(ref) || /^0x0{40}$/.test(ref))) {
    throw new Error('This example accepts the partner payout wallet address form of ref');
  }
  const parties = [payer, payee, arbiter];
  if (!parties.every(isSolanaAddress) || new Set(parties).size !== parties.length) {
    throw new Error('Expected three distinct Solana public keys for payer, payee and arbiter');
  }
  // USDC has six decimals and its SPL amount is an unsigned 64-bit integer.
  if (typeof amount !== 'string' || !/^(0|[1-9][0-9]{0,13})(\.[0-9]{1,6})?$/.test(amount)) {
    throw new Error('Expected a decimal USDC amount in whole units');
  }
  const [whole, fraction = ''] = amount.split('.');
  const atomic = BigInt(whole + fraction.padEnd(6, '0'));
  if (atomic === 0n || atomic > 2n ** 64n - 1n) throw new Error('USDC amount outside SPL range');
  if (!Number.isInteger(expiryHours) || expiryHours < 1 || expiryHours > 8760) {
    throw new Error('Bull agreement expiry must be 1 to 8760 whole hours');
  }
  if (BigInt(now) + BigInt(expiryHours) * 3_600_000n <= BigInt(deadline)) {
    throw new Error('Escrow expiry must leave time to review after the SPAWN delivery deadline');
  }
  // The agreement is hashed into the SPAWN commitment below, so one escrow
  // must have one spelling: '25.500000' and '25.5' are the same atomic
  // amount, and an EVM ref differs only by checksum case. Canonicalize both
  // before they reach the request body or the commitment hash.
  const fractionDigits = String(atomic % 1_000_000n).padStart(6, '0').replace(/0+$/, '');
  const canonicalAmount = String(atomic / 1_000_000n) + (fractionDigits ? '.' + fractionDigits : '');
  return {
    chain: 'solana',
    template: 'arbiter_escrow',
    asset: 'usdc',
    amount: canonicalAmount, payer, payee, arbiter, expiryHours,
    ...(hasRef ? { ref: ref.toLowerCase() } : {}),
  };
}

export function planCommission({ order, card, commercial, now }) {
  const work = validateCommissionTerms(order, card, now);
  if (!work.independent_review_required || work.partial_delivery_allowed) {
    throw new Error('This example requires complete delivery and independent SPAWN review');
  }
  const agreement = checkCommercialTerms(commercial, now, work.deadline_at);
  const orderHash = hash(work);
  const commitment = hash({ example: 'spawn-bull-commission-v1', orderHash, agreement });
  const terms = 'SPAWN commission ' + commitment;
  return {
    state: 'local_preview',
    orderHash,
    expectedSolanaTermsHash: hash(terms).replace('sha256:', '0x'),
    request: {
      method: 'POST',
      url: 'https://www.bull.family/api/v1/templates',
      body: { ...agreement, terms },
    },
  };
}
