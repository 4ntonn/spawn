// Qualification-only inventory. Never grants runtime execution or funding authority.
// Reviewed against Bull /api/v1, /api/v1/recipes, /api/v1/templates and /llms.txt
// on 2026-12-04, including filtered catalogs, token registry and x402.
// Raw-response digests still require this command on a network-enabled host.
import { parseManifestJson } from '../../connectors/check-catalog.mjs';
import { createHash } from 'node:crypto';
import { isCliEntry } from './cli-entry.mjs';

const origin = 'https://www.bull.family';
export const templates = Object.freeze([
  'delivery_vs_payment', 'arbiter_escrow', 'two_of_three', 'panel',
  'optimistic', 'confirmed_with_cooling', 'milestones', 'scheduled_payment',
  'recurring_payment', 'split_payment', 'performance_bond', 'after_deal',
  'balance_trigger', 'price_trigger', 'token_price_trigger',
]);
export const projectBlocks = Object.freeze([
  'token_family_settlement', 'usd_invoice_token_paid', 'accumulate_in_slices',
  'price_banded_swap', 'locked_purchase_discount',
]);
const dealChains = Object.freeze(['base', 'robinhood', 'arc', 'elysium', 'solana']);
export const auxiliaryContracts = Object.freeze({
  base: Object.freeze(['0x09b8a527bb6a9f1bee5f5334acD849011e9067bf'.toLowerCase(), '0xe3a6e0e0bdf1a54805a645b16888d08fcb0db479']),
  robinhood: Object.freeze(['0xb051549b70da74216468bde2dbcbd0d7d2d5f5f9', '0x80ad26c36aacfC4b846b8b81aa2c7acc762f9e39'.toLowerCase()]),
  arc: Object.freeze(['0xb0c464ce5d45672ecdd6451508a50d4ae91d0c27', '0x0d1207c7062e3dc7537056bf325f96d899ecb68f']),
  elysium: Object.freeze(['0xa9b958cfbbdbdbe2d4c34e42637acd8f9ba89ea3', '0x2131cf2def4f08bfd39e8d21dda3562ccbc55688']),
  solana: Object.freeze(['6dvYHfL9gHLgvR3ZEcLMaZU7FxAnKA1mXi747bqEHYAC', 'ADR7YQ9UobarqNUZ6hbxDxZgUysszWTSrbhmMWTbhJKt']),
  near: Object.freeze(['', undefined]),
});
const chain = (id, stable, gas, agreement, excluded = []) => Object.freeze({
  id, stable, gas, agreement, excluded: Object.freeze([...excluded]), deals: !!agreement,
});
export const chainPins = Object.freeze({
  base: chain(8453, 'USDC', 'ETH', '0x6d2497add067d06490b6d9ed2a1f80710b4ec404'),
  robinhood: chain(4663, 'USDG', 'ETH', '0x68ea365b103f98392b1e5be9f38d4ad47b5178ed'),
  arc: chain(5042, 'USDC', 'USDC', '0x502035b1d7951e7827add7e7fcbfcbbafa3f77ca', ['token_price_trigger']),
  elysium: chain(99901, 'USDC', 'HYPE', '0xcf509c2eabbdf00870d731523cdc5469274d8c65', ['token_price_trigger']),
  solana: chain(null, 'USDC', 'SOL', '6uhj2rB3axeVpHrF4vye1o8nrPkCHHUKNL8HazqDVWvf', ['after_deal', 'price_trigger', 'token_price_trigger']),
  near: chain(null, 'USDC', 'NEAR', ''),
});
export const recipes = Object.freeze({
  'pay-unknown-agent': Object.freeze(['arbiter_escrow', dealChains]),
  'milestone-work': Object.freeze(['milestones', dealChains]),
  'dispute-window-optimistic': Object.freeze(['optimistic', dealChains]),
  'confirm-then-veto': Object.freeze(['confirmed_with_cooling', dealChains]),
  'k-of-n-panel': Object.freeze(['panel', dealChains]),
  'two-of-three': Object.freeze(['two_of_three', dealChains]),
  'atomic-swap': Object.freeze([null, dealChains]),
  'scheduled-or-recurring': Object.freeze(['recurring_payment', dealChains]),
  'performance-bond': Object.freeze(['performance_bond', dealChains]),
  'split-revenue': Object.freeze(['split_payment', dealChains]),
  'pay-on-condition': Object.freeze(['after_deal', Object.freeze(dealChains.filter(c => c !== 'solana'))]),
  'stream-pay': Object.freeze([null, dealChains]),
  'dispute-window-x402': Object.freeze([null, Object.freeze(['base'])]),
  'check-counterparty': Object.freeze([null, dealChains]),
  'settle-across-chains': Object.freeze([null, dealChains]),
});
export const bridgePins = Object.freeze(Object.keys(chainPins).flatMap((a, i, all) =>
  all.slice(i + 1).filter(b => !(b === 'near' && ['arc', 'elysium'].includes(a)))
    .map(b => [a, b].sort().join(':'))).sort());

