/** Export only the documented public workbench dependency closure. No npm,
 * network, Git, private runtime, or scratch databases are copied. */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root=realpathSync(fileURLToPath(new URL('../../',import.meta.url)));
const [mode,destination,...extra]=process.argv.slice(2);
if(!['--direct','--all'].includes(mode)||!destination||extra.length)throw Error('Usage: node protocol/workbench/bundle.mjs --direct|--all <new-directory>');
const pathPresent=path=>{try{lstatSync(path);return true;}catch(error){if(error?.code==='ENOENT')return false;throw error;}};
const within=(base,path)=>{const r=relative(base,path);return r===''||(!isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+sep));};
const target=resolve(destination);
let parent;
try{parent=realpathSync(dirname(target));}catch(error){if(error?.code==='ENOENT'||error?.code==='ENOTDIR')throw Error('Output parent directory must exist outside the source checkout');throw error;}
if(!statSync(parent).isDirectory())throw Error('Output parent directory must exist outside the source checkout');
const out=join(parent,basename(target));
if(within(root,out)||within(out,root)||pathPresent(out))throw Error('Output must be a new directory outside the source checkout');
const manifest=JSON.parse(readFileSync(join(root,'protocol/workbench/upstream-pins.json'),'utf8'));
const upstream=mode==='--all'?{...manifest.files,...manifest.fullFiles}:manifest.files;
if(Object.keys(upstream).length!==(mode==='--all'?19:7))throw Error('Incomplete upstream inventory');
const files=[
  'LICENSE','protocol/docs/offline-workbench.md',
  'protocol/spawn-backend/src/core/offline-conversation.d.mts',
  'protocol/spawn-backend/src/core/offline-conversation.mjs',
  'protocol/spawn-backend/src/core/offline-workbench.d.mts',
  'protocol/spawn-backend/src/core/offline-workbench.mjs',
  'protocol/spawn-backend/tests/offline-workbench.test.mjs',
  'protocol/workbench/check.mjs','protocol/workbench/demo.mjs',
  'protocol/workbench/fixture-host.mjs','protocol/workbench/typecheck.mts',
  'protocol/workbench/upstream-pins.json','protocol/workbench/bundle.mjs',
  ...Object.keys(upstream),
];
const isUpstream=path=>/^protocol\/spawn-backend\/(?:src\/core\/[a-z0-9-]+\.(?:mjs|d\.mts)|tests\/[a-z0-9-]+\.test\.mjs)$/.test(path);
const staged=new Map();
// Preflight the entire selected closure before creating any output directory.
for(const path of files){
  if(staged.has(path)||Object.hasOwn(upstream,path)&&!isUpstream(path))throw Error('Invalid export path: '+path);
  const source=join(root,path);
  if(!existsSync(source))throw Error('Missing pinned input: '+path+'; use the full collaboration checkout for --all');
  const actual=realpathSync(source);
  if(!within(root,actual)||actual!==source||!statSync(actual).isFile())throw Error('Unsafe source path: '+path);
  const bytes=readFileSync(actual);
  const expected=path==='LICENSE'?'0359116b97bfa1e4e21352f182f36cb4f9f6857b':upstream[path];
  if(expected){const blob=createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');if(blob!==expected)throw Error('Pinned input changed: '+path);}
  staged.set(path,bytes);
}
staged.set('README.md',staged.get('protocol/docs/offline-workbench.md'));
// Ordinal path order: localeCompare would make the file depend on the host locale.
const sums=Object.fromEntries([...staged].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([p,b])=>[p,createHash('sha256').update(b).digest('hex')]));
mkdirSync(out);
try{
  for(const [path,bytes] of staged){const dest=join(out,path);mkdirSync(dirname(dest),{recursive:true});writeFileSync(dest,bytes,{flag:'wx'});}
  writeFileSync(join(out,'SHA256SUMS.json'),JSON.stringify(sums,null,2)+'\n',{flag:'wx'});
}catch(error){rmSync(out,{recursive:true,force:true});throw error;}
console.log(JSON.stringify({mode,directory:out,files:staged.size,pinnedUpstream:Object.keys(upstream).length}));
