import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { A, B, C, openFixtureWorkbench } from './fixture-host.mjs';

export function runDemo({ keep = false, openWorkbench = openFixtureWorkbench, tmpBase = tmpdir(), log = console.log } = {}) {
  const dir = mkdtempSync(join(tmpBase, 'spawn-offline-demo-'));
  let host;
  let completed = false;
  try {
    host = openWorkbench(dir);
    const a = () => host.ws(A).conversation;
    const b = () => host.ws(B).conversation;
    const request = host.msg(A, B, 'demo-original', 'demo', null, 'Check the selected evidence.');
    const original = a().enqueue(request, host.who(A).user);
    const lease = a().claim(host.who(A).service);
    a().assertLease(lease, host.who(A).service);
    // Commit at the recipient, intentionally drop the response at the sender.
    b().receive(lease.packet, host.who(A).service);
    const before = host.worker.snapshot();
    host.reopen();
    const recovered = host.worker.reconcileConversation(A, original.original_id, host.who(A).user);
    const reply = b().enqueue(host.msg(B, A, 'demo-reply', 'demo', original.original_id, 'The original evidence is retained.'), host.who(B).user);
    host.worker.tick();
    const read = a().read(reply.original_id, host.who(A).user);
    const research = host.ws(A).research.transport.append(host.research(A, C, 'demo-research'), host.who(A).user);
    const researchLease = host.ws(A).research.claim(host.who(A).service);
    host.ws(A).research.assertLease(researchLease, host.who(A).service);
    host.ws(C).research.transport.receive(researchLease.packet, host.who(A).service);
    host.reopen();
    const researchRecovered = host.worker.reconcileResearch(A, research.delivery_id, host.who(A).user);
    const researchStatus = host.ws(A).research.transport.status(research.delivery_id, host.who(A).user);
    const uncertain = a().enqueue(host.msg(A, B, 'demo-unresolved', 'second'), host.who(A).user);
    a().claim(host.who(A).service);
    a().cancel(uncertain.original_id, host.who(A).user);
    const absent = host.worker.reconcileConversation(A, uncertain.original_id, host.who(A).user);
    const drained = host.worker.drain();
    const summary = {profile:'local-synthetic-only',original,unresolvedBeforeRecovery:before.unresolved,recovered,reply:read.text,researchStatus:researchStatus.state,researchAttempts:researchStatus.attempts,researchRecovered,absent,drain:drained,retainedDirectory:keep?dir:null};
    log(JSON.stringify(summary,null,2));
    completed = true;
    return summary;
  } finally {
    host?.close();
    if (!keep || !completed) rmSync(dir,{recursive:true,force:true});
  }
}

// Run only when Node started this file as the main module. import.meta.main (Node >= 24.2)
// is false when an inline or other caller imports the module, even through the path named
// in argv[1]. Older Node 24 releases lack it: compare real paths, because Node resolves
// symlinks for import.meta.url but keeps process.argv[1] as typed, and skip eval callers.
// Only a true main short-circuits: a preloaded module keeps main === false when Node then
// runs it as the entry point, so false must fall through to the realpath comparison.
function isCliEntry(entryArg) {
  if (import.meta.main === true) return true;
  if (!entryArg || process.execArgv.some(arg => /^(?:-[ep]+|--eval|--print)(?:=|$)/.test(arg))) return false;
  // A --entry-url entry arrives as a file: URL, not a filesystem path.
  let entryPath = entryArg;
  if (entryPath.startsWith('file:')) {
    try { entryPath = fileURLToPath(entryPath); } catch { return false; }
  }
  const self = fileURLToPath(import.meta.url), entry = resolve(entryPath);
  try { return realpathSync(self) === realpathSync(entry); } catch { return self === entry; }
}

if (isCliEntry(process.argv[1])) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== '--keep')) {
    throw Error('Usage: node protocol/workbench/demo.mjs [--keep]');
  }
  runDemo({ keep: args.length === 1 });
}