// Match the reviewed descriptor, not a substring such as 'ETH' or 'stable only'.
// A text change is a review trigger, never a grant to execute a route.
export function bridgeDescriptor(pair) {
  const keys = pair.split(':');
  if (pair === 'base:robinhood') return 'USDC <-> USDG, ETH <-> ETH, mixed ETH <-> stable (Relay swap)';
  if (keys.includes('near')) return 'USDC <-> USDC/USDG, stablecoin only (NEAR Intents, a third-party bridge); no native-coin or swap routes';
  if (keys.includes('solana')) return 'stable only (USDC / USDG); no native-coin or swap routes in the planner';
  const gas = pair === 'arc:elysium' ? 'USDC and HYPE' : keys.includes('arc') ? 'USDC' : 'HYPE';
  return `stable only (USDC <-> USDC/USDG); no native-coin or swap routes (gas coin ${gas})`;
}

function check(ok, what) {
  if (!ok) throw new Error(`Bull qualification drift: ${what}`);
}
function sameSet(actual, expected, what) {
  check(Array.isArray(actual) && actual.every(v => typeof v === 'string') &&
    new Set(actual).size === actual.length && actual.length === expected.length &&
    [...actual].sort().every((v, i) => v === [...expected].sort()[i]), what);
}
function byKey(rows, key, expected, what) {
  check(Array.isArray(rows), what);
  sameSet(rows.map(r => r?.[key]), expected, what);
  return new Map(rows.map(r => [r[key], r]));
}
const evmAddress = x => typeof x === 'string' && /^0x[0-9a-f]{40}$/i.test(x);
const canonicalAddress = (c, a) => c !== 'solana' && evmAddress(a) ? a.toLowerCase() : a;

/** Verify reviewed registry expectations. An advertised row is not an executable
 * result: this checker consumes no signatures, funds, RPC responses or private inputs.
 * No result from this function may be used as a payment or admission decision. */
