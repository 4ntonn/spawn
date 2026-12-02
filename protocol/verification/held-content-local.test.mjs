// Offline cross-repository storage/transport fixture, not the native Creator host or Go API.
import assert from 'node:assert/strict';
import {createHash, createHmac} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {registerHooks} from 'node:module';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';

// Node's type stripping does not resolve the existing extensionless TS imports.
// Keep resolution local; do not replace package dependencies in this fixture.
registerHooks({resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('.') && context.parentURL?.startsWith('file:') && !/\.[a-z0-9]+$/i.test(specifier)) {
    const url = new URL(specifier + '.ts', context.parentURL);
    if (existsSync(fileURLToPath(url))) return nextResolve(url.href, context);
  }
  return nextResolve(specifier, context);
}});
const {hash} = await import('../spawn-backend/src/common.ts');
const {CreatorPipelineRecords} = await import('../spawn-backend/src/core/creator-pipeline-records.ts');
const {creatorBytesDigest, assertCreatorSourceHeader, boundedCreatorStream} = await import('../spawn-backend/src/core/creator-media-policy.ts');
const {PublisherClient} = await import('../spawn-backend/src/social/publisher-client.ts');
const {CentralLifecyclePublisher} = await import('../spawn-backend/src/social/lifecycle-publisher.ts');

