import { describe,expect,it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import { prepareLaunch } from '../src/launch.js';
import { createWalletBridge } from '../src/wallet.js';
import type { LaunchRpc, WalletAdapter, ClientMintSigner, SimulationQuote } from '../src/types.js';
import { input,clock,rpc } from './fixtures.js';
// Deliberately public synthetic fixture keys; fake network, no network calls.
const fixtureWallet=Keypair.fromSeed(new Uint8Array(32).fill(17));
const fixtureMint=Keypair.fromSeed(new Uint8Array(32).fill(19));

describe('wallet freshness reads the simulation the way prepareLaunch reads it',()=>{
 it.each([null,undefined])('refuses an %s simulation with a LaunchError before any signer runs',async(simulation)=>{
  const launch=await prepareLaunch({...input,wallet_public_key:fixtureWallet.publicKey.toBase58(),mint_address:fixtureMint.publicKey.toBase58()},rpc(),clock);
  const events:string[]=[];
  const wallet:WalletAdapter={public_key:launch.wallet_public_key,supported_networks:['devnet'],signTransaction:async tx=>{events.push('wallet_signature');tx.partialSign(fixtureWallet);return tx;}};
  const mint_signer:ClientMintSigner={public_key:launch.mint_address,partialSign:async tx=>{events.push('mint_signature');tx.partialSign(fixtureMint);return tx;}};
  const freshRpc:LaunchRpc=rpc({simulateAndQuote:async()=>simulation as unknown as SimulationQuote});
  await expect(prepareLaunch({...input,wallet_public_key:launch.wallet_public_key,mint_address:launch.mint_address},freshRpc,clock)).rejects.toMatchObject({name:'LaunchError',code:'SIMULATION_FAILED'});
  const bridge=createWalletBridge(wallet,freshRpc,clock);
  await expect(bridge.executeReviewedLaunch({launch,approval:{intent_id:launch.intent_id,message_hash:launch.message_hash,user_approved:true},mint_signer,
   recordSigned:async()=>{events.push('record');},submitSigned:async s=>{events.push('submit');return s.signature;}})).rejects.toMatchObject({name:'LaunchError',code:'STALE_QUOTE_RENT_OR_SIMULATION'});
  expect(events).toEqual([]);
 });
});