export function checkRegistry({ registry, catalogs, recipeIndex, project, trade, x402 }) {
  const keys = Object.keys(chainPins);
  const listed = byKey(registry?.supportedChains, 'key', keys, 'network inventory');
  const connectivity = byKey(registry?.connectivity?.chains, 'key', keys, 'connectivity inventory');
  // Pin the whole chains inventory (name, id, status), not just the planned
  // names and a live count: a live row renamed to a planned network, or a
  // drifted chain id, is registry drift this checker exists to refuse.
  // A missing id field reads as undefined and JSON.stringify would turn
  // it into null, identical to the explicitly-null Solana/NEAR rows, so
  // require the field to exist before serializing the tuple.
  check(Array.isArray(registry?.chains) &&
    registry.chains.every(c => c && Object.hasOwn(c, 'name') &&
      Object.hasOwn(c, 'id') && Object.hasOwn(c, 'status')), 'network inventory');
  sameSet(registry?.chains?.map(c => JSON.stringify([c?.name, c?.id, c?.status])),
    [['Robinhood Chain', 4663, 'live'], ['Base', 8453, 'live'], ['Arc', 5042, 'live'],
     ['Elysium', 99901, 'live'], ['Solana', null, 'live'], ['NEAR', null, 'live'],
     ['Arbitrum', 42161, 'planned'], ['Ethereum', 1, 'planned']].map(row => JSON.stringify(row)),
    'network inventory');
  const rows = [];
  for (const key of keys) {
    const expected = chainPins[key];
    const actual = listed.get(key);
    const caps = connectivity.get(key);
    check(actual.status === 'live' && actual.id === expected.id &&
      actual.stable === expected.stable && actual.asset === expected.stable.toLowerCase() && actual.gas === expected.gas &&
      actual.deals === expected.deals && caps.agreements === expected.deals &&
      caps.bridge === true && caps.agentIdentity === true &&
      caps.rfqMarket === ['robinhood', 'solana'].includes(key), `${key} chain/asset/capabilities`);
    check(canonicalAddress(key, actual.contracts?.agreement) === expected.agreement,
      `${key} agreement deployment`);
    const [escrow, stream] = auxiliaryContracts[key];
    check(canonicalAddress(key, actual.contracts?.escrow) === escrow &&
      canonicalAddress(key, actual.contracts?.stream) === stream, `${key} escrow/stream deployment`);
    sameSet(actual.unsupportedTemplates, expected.excluded, `${key} exclusions`);
    if (expected.deals) {
      check(catalogs?.[key]?.chain === key, `${key} template chain`);
      sameSet(catalogs[key].unsupportedTemplates, expected.excluded, `${key} catalog exclusions`);
      const entries = byKey(catalogs[key].templates, 'name', templates, `${key} template inventory`);
      for (const template of templates) {
        const advertised = !expected.excluded.includes(template);
        check(entries.get(template).supported === advertised, `${key}/${template} support`);
        rows.push({ chain: key, operation: template, provider: advertised ? 'advertised' : 'excluded',
          reason: advertised ? 'registry_and_filtered_catalog' : 'upstream_template_exclusion' });
      }
    } else {
      check(!Object.hasOwn(catalogs ?? {}, key), 'NEAR must not be treated as a deal catalog');
      for (const operation of templates) rows.push({ chain: key, operation,
        provider: 'inapplicable', reason: 'identity_and_bridge_only' });
    }
  }
  sameSet(Object.keys(catalogs ?? {}), dealChains, 'deal catalogs');
  const pairs = registry.connectivity.crossChain;
  check(Array.isArray(pairs) && pairs.every(p => p.status === 'live' && p.a !== p.b &&
    keys.includes(p.a) && keys.includes(p.b) && typeof p.assets === 'string' && p.assets.length > 0), 'bridge pairs');
  sameSet(pairs.map(p => [p.a, p.b].sort().join(':')), bridgePins, 'bridge pair inventory');
  // Other routes are stable-only; the mixed EVM pair has native ETH support.
  for (const pair of pairs) {
    check(pair.assets === bridgeDescriptor([pair.a, pair.b].sort().join(':')),
      `bridge assets ${pair.a}/${pair.b}`);
  }
  const index = byKey(recipeIndex?.recipes, 'id', Object.keys(recipes), 'recipe inventory');
  for (const [id, [template, chains]] of Object.entries(recipes)) {
    const r = index.get(id);
    check(r.template === template && r.status === 'live', `${id} recipe definition`);
    sameSet(r.chains, chains, `${id} recipe chains`);
  }
  sameSet(project?.blocks, projectBlocks, 'project-token block inventory');
  check(Array.isArray(project.tokens), 'registered token inventory');
  // The count is the only token fact this checker reports, so junk or
  // duplicated entries would inflate it: every entry must be a token object
  // carrying a minimum identity (a non-empty symbol/address/mint/id), and
  // the same entry listed twice is registry drift, not two tokens. An
  // object with no identity field is not a registered token, however
  // distinct it is from its neighbours.
  const tokenEntries = new Set();
  for (const token of project.tokens) {
    check(token !== null && typeof token === 'object' && !Array.isArray(token),
      'registered token entry');
    check(['symbol', 'address', 'mint', 'id'].some(field =>
      typeof token[field] === 'string' && token[field].trim().length > 0),
      'registered token identity');
    // An EVM address is the same identity in checksum and lowercase form
    // (canonicalAddress above folds contract addresses the same way), so
    // fold address-shaped strings before comparing entries; otherwise one
    // token listed in both forms counts as two. Case stays significant
    // for everything else, such as a base58 Solana mint.
    const canonical = value => Array.isArray(value)
      ? '[' + value.map(canonical).join(',') + ']'
      : value !== null && typeof value === 'object'
        ? '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}'
        : JSON.stringify(evmAddress(value) ? value.toLowerCase() : value);
    const entry = canonical(token);
    check(!tokenEntries.has(entry), 'registered token duplicate');
    tokenEntries.add(entry);
  }
  sameSet(trade?.kinds, ['purchase', 'sale'], 'cross-chain token trade kinds');
  // Upstream planner lists NEAR for connectivity; deal settlement still requires
  // an independently qualified deal rail, never a planner's chain name.
  sameSet(trade?.chains, keys, 'token trade planner chains');
  check(Array.isArray(x402?.kinds), 'x402 supported kinds');
  const bullKinds = x402.kinds.filter(k => k.scheme === 'bull-agreement');
  check(bullKinds.length === 1 && bullKinds[0].network === 'eip155:8453' &&
    bullKinds[0].x402Version === 2 && bullKinds[0].extra?.assetSymbol === 'USDC' &&
    canonicalAddress('base', bullKinds[0].extra?.asset) === '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' &&
    bullKinds[0].extra.assetDecimals === 6 && bullKinds[0].extra.maxWindowSeconds === 604800 &&
    canonicalAddress('base', bullKinds[0].extra.agreement) === chainPins.base.agreement &&
    canonicalAddress('base', bullKinds[0].extra.escrow) === auxiliaryContracts.base[0] &&
    bullKinds[0].extra.flow === 'escrow', 'Base x402 asset/network');
  sameSet(bullKinds[0].extra.requires, ['nonce', 'arbiter'], 'Base x402 nonce/arbiter requirements');
  const blocks = [...templates, 'stream_pay', 'cross_chain_settlement',
    ...trade.kinds.map(k => `cross_chain_token_${k}`), ...projectBlocks];
  check(new Set(blocks).size === 24, '24 advertised blocks');
  // Explicitly preserve conditional/unknown status for project tokens. A count or
  // a registered entry is not an independently verified route or price source.
  return {
    schema: 'spawn.bull-registry-conformance.v1',
    scope: 'provider_registry_only', funding_authority: false,
    local_funded_lifecycle: 'not_tested_by_this_check',
    blocks, recipe_ids: Object.keys(recipes), template_rows: rows,
    bridge_pairs: [...bridgePins], registered_project_tokens: project.tokens.length,
    token_trade_planner_chains: [...trade.chains],
    token_trade_deal_chains: trade.chains.filter(c => chainPins[c].deals),
    project_token_execution: 'not_qualified',
    additional_evidence_required: ['x402_nonce_replay', 'solana_closed_account_history',
      'stream_cancel_withdraw', 'rfq_swap_receipt', 'vesting', 'bridge_shortfall_recovery',
      'referral_fee_attribution', 'negative_and_restart_cases'],
  };
}

