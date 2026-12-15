import {describe,expect,it} from 'vitest';
import type {Connection} from '@solana/web3.js';
import {createSolanaRpcAdapters} from '../src/rpc.js';

const adapters=()=>createSolanaRpcAdapters({
  getAccountInfo:async()=>({executable:true}),
  getAccountInfoAndContext:async()=>({context:{slot:51},value:null}),
} as unknown as Connection);

describe('RPC adapter public-key arguments',()=>{
  it('refuses a malformed program address as a typed LaunchError',async()=>{
    await expect(adapters().launch.getProgramAccount('not a public key!')).rejects.toMatchObject({code:'INVALID_PUBLIC_KEY'});
  });
  it('refuses a malformed account address as a typed LaunchError',async()=>{
    await expect(adapters().receipt.getAccount('not a public key!',0)).rejects.toMatchObject({code:'INVALID_PUBLIC_KEY'});
  });
  it('refuses non-string addresses the PublicKey constructor would coerce',async()=>{
    await expect(adapters().launch.getProgramAccount(123 as unknown as string)).rejects.toMatchObject({code:'INVALID_PUBLIC_KEY'});
    await expect(adapters().receipt.getAccount(new Uint8Array(32) as unknown as string,0)).rejects.toMatchObject({code:'INVALID_PUBLIC_KEY'});
  });
  it('still reads a well-formed address',async()=>{
    await expect(adapters().launch.getProgramAccount('11111111111111111111111111111111')).resolves.toEqual({executable:true});
    await expect(adapters().receipt.getAccount('11111111111111111111111111111111',0)).resolves.toBeNull();
  });
});
