// Disposable real Git objects for exercising #473's repository and checkout verifier.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { canonicalJson } from '../../../../spawn-backend/src/core/research-exchange.mjs';

const hex = data => createHash('sha256').update(data).digest('hex');
export const sha = data => 'sha256:' + hex(data);
export const digest = data => sha(canonicalJson(data));
export const sourcePath = 'ArkLib/Research/ProximityGap/W6Certificate.lean';
const required = ['.gitmodules','lake-manifest.json','lakefile.toml','lean-toolchain','scripts/arklib-upstream.json',
  'scripts/lake-locked.sh','scripts/requirements-validation.txt','scripts/validate.sh'];

export function nativeFixture(dir, certificate) {
  const root = join(dir,'repo'), inputDirectory = join(dir,'objects'), destinationParent = join(dir,'retained');
  for (const d of [root,inputDirectory,destinationParent,...['blob','commit','tree'].map(k => join(inputDirectory,k))]) mkdirSync(d,{mode:0o700});
  const git = (...args) => execFileSync('git',['-C',root,...args],{env:{...process.env,
    GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@example.invalid',
    GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@example.invalid',GIT_AUTHOR_DATE:'2026-01-01T00:00:00Z',GIT_COMMITTER_DATE:'2026-01-01T00:00:00Z'}});
  const text = (...args) => git(...args).toString().trim();
  function put(path,data) { mkdirSync(dirname(join(root,path)),{recursive:true}); writeFileSync(join(root,path),data); }
  git('init','--quiet','--object-format=sha1');
  for (const path of required) put(path,'-- offline fixture only\n');
  put(sourcePath,'-- baseline\n');
  git('add','.'); git('commit','--quiet','-m','baseline');
  const base = text('rev-parse','HEAD');
  const fileBytes = Buffer.from('-- spawn.delta-w6-certificate.v1 '+certificate.toString('hex')+'\n-- Research fixture\n');
  put(sourcePath,fileBytes); git('add','.'); git('commit','--quiet','-m','selected W6 certificate');
  const head = text('rev-parse','HEAD');
  function raw(kind,oid) {
    const bytes = git('cat-file',kind,oid);
    writeFileSync(join(inputDirectory,kind,oid),bytes,{mode:0o600});
    return bytes;
  }
  function snapshot(commit) {
    const files = [];
    const tree = text('rev-parse',commit+'^{tree}');
    raw('tree',tree);
    for (const row of git('ls-tree','-r','-t','-z',commit).toString().split('\0').filter(Boolean)) {
      const [meta,path] = row.split('\t');
      const [mode,kind,id] = meta.split(' ');
      const bytes = raw(kind,id);
      if (kind === 'blob') files.push({path,mode,git_blob_sha:id,sha256:hex(bytes),bytes:bytes.length});
    }
    files.sort((a,b) => Buffer.compare(Buffer.from(a.path),Buffer.from(b.path)));
    return { files, pin: {commit,tree,commit_sha256:sha(raw('commit',commit)),files_sha256:digest({files,gitlinks:[]})} };
  }
  const before = snapshot(base), after = snapshot(head);
  const find = (snap,path) => snap.files.find(f=>f.path===path);
  const changed = find(after,sourcePath);
  const selection = {version:'spawn.slop-cash.candidate-source.v2',repository:'SlopDotCash/proximityprize',repository_id:'1334780197',
    mission_sha256:sha('native fixture mission'),target_sha256:sha('target'),source_binding_sha256:sha('source'),approval_sha256:sha('approval'),
    checker_policy_sha256:sha('native checker policy'),base:before.pin,head:after.pin,changes:[{path:sourcePath,before_oid:find(before,sourcePath).git_blob_sha,
      after_oid:changed.git_blob_sha,after_sha256:sha(fileBytes),bytes:fileBytes.length}],required_files:required.map(path=>({path,sha256:'sha256:'+find(before,path).sha256})),
    statement_sha256:sha('native statement'),imports_sha256:sha('imports'),axiom_policy_sha256:sha('axiom-policy'),
    attribution_sha256:sha('attribution'),claim_strength:'conditional',claim_kind:'negative'};
  return { inputDirectory,destinationParent,selection,fileBytes };
}
