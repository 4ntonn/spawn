import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

const root = fileURLToPath(new URL('../../',import.meta.url));
const args = process.argv.slice(2);
if (args.some(a=>!['--verify-upstream','--direct','--all'].includes(a))) throw Error('Usage: node protocol/workbench/check.mjs [--verify-upstream] [--direct|--all]');
if (args.includes('--verify-upstream')) {
  const pins=JSON.parse(readFileSync(new URL('./upstream-pins.json',import.meta.url),'utf8'));
  const selected=args.includes('--all')?{...pins.files,...pins.fullFiles}:pins.files;
  for(const [path,expected] of Object.entries(selected)){
    const b=readFileSync(resolve(root,path));
    const actual=createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
    if(actual!==expected)throw Error('Upstream source changed: '+path);
  }
  console.log('Exact upstream source pins verified: '+Object.keys(selected).length+'.');
}
const suites=['offline-workbench.test.mjs'];
if(args.includes('--direct')||args.includes('--all'))suites.push('research-thread-transport.test.mjs','research-local-capacity.test.mjs');
if(args.includes('--all'))suites.push('research-cross-workspace.test.mjs','research-file-handoff.test.mjs','research-private-release.test.mjs','private-engineering-automation.test.mjs','private-engineering-coordination.test.mjs');
const tests=suites.map(name=>fileURLToPath(new URL('../spawn-backend/tests/'+name,import.meta.url)));
const result=spawnSync(process.execPath,['--experimental-sqlite','--test',...tests],{stdio:'inherit'});
if(result.error)throw result.error;
process.exitCode=result.status??1;
