import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { auditLiveRegistry, checkRegistry, chainPins, bridgePins, bridgeDescriptor, auxiliaryContracts, templates, recipes, projectBlocks } from './registry-conformance.mjs';

// Synthetic registry shaped from the reviewed public pin; not a live receipt.
const deals = Object.keys(chainPins).filter(c => chainPins[c].deals);
function fixture() {
  return {
    registry: {
      chains: [{ name: 'Robinhood Chain', id: 4663, status: 'live' },
        { name: 'Base', id: 8453, status: 'live' }, { name: 'Arc', id: 5042, status: 'live' },
        { name: 'Elysium', id: 99901, status: 'live' }, { name: 'Solana', id: null, status: 'live' },
        { name: 'NEAR', id: null, status: 'live' },
        { name: 'Arbitrum', id: 42161, status: 'planned' }, { name: 'Ethereum', id: 1, status: 'planned' }],
      supportedChains: Object.entries(chainPins).map(([key, c]) => ({
        key, id: c.id, status: 'live', stable: c.stable, asset: c.stable.toLowerCase(), gas: c.gas, deals: c.deals,
        contracts: { agreement: c.agreement, escrow: auxiliaryContracts[key][0], stream: auxiliaryContracts[key][1] }, unsupportedTemplates: [...c.excluded],
      })),
      connectivity: {
        chains: Object.entries(chainPins).map(([key, c]) => ({ key, agreements: c.deals,
          bridge: true, agentIdentity: true, rfqMarket: ['robinhood', 'solana'].includes(key) })),
        crossChain: bridgePins.map(pair => { const [a, b] = pair.split(':');
          return { a, b, status: 'live', assets: bridgeDescriptor(pair) }; }),
      },
    },
    catalogs: Object.fromEntries(deals.map(chain => [chain, { chain,
      unsupportedTemplates: [...chainPins[chain].excluded],
      templates: templates.map(name => ({ name, supported: !chainPins[chain].excluded.includes(name) })) }])),
    recipeIndex: { recipes: Object.entries(recipes).map(([id, [template, chains]]) => ({ id, template,
      status: 'live', chains: [...chains] })) },
    project: { blocks: [...projectBlocks], tokens: [] },
    trade: { kinds: ['purchase', 'sale'], chains: Object.keys(chainPins) },
    x402: { kinds: [{ scheme: 'bull-agreement', network: 'eip155:8453', x402Version: 2,
      extra: { assetSymbol: 'USDC', asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', assetDecimals: 6, maxWindowSeconds: 604800, agreement: chainPins.base.agreement, escrow: auxiliaryContracts.base[0], flow: 'escrow', requires: ['nonce', 'arbiter'] } }] },
  };
}

test('inventory is exhaustive for 24 blocks, 15 recipes, 13 bridge pairs and 90 template/network rows', () => {
  const result = checkRegistry(fixture());
  assert.equal(result.blocks.length, 24);
  assert.equal(result.recipe_ids.length, 15);
  assert.equal(result.bridge_pairs.length, 13);
  assert.equal(result.template_rows.length, 90);
  assert.equal(result.template_rows.filter(r => r.provider === 'advertised').length, 70);
  assert.equal(result.template_rows.filter(r => r.provider === 'excluded').length, 5);
  assert.equal(result.template_rows.filter(r => r.provider === 'inapplicable').length, 15);
  assert.ok(result.token_trade_planner_chains.includes('near'));
  assert.ok(!result.token_trade_deal_chains.includes('near'));
  assert.equal(result.funding_authority, false);
  assert.equal(result.local_funded_lifecycle, 'not_tested_by_this_check');
});

test('a new registered token is not an executable token-family payment', () => {
  const f = fixture(); f.project.tokens.push({ symbol: 'FIXTURE' });
  assert.equal(checkRegistry(f).project_token_execution, 'not_qualified');
});

test('junk or duplicated registered-token entries do not inflate the count', () => {
  for (const tokens of [[null], ['FIXTURE'], [[]], [{}], [{}, { note: 'x' }], [{ symbol: '' }], [{ symbol: '  ' }], [{ symbol: 'FIXTURE' }, { symbol: 'FIXTURE' }]]) {
    const f = fixture(); f.project.tokens = tokens;
    assert.throws(() => checkRegistry(f), /registered token/, JSON.stringify(tokens));
  }
  const f = fixture();
  f.project.tokens = [{ symbol: 'A' }, { symbol: 'B' }];
  assert.equal(checkRegistry(f).registered_project_tokens, 2);
});

test('the same EVM token address in checksum and lowercase form is one token, not two', () => {
  const checksummed = '0x' + 'Ab'.repeat(20);
  const f = fixture();
  f.project.tokens = [
    { symbol: 'FIXTURE', address: checksummed },
    { symbol: 'FIXTURE', address: checksummed.toLowerCase() },
  ];
  assert.throws(() => checkRegistry(f), /registered token duplicate/);
  // The same address on two chains is two tokens, and a Solana mint is
  // base58, so its case is significant and must not be folded.
  const g = fixture();
  g.project.tokens = [
    { chain: 'base', address: checksummed },
    { chain: 'arc', address: checksummed.toLowerCase() },
    { mint: 'AbC' },
    { mint: 'aBc' },
  ];
  assert.equal(checkRegistry(g).registered_project_tokens, 4);
});

for (const [label, mutate] of [
  ['changed agreement contract', f => { f.registry.supportedChains[0].contracts.agreement = '0x' + '11'.repeat(20); }],
  ['Arc pay/gas substitution', f => { f.registry.supportedChains.find(c => c.key === 'arc').stable = 'USDG'; }],
  ['NEAR incorrectly enabled', f => { f.registry.connectivity.chains.find(c => c.key === 'near').agreements = true; }],
  ['duplicate chain', f => { f.registry.supportedChains.push(f.registry.supportedChains[0]); }],
  ['duplicate live network name', f => { f.registry.chains[1].name = f.registry.chains[0].name; }],
  ['live network renamed to a planned network', f => { f.registry.chains.find(c => c.name === 'Base').name = 'Ethereum'; }],
  ['live network id drift', f => { f.registry.chains.find(c => c.name === 'Base').id = 1; }],
  ['planned network id drift', f => { f.registry.chains.find(c => c.name === 'Ethereum').id = 999; }],
  // Missing id must not serialize as the explicitly-null Solana row.
  ['missing Solana id field', f => { delete f.registry.chains.find(c => c.name === 'Solana').id; }],
  ['new deal chain', f => { f.registry.supportedChains.push({ key: 'ethereum', status: 'live' }); }],
  ['Solana case-sensitive program change', f => { f.registry.supportedChains.find(c => c.key === 'solana').contracts.agreement = chainPins.solana.agreement.toLowerCase(); }],
  ['missing template', f => { f.catalogs.base.templates.pop(); }],
  ['duplicate template', f => { f.catalogs.base.templates.push(f.catalogs.base.templates[0]); }],
  ['unsupported Solana template marked enabled', f => { f.catalogs.solana.templates.find(t => t.name === 'after_deal').supported = true; }],
  ['wrong chain catalog', f => { f.catalogs.base.chain = 'arc'; }],
  ['NEAR deal catalog', f => { f.catalogs.near = { chain: 'near', templates: [] }; }],
  ['bridge duplicate', f => { f.registry.connectivity.crossChain.push(f.registry.connectivity.crossChain[0]); }],
  ['native gas bridge on Arc', f => { f.registry.connectivity.crossChain.find(p => p.a === 'arc').assets = 'ETH only'; }],
  ['unsupported recipe chain', f => { f.recipeIndex.recipes.find(r => r.id === 'dispute-window-x402').chains.push('solana'); }],
  ['missing project-token block', f => { f.project.blocks.pop(); }],
  ['wrong x402 network', f => { f.x402.kinds[0].network = 'eip155:4663'; }],
  ['wrong x402 decimals', f => { f.x402.kinds[0].extra.assetDecimals = 18; }],
  ['token trade planner loses NEAR', f => { f.trade.chains = f.trade.chains.filter(c => c !== 'near'); }],
  ['changed stream deployment', f => { f.registry.supportedChains[0].contracts.stream = '0x' + '22'.repeat(20); }],
  ['changed escrow deployment', f => { f.registry.supportedChains[0].contracts.escrow = '0x' + '22'.repeat(20); }],
  ['catalog exclusion drift', f => { f.catalogs.solana.unsupportedTemplates.pop(); }],
  ['mixed bridge loses stable route', f => { f.registry.connectivity.crossChain.find(p => [p.a,p.b].sort().join(':') === 'base:robinhood').assets = 'ETH only'; }],
  ['x402 omits nonce', f => { f.x402.kinds[0].extra.requires = ['arbiter']; }],
  ['x402 changes window', f => { f.x402.kinds[0].extra.maxWindowSeconds++; }],
  ['x402 changes agreement', f => { f.x402.kinds[0].extra.agreement = '0x' + '33'.repeat(20); }],
]) test('rejects ' + label, () => {
  const f = fixture(); mutate(f);
  assert.throws(() => checkRegistry(f), /Bull qualification drift/);
});

function reader(f, calls) {
  return async (url, opts) => {
    calls.push(url);
    assert.equal(opts.method, 'GET');
    assert.equal(opts.redirect, 'error');
    assert.deepEqual(opts.headers, { accept: 'application/json' });
    assert.equal(opts.body, undefined);
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'https://www.bull.family');
    const values = { '/api/v1': f.registry, '/api/v1/recipes': f.recipeIndex,
      '/api/v1/project-tokens': f.project, '/api/v1/token-trade/plan': f.trade,
      '/api/x402/supported': f.x402 };
    if (parsed.pathname === '/api/v1/templates') return Response.json(f.catalogs[parsed.searchParams.get('chain')]);
    assert.ok(parsed.pathname in values);
    return Response.json(values[parsed.pathname]);
  };
}

test('GET-only probe retains ten response digests, repeat read remains non-authoritative', async () => {
  const calls = [];
  const r = reader(fixture(), calls);
  const first = await auditLiveRegistry(r), second = await auditLiveRegistry(r);
  assert.equal(calls.length, 20);
  assert.equal(new Set(calls).size, 10);
  assert.equal(calls.some(url => url.includes('chain=near')), false);
  assert.equal(Object.keys(first.response_sha256).length, 10);
  assert.ok(Object.values(first.response_sha256).every(s => /^[a-f0-9]{64}$/.test(s)));
  assert.deepEqual(first.response_sha256, second.response_sha256);
  assert.equal(second.funding_authority, false);
});

test('upstream outage rejects instead of returning partial qualification', async () => {
  await assert.rejects(auditLiveRegistry(async () => new Response(null, { status: 503 })), /unavailable/);
});

test('oversized responses are refused', async () => {
  await assert.rejects(auditLiveRegistry(async () => new Response('x'.repeat(256 * 1024 + 1))), /too large/);
});

test('a body of unbounded empty chunks is refused, not buffered forever', async () => {
  const empty = () => new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < 256 * 1024 + 1; i++) controller.enqueue(new Uint8Array());
      controller.close();
    },
  }));
  await assert.rejects(auditLiveRegistry(empty), /too large/);
});