const publisherRoot = process.env.SPAWN_LOCAL_PUBLISHER_ROOT;
if (!publisherRoot) throw Error('Set SPAWN_LOCAL_PUBLISHER_ROOT to the explicit local pinned Publisher checkout.');
const expected = {
  'database.ts':'32ceb2029dfcb12d2c262c0f89ecc0f95685eba7',
  'engineering-drafts.ts':'57fb93aed7d1dbd1b1c6f6efa914219bd8db0365',
  'backroom-activity.ts':'c2d3571519e20cebc550fda1db4611342856da2a',
  'jobs.ts':'ff8202488aef322f91c096d1e2c314e0fc1d5795',
};
for (const [file, pin] of Object.entries(expected)) {
  const bytes=readFileSync(resolve(publisherRoot,'cloudflare/src/native',file));
  assert.equal(createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex'),pin,`Publisher source changed: ${file}`);
}
const fromPublisher = file => import(pathToFileURL(resolve(publisherRoot,'cloudflare/src/native',file)).href);
const {NativeDatabase} = await fromPublisher('database.ts');
const {engineeringDraftHandlers} = await fromPublisher('engineering-drafts.ts');
const {backroomActivityHandlers} = await fromPublisher('backroom-activity.ts');
const {jobHandlers, backroomActivityClaimHandlers} = await fromPublisher('jobs.ts');
const key = Buffer.alloc(32,17); // synthetic fixture key only
const now=1_800_000_000_000;
const scope={owner_id:'fixture-owner',project_id:'fixture-project'};
const owner={sub:scope.owner_id,tenant_id:scope.project_id};
const room='fixture-room';
const base={origin:'https://publisher.invalid',hmacKey:key.toString('base64'),now:()=>now};
function verifyService(request) {
  const token=request.headers.get('Authorization')?.replace(/^Bearer /,'');
  const parts=token?.split('.') ?? [];
  if(parts.length!==3) return false;
  const [header,body,signature]=parts;
  if(createHmac('sha256',key).update(header+'.'+body).digest('base64url')!==signature) return false;
  const claims=JSON.parse(Buffer.from(body,'base64url'));
  return claims.iss==='spawn-lifecycle-service'&&claims.aud==='spawn-lifecycle-publisher'&&
    claims.tenant_id==='spawn-lifecycle-service'&&claims.sub==='spawn-lifecycle-consumer'&&
    claims.iat===now/1000&&claims.nbf===now/1000&&claims.exp===now/1000+120;
}
function storage(path) {
  const db=new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON');
  return {db,sql:{exec(query,...args){
    if(!args.length&&/^\s*CREATE TABLE/i.test(query)){db.exec(query);return [];}
    const stmt=db.prepare(query);
    if(/^\s*(SELECT|PRAGMA|WITH)\b/i.test(query)) return stmt.all(...args);
    stmt.run(...args);return [];
  }},transactionSync(fn){db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}};
}
const sha = bytes=>createHash('sha256').update(bytes).digest('hex');
const digest = s=>'sha256:'+sha(s);
const account={id:'fixture-account',owner,platform:'x',identity:{id:'42',username:'spawnbackrooms'},status:'active',token_version:1,encrypted_token:'synthetic-not-a-credential'};
const draftPath='/v1/lifecycle/backroom-activity/drafts';
const admissionPath='/v1/lifecycle/backroom-activity/admissions';

test('existing central service identity is distinct from owner scope and cannot escape lifecycle routes',async()=>{
  let calls=0;
  const binding={async fetch(request){calls++;return Response.json({}, {status:verifyService(request)?200:401});}};
  const client=new CentralLifecyclePublisher({...base,binding});
  const ordinary=new PublisherClient({...base,binding,issuer:'fixture-owner-issuer',audience:'fixture-owner-audience'});
  await assert.rejects(ordinary.request(scope,draftPath),e=>e.status===401);
  for(const path of ['/v1/posts','/v1/lifecycle/%2e%2e/posts','/v1/lifecycle/drafts/../events','/v1/lifecycle/\t../posts'])
    assert.throws(()=>client.request(path),/LIFECYCLE_SERVICE_ROUTE_INVALID/);
  assert.equal(calls,1);
  assert.equal((await client.request('/v1/lifecycle/receipts/sha256%3A'+'a'.repeat(64)+'?request_hash='+'b'.repeat(64))).status,200);
  assert.equal(calls,2);
});

test('real local MP4 bytes and retained review/output survive reopen and lost draft reply without release',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'spawn-held-media-'));
  let core,pub,records,publisher,session,sequence=0,calls=0,admissionCalls=0,lose=true,release=false;
  const openCore=()=>{core?.db.close();core=storage(join(dir,'creator.sqlite'));records=new CreatorPipelineRecords(core.sql,scope);};
  const openPub=()=>{pub?.db.close();pub=storage(join(dir,'publisher.sqlite'));publisher=new NativeDatabase(pub,{clock:()=>now});};
  t.after(()=>{core?.db.close();pub?.db.close();rmSync(dir,{recursive:true,force:true});});
  openCore();openPub();await publisher.migrate(true,true);session=publisher.beginSession(true);
  pub.transactionSync(()=>publisher.putAccount(account));
  const inputPath=join(dir,'input.mp4'),outputPath=join(dir,'held.mp4');
  // FFmpeg is a local fixture renderer, not the production Creator/GPU runner.
  execFileSync('ffmpeg',['-v','error','-y','-f','lavfi','-i','testsrc2=s=160x120:r=12:d=2','-c:v','libx264','-threads','1','-pix_fmt','yuv420p',inputPath],{timeout:30000});
  const input=readFileSync(inputPath),source={bytes:input.length,sha256:sha(input),mime_type:'video/mp4'};
  assert.equal(creatorBytesDigest(input),source.sha256);
  assert.equal(assertCreatorSourceHeader(input.subarray(0,4096),source).state,'verified');
  const definition={version:1,name:'Local fixture crop',preset_id:null,sources:[{source_id:'source',name:'Synthetic input',fingerprint:source.sha256,bytes:source.bytes,duration_ms:2000,mime_type:source.mime_type}],nodes:[{node_id:'clip',kind:'render_clip',source:{kind:'local',source_id:'source'},in_ms:500,out_ms:1500,aspect:'9:16',crop:{x:0.25,y:0,width:0.5,height:1},captions:[],audio:'muted'}]};
  const review={review_id:'review',pipeline_id:'pipeline',room_id:room,draft_revision:1,definition_hash:hash(definition),room_revision:1,capability_hash:hash('local fixture capability'),authority_hash:hash('local fixture authority'),expires_at:now+600000,definition,total_micro_usd:'0',generations:[]};
  review.review_hash=hash(review);
  const run={run_id:'run',pipeline_id:'pipeline',room_id:room,revision:1,review,shared_budget_id:null,state:'running',cancellation_pending:false,progression:'manual',automation:{state:'finished',next_attempt_at:null},archived_at:null,nodes:[{node_id:'clip',state:'awaiting_local_export'}],created_at:new Date(now).toISOString(),updated_at:new Date(now).toISOString()};
  core.transactionSync(()=>{records.put('review',room,review.review_id,review);records.put('run',room,run.run_id,{run});});
  execFileSync('ffmpeg',['-v','error','-y','-ss','0.5','-i',inputPath,'-t','1','-vf','crop=80:120:40:0,scale=90:160','-an','-c:v','libx264','-threads','1','-pix_fmt','yuv420p',outputPath],{timeout:30000});
  const output=readFileSync(outputPath),held={provenance:'browser_reported_local',bytes:output.length,sha256:sha(output),mime_type:'video/mp4',duration_ms:1000,width:90,height:160,audio:'muted'};
  assert.notEqual(held.sha256,source.sha256);
  assert.equal(assertCreatorSourceHeader(output.subarray(0,4096),held).state,'verified');
  const verified=boundedCreatorStream(new Blob([output]).stream(),held);
  assert.deepEqual(Buffer.from(await new Response(verified.stream).arrayBuffer()),output);assert(verified.complete());
  const corrupt=Buffer.from(output);corrupt[corrupt.length-1]^=1;
  const invalid=boundedCreatorStream(new Blob([corrupt]).stream(),held);
  await assert.rejects(new Response(invalid.stream).arrayBuffer(),/CREATOR_UPLOAD_INTEGRITY_FAILED/);assert(!invalid.complete());
  const probe=JSON.parse(execFileSync('ffprobe',['-v','error','-show_streams','-show_format','-of','json',outputPath],{timeout:10000,encoding:'utf8'}));
  assert.equal(probe.streams[0].width,held.width);assert.equal(probe.streams[0].height,held.height);assert(Math.abs(Number(probe.format.duration)*1000-held.duration_ms)<100);
  // Fixture host records the local report; this is not a real owner or independent review.
  run.revision++;run.state='completed';run.nodes=[{node_id:'clip',state:'local_output',output:held}];
  core.transactionSync(()=>records.put('run',room,run.run_id,{run}));openCore();
  const retained=records.read('run',room,run.run_id).run;
  assert.deepEqual(retained,run);assert.deepEqual(records.read('review',room,review.review_id),review);
  assert.equal(sha(readFileSync(outputPath)),retained.nodes[0].output.sha256);
  const cancelled={...structuredClone(run),run_id:'cancelled-run',state:'cancelled',nodes:[{node_id:'clip',state:'cancelled'}]};
  core.transactionSync(()=>records.put('run',room,cancelled.run_id,{run:cancelled}));openCore();
  const selectionHash=hash({run_id:retained.run_id,revision:retained.revision,definition_hash:review.definition_hash,review_hash:review.review_hash,output:held});
  const inputDraft={schema:'spawn.backroom-activity.v1',event_id:'',work_ref:hash(['local-fixture',run.run_id]),source_sha256:selectionHash,account_ref:account.id,kind:'evidence_ready',room:'Fixture Creator',summary:'Synthetic local clip evidence ready',detail:'Local fixture only; held output',url:'https://spawnbackrooms.com/fixture'};
  inputDraft.event_id=digest([inputDraft.schema,inputDraft.work_ref,inputDraft.source_sha256,inputDraft.kind,inputDraft.account_ref].join('\n'));
  const text=inputDraft.room+': '+inputDraft.summary+'\n\n'+inputDraft.detail+'\n\n'+inputDraft.url;
  const draft={state:'held_draft',input:inputDraft,text,text_sha256:digest(text)};
  const handlers={...engineeringDraftHandlers,...backroomActivityHandlers,...jobHandlers,...backroomActivityClaimHandlers};
  const invoke=async(op,args)=>publisher.process({v:1,request_id:(++sequence).toString(16).padStart(32,'0'),issued_at_ms:now,session,op,args,fences:[]},handlers);
  const binding={async fetch(request){
    calls++;assert(verifyService(request));const path=new URL(request.url).pathname;
    if(path===draftPath&&request.method==='POST'){
      const received=await request.json();assert.deepEqual(received,inputDraft);
      const response=await invoke('SaveBackroomActivityDraft',[owner,draft]);assert(response.ok);
      if(lose){lose=false;throw Error('fixture lost committed draft reply');}
      return Response.json(response.result);
    }
    if(path===draftPath+'/'+inputDraft.event_id&&request.method==='GET'){
      const response=await invoke('GetBackroomActivityDraft',[owner,inputDraft.event_id]);assert(response.ok);return Response.json(response.result);
    }
    if(path===admissionPath){admissionCalls++;throw Error('fixture forbids all release transport');}
    throw Error('unexpected fixture route');
  }};
  const client=new CentralLifecyclePublisher({...base,binding});
  const guard=async id=>{
    const selected=records.read('run',room,id).run;
    assert(selected.state==='completed'&&selected.run_id===retained.run_id&&hash(selected)===hash(retained)&&
      selected.review.review_hash===review.review_hash&&sha(readFileSync(outputPath))===held.sha256,'HELD_SOURCE_CHANGED');
  };
  await assert.rejects(client.request(draftPath,{method:'POST',body:inputDraft,guard:()=>guard(cancelled.run_id)}),/HELD_SOURCE_CHANGED/);
  assert.equal(calls,0);assert.equal(publisher.queueSnapshot().total_targets,0);
  await assert.rejects(client.request(draftPath,{method:'POST',body:inputDraft,guard:()=>guard(retained.run_id)}),e=>e.code==='PUBLISHER_SUBMISSION_UNCERTAIN');
  assert.equal(calls,1);openPub();publisher.checkSchema();assert.equal(publisher.currentSession(),session);
  const original=await client.request(draftPath+'/'+inputDraft.event_id);assert.deepEqual(original.data,draft);
  await assert.rejects(client.request(admissionPath,{method:'POST',body:{event_id:inputDraft.event_id},guard:async()=>{if(!release)throw Error('HELD');}}),/HELD/);
  assert.equal(calls,2);assert.equal(admissionCalls,0);
  assert.equal(publisher.one('SELECT count(*) AS n FROM ns_engineering_drafts').n,1);
  assert.equal(publisher.queueSnapshot().total_targets,0);
  assert.equal((await invoke('Claim',[60_000_000_000])).error,'no_work');
  // Changing retained bytes/projection under the same original is not a new draft.
  const changed={...draft,input:{...inputDraft,summary:'Changed'},text:text.replace(inputDraft.summary,'Changed')};changed.text_sha256=digest(changed.text);
  assert.equal((await invoke('SaveBackroomActivityDraft',[owner,changed])).error,'idempotency');
  t.diagnostic(JSON.stringify({evidence:'local_fixture_media_records_service_transport_sqlite',input_sha256:source.sha256,output_sha256:held.sha256,output_bytes:held.bytes,retained_drafts:1,cancelled_source_denied:true,selection_sha256:selectionHash,targets:0,release_transport_calls:admissionCalls}));
});
