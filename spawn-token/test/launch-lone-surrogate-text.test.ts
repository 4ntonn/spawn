import { describe,expect,it,vi } from 'vitest';
import { Keypair,PublicKey,Transaction,type AccountInfo } from '@solana/web3.js';
import { BorshAccountsCoder,type Idl,BN } from '@coral-xyz/anchor';
import { MintLayout,TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { pumpIdl,bondingCurvePda,PUMP_PROGRAM_ID } from '@pump-fun/pump-sdk';
import bs58 from 'bs58';
import { prepareLaunch,validatePreparedLaunch } from '../src/launch.js';
import { validatePublicMetadata } from '../src/metadata.js';
import { verifyLaunchReceipt } from '../src/receipt.js';
import type { LaunchInput,PreparedLaunch,ReceiptRpc } from '../src/types.js';
import { input,rpc,clock } from './fixtures.js';

// The SDK encodes name, symbol and uri with UTF-8, which writes a lone surrogate
// as U+FFFD. The receipt verifier then decodes a different string from the chain.
const lone:[keyof LaunchInput,string,string][]=[
 ['name','SPAWN \ud800','INVALID_NAME'],
 ['name','\udc00SPAWN','INVALID_NAME'],
 ['symbol','SP\ud83d','INVALID_SYMBOL'],
 ['metadata_uri','https://assets.example.org/\udfff.json','INVALID_URL'],
];
const wallet=Keypair.fromSeed(new Uint8Array(32).fill(17)),mint=Keypair.fromSeed(new Uint8Array(32).fill(19));
const keys={wallet_public_key:wallet.publicKey.toBase58(),mint_address:mint.publicKey.toBase58()};
const account=(data:Buffer,owner:PublicKey):AccountInfo<Buffer>=>({data,owner,executable:false,lamports:2000000,rentEpoch:0});

async function finalizedReceipt(launch:PreparedLaunch) {
 const tx=Transaction.from(Buffer.from(launch.unsigned_transaction_base64,'base64'));tx.partialSign(wallet,mint);
 const signature=bs58.encode(tx.signature!);
 const mintData=Buffer.alloc(166);MintLayout.encode({mintAuthorityOption:0,mintAuthority:PublicKey.default,supply:1000000000000000n,decimals:6,isInitialized:true,freezeAuthorityOption:0,freezeAuthority:PublicKey.default},mintData);mintData[165]=1;
 const fields=(pumpIdl.types.find(t=>t.name==='BondingCurve')!.type as any).fields;
 const curveRecord:Record<string,unknown>=Object.fromEntries(fields.map((f:any)=>[f.name,f.type==='bool'?false:f.type==='pubkey'?PublicKey.default:new BN(0)]));curveRecord.creator=wallet.publicKey;
 const curveData=await new BorshAccountsCoder(pumpIdl as Idl).encode('BondingCurve',curveRecord);
 const curve=bondingCurvePda(mint.publicKey).toBase58();
 const provider:ReceiptRpc={getGenesisHash:async()=>launch.expected_genesis_hash,getSignatureStatus:async()=>({confirmation_status:'finalized',err:null,slot:123}),getTransaction:async()=>({message_base64:launch.unsigned_message_base64,signatures:tx.signatures.map(s=>bs58.encode(s.signature!)),meta_err:null,slot:123}),getAccount:async address=>address===launch.mint_address?account(mintData,TOKEN_2022_PROGRAM_ID):address===curve?account(curveData,PUMP_PROGRAM_ID):null};
 return verifyLaunchReceipt(launch,signature,provider,clock);
}

describe('launch text must survive UTF-8 encoding into the creation transaction',()=>{
 it.each(lone)('prepareLaunch refuses a lone surrogate in %s before any RPC read',async(field,value,code)=>{
  const getGenesisHash=vi.fn(async()=>input.expected_genesis_hash);
  await expect(prepareLaunch({...input,[field]:value},rpc({getGenesisHash}),clock)).rejects.toMatchObject({name:'LaunchError',code});
  expect(getGenesisHash).not.toHaveBeenCalled();
 });

 it.each(lone)('validatePreparedLaunch refuses a lone surrogate in %s',async(field,value,code)=>{
  const launch=await prepareLaunch(input,rpc(),clock);
  await expect(validatePreparedLaunch({...launch,[field]:value})).rejects.toMatchObject({name:'LaunchError',code});
 });

 it.each([['name','INVALID_NAME'],['symbol','INVALID_SYMBOL'],['description','INVALID_DESCRIPTION']] as const)('validatePublicMetadata refuses a lone surrogate in %s',(field,code)=>{
  const metadata={name:'SPAWN Archivist',symbol:'SPWN',description:'Fictional archivist',image:'https://assets.example.org/image.png',showName:true,createdOn:'https://spawn.example.org'};
  expect(()=>validatePublicMetadata({...metadata,[field]:'SP\ud800'})).toThrow(expect.objectContaining({name:'LaunchError',code}));
 });

 it('still prepares and verifies well-formed non-ASCII text, including astral and combining characters',async()=>{
  const launch=await prepareLaunch({...input,...keys,name:'SPAWN \u{1F680} é',symbol:'\u{1F680}'},rpc(),clock);
  await expect(validatePreparedLaunch(launch)).resolves.toBeUndefined();
  expect((await finalizedReceipt(launch)).status).toBe('finalized');
 });
});