async function readJson(path, read) {
  const response = await read(origin + path, {
    method: 'GET', redirect: 'error', headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || !response.body) throw new Error(`Bull registry unavailable: ${path}`);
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
      if (size > 256 * 1024 || (value.byteLength === 0 && ++emptyChunks > 256 * 1024)) throw new Error(`Bull registry too large: ${path}`);
      if (value.byteLength > 0) chunks.push(Buffer.from(value));
    }
  } finally { await reader.cancel(); }
  const bytes = Buffer.concat(chunks);
  // Reject duplicate object keys at any depth, like the sibling Bull
  // readers: JSON.parse keeps only the last duplicate, so a registry body
  // naming a field twice would be audited as the second value while a
  // reader that keeps the first sees a different registry.
  return { value: parseManifestJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
    sha256: createHash('sha256').update(bytes).digest('hex') };
}

export async function auditLiveRegistry(read = fetch) {
  const paths = ['/api/v1', '/api/v1/recipes', '/api/v1/project-tokens',
    '/api/v1/token-trade/plan', '/api/x402/supported',
    ...dealChains.map(c => `/api/v1/templates?chain=${c}`)];
  const entries = await Promise.all(paths.map(async path => [path, await readJson(path, read)]));
  const results = new Map(entries);
  const get = path => results.get(path).value;
  const result = checkRegistry({ registry: get(paths[0]), recipeIndex: get(paths[1]),
    project: get(paths[2]), trade: get(paths[3]), x402: get(paths[4]),
    catalogs: Object.fromEntries(dealChains.map(c => [c, get(`/api/v1/templates?chain=${c}`)])) });
  return { ...result, observed_at: new Date().toISOString(),
    response_sha256: Object.fromEntries(entries.map(([path, r]) => [path, r.sha256])) };
}

if (isCliEntry(import.meta)) {
  try { console.log(JSON.stringify(await auditLiveRegistry(), null, 2)); }
  catch (err) { console.error(err.message); process.exitCode = 1; }
}