test('a registry response with duplicate object keys is refused', async () => {
  // JSON.parse keeps only the last duplicate, so a registry body naming a
  // field twice would be audited as the second value while a reader that
  // keeps the first sees a different registry than the one qualified here.
  await assert.rejects(
    auditLiveRegistry(async () => new Response('{"chains":[],"chains":[]}')),
    /duplicate key "chains"/,
  );
});


test('the reviewed registry pins cannot be rewritten through their exports', () => {
  for (const pin of [chainPins, chainPins.base, chainPins.base.excluded,
    auxiliaryContracts, auxiliaryContracts.base, recipes,
    recipes['pay-unknown-agent'], recipes['pay-unknown-agent'][1],
    recipes['pay-on-condition'][1], recipes['dispute-window-x402'][1]]) {
    assert.equal(Object.isFrozen(pin), true);
  }
  assert.throws(() => chainPins.base.excluded.push('arbiter_escrow'), TypeError);
  assert.throws(() => { auxiliaryContracts.base[0] = '0x0000000000000000000000000000000000000001'; }, TypeError);
  assert.throws(() => recipes['pay-unknown-agent'][1].push('near'), TypeError);
  assert.throws(() => { chainPins.base.agreement = '0x0000000000000000000000000000000000000002'; }, TypeError);
  assert.deepEqual(chainPins.base.excluded, []);
  assert.deepEqual(recipes['pay-unknown-agent'][1], ['base', 'robinhood', 'arc', 'elysium', 'solana']);
});

test('direct and self-preloaded registry commands run once; inline imports remain imports', () => {
  const target = new URL('./registry-conformance.mjs', import.meta.url);
  // The CLI is exercised with a local throwing fetch. This test must never
  // depend on a live registry or send an external request.
  const stub = 'data:text/javascript,' + encodeURIComponent('globalThis.fetch = async () => { throw Error("LOCAL_FETCH_STUB"); };');
  for (const preload of [[], ['--import', target.href]]) {
    const result = spawnSync(process.execPath, ['--import', stub, ...preload, fileURLToPath(target)], { encoding: 'utf8' });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.match(/LOCAL_FETCH_STUB/g)?.length, 1, result.stderr);
  }
  const imported = spawnSync(process.execPath, ['--import', stub, '--input-type=module', '-e',
    `const m = await import(${JSON.stringify(target.href)}); process.stdout.write(typeof m.checkRegistry);`, fileURLToPath(target)], { encoding: 'utf8' });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, 'function');
  assert.equal(imported.stderr, '');
});
