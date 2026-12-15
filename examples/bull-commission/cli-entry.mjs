import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// True when Node started the module that owns `meta` (its import.meta) as the main module.
// import.meta.main exists from Node 24.2. Node 24.0 and 24.1 leave it undefined, so the
// commands did nothing and exited 0. There, compare real paths, because Node resolves
// symlinks for import.meta.url but keeps process.argv[1] as typed, and skip eval callers.
// Only a true main short-circuits: a preloaded module keeps main === false when Node then
// runs it as the entry point, so false must fall through to the realpath comparison.
export function isCliEntry(meta, entryArg = process.argv[1], execArgv = process.execArgv) {
  if (typeof meta.main === 'boolean' && meta.main) return true;
  if (!entryArg || execArgv.some(arg => /^(?:-[ep]+|--eval|--print)(?:=|$)/.test(arg))) return false;
  // Node drops empty URL delimiters when resolving module identity.
  const moduleUrl = new URL(meta.url);
  let entryPath = entryArg, entrySuffix = '';
  // URL schemes are case-insensitive: Node accepts --entry-url FILE://...
  // and keeps argv[1] as typed, so match the scheme case-insensitively.
  if (/^file:/i.test(entryArg)) {
    try {
      const url = new URL(entryArg);
      entrySuffix = url.search + url.hash;
      entryPath = fileURLToPath(url);
    } catch { return false; }
  }
  if (moduleUrl.search + moduleUrl.hash !== entrySuffix) return false;
  const self = fileURLToPath(moduleUrl), entry = resolve(entryPath);
  try { return realpathSync(self) === realpathSync(entry); } catch { return self === entry; }
}
