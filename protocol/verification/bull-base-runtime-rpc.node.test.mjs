import { test } from 'node:test';
import assert from 'node:assert/strict';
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
  await assert.rejects(run(fixture(({side,count,req})=>side==='b'&&req.method==='eth_getBlockByNumber'&&req.params[0]==='finalized'&&count===2?header('0x0f'):undefined)), /INVALID_HEADER|FINALITY_REGRESSED/);
});
test('error response, wrong response id and oversized body are rejected without leaking response text', async () => {
  for (const response of [new Response('secret', {status:429}),new Response(JSON.stringify({jsonrpc:'2.0',id:999,result:'secret'})),new Response(JSON.stringify({jsonrpc:'2.0',id:1,error:{code:-32601,message:'secret'}})),new Response('s'.repeat(131073))]) {
    await assert.rejects(run(fixture(({side,req})=>side==='a'&&req.method==='eth_chainId'?response:undefined)), err=>/RPC_/.test(err.message)&&!err.message.includes('secret'));
  }
});
test('same host and unsafe URL fail before dispatch', async () => {
  for (const bad of [['https://a.example/1','https://a.example/2'],['https://a.example','https://a.example.'],['http://a.example','https://b.example'],['https://user:secret@a.example','https://b.example']]) {
    await assert.rejects(observeRuntime({endpoints:bad,expectedRuntime:code,fetchImpl:()=>assert.fail('unexpected network')}),/ENDPOINT/);
  }
});
