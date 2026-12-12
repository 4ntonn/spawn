import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import vm from 'node:vm'

// Run the two published command handlers and their JSON formatter. Replace all
// provider, credential, challenge and local wallet dependencies with fixtures.
const archive = readFileSync(process.argv[2])
const hash = createHash('sha512').update(archive).digest('base64')
const version = new Map([
  ['lwd1z59uk4K7i8wKFt1iOvIkxHbwzZyeAErgs+HjBlYLI9vCXRE5pEmsgtRuKHmG7nUv8djWgh8gwh0y6xBl9Q==', '1.4.0'],
  ['c8HIk/P9HRb0lscwKndapioJHgPh6IU5YxN+mTWHEwQLQchAKRsIMHaDtr6NiBkZkoXIIZeJnNodo5QjvV0mkA==', '1.5.0'],
]).get(hash)
assert.ok(version, 'Archive does not match a pinned Circle CLI release')
const map = JSON.parse(execFileSync('tar', ['-xOzf', '-', 'package/dist/index.js.map'], {
  input: archive, maxBuffer: 48 * 1024 * 1024,
}))
let stdout = ''
const context = vm.createContext({
  process: { stdout: { write(chunk) { stdout += chunk } }, stderr: { isTTY: false } },
})
const fixture = {
  address: '0x0000000000000000000000000000000000000001',
  blockchain: 'BASE-SEPOLIA',
  createDate: '2026-01-01T00:00:00Z',
}
let row
let filters
let createKey
class FixtureClient {
  getUser() { return { pinStatus: 'ENABLED' } }
  createWallet(_token, chains, accountType, key) {
    assert.deepEqual([...chains], [fixture.blockchain])
    assert.equal(accountType, 'SCA')
    assert.equal(key, createKey)
    return { challengeId: 'fixture-only', idempotencyKey: key }
  }
  listWallets(_token, query) {
    filters.push({ ...query })
    return [row]
  }
}
const flag = (args, name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined
const unused = () => assert.fail('unexpected fixture call')
const fixtures = {
  '../../chain-map.js': { getWalletChains: () => [fixture.blockchain], getChainFamily: unused, isTestnet: unused },
  '../../circle-http-client.js': { CircleHttpClient: FixtureClient, CircleApiError: Error },
  '../../config.js': { getProxyUrl: () => 'fixture-only' },
  '../../local/wallet.js': { pickAddress: unused },
  '../../session.js': { loadAgentEnv: () => ({ userToken: 'fixture-only' }) },
  '../../table.js': { formatTable: unused },
  '../helpers.js': {
    readFlagValue: flag, parseWalletType: (type) => type,
    requireChainFlag: (args) => flag(args, '--chain'), loginCommandForChain: unused,
  },
  './helpers.js': { runChallengeCycle: () => ['fixture-only'] },
}
function published(path) {
  const index = map.sources.indexOf('../src/' + path)
  assert.notEqual(index, -1, path)
  return new vm.SourceTextModule(stripTypeScriptTypes(map.sourcesContent[index], { mode: 'transform' }), { context, identifier: path })
}
const formatter = published('output.ts')
async function link(id) {
  if (id === '../../output.js') return formatter
  assert.ok(Object.hasOwn(fixtures, id), id)
  const exports = fixtures[id]
  return new vm.SyntheticModule(Object.keys(exports), function () {
    for (const [name, value] of Object.entries(exports)) this.setExport(name, value)
  }, { context, identifier: id })
}
const create = published('commands/wallet/create.ts')
const list = published('commands/wallet/list.ts')
for (const command of [create, list]) {
  await command.link(link)
  await command.evaluate()
}
const output = { data: { wallets: [{ type: 'agent', ...fixture }] } }
for (const suffix of ['1', '2']) {
  createKey = '00000000-0000-4000-8000-00000000000' + suffix
  row = { ...fixture, id: 'wallet-' + suffix, walletSetId: 'set-' + suffix, userId: 'user-' + suffix, refId: createKey }
  filters = []
  stdout = ''
  await create.namespace.createWalletCommand(['--testnet', '--idempotency-key', createKey, '--output', 'json'])
  assert.deepEqual(filters, [{ refId: createKey }])
  assert.deepEqual(JSON.parse(stdout), output)
  stdout = ''
  await list.namespace.walletListCommand({}, ['--type', 'agent', '--chain', fixture.blockchain, '--output', 'json'])
  assert.deepEqual(filters[1], { blockchain: fixture.blockchain })
  assert.equal(filters.length, 2)
  assert.deepEqual(JSON.parse(stdout), output)
}
console.log(`Verified ${version}: two distinct synthetic provider records yield identical create and list JSON.`)
