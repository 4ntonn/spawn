import { lstat } from "node:fs/promises";
import { dirname, isAbsolute, parse, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { listenSupervisorHostHTTP } from "./supervisor-host-listener.ts";
import { SUPERVISOR_EXECUTION_PROTOCOL } from "./supervisor-protocol.ts";
import type { SupervisorHostHTTPOptions } from "./supervisor-host-http.ts";

async function installedModule(path: string) {
  if (!isAbsolute(path) || resolve(path) !== path)
    throw new Error("SLOP_CASH_SUPERVISOR_INSTALLATION_PATH");
  for (let current = path;; current = dirname(current)) {
    const stat = await lstat(current);
    if (stat.isSymbolicLink() || (current === path ? !stat.isFile() : !stat.isDirectory()) ||
      (stat.uid !== 0 && stat.uid !== process.getuid?.()) || (stat.mode & 0o022) !== 0)
      throw new Error("SLOP_CASH_SUPERVISOR_INSTALLATION_PATH");
    if (current === parse(current).root) break;
  }
  return import(pathToFileURL(path).href);
}

export async function startSupervisorHost(args: readonly string[]) {
  if (args.length !== 1)
    throw new Error("Usage: node src/supervisor-host-main.ts ABSOLUTE_INSTALLATION_MODULE");
  const installation = await installedModule(args[0]);
  if (typeof installation.createSupervisorHostInstallation !== "function")
    throw new Error("SLOP_CASH_SUPERVISOR_INSTALLATION_EXPORT");
  const options: SupervisorHostHTTPOptions & { port?: number } =
    await installation.createSupervisorHostInstallation();
  let listener;
  try { listener = await listenSupervisorHostHTTP(options); }
  catch (error) { options.host.close(); throw error; }
  process.stdout.write(JSON.stringify({
    protocol: SUPERVISOR_EXECUTION_PROTOCOL,
    origin: listener.origin,
    host_identity_hash: options.host.hostIdentityHash,
  }) + "\n");
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    const force = setTimeout(() => listener.server.closeAllConnections(), 5000);
    force.unref();
    try { await listener.close(); }
    finally { clearTimeout(force); options.host.close(); }
  })();
  const stop = () => { void close().catch(() => { process.exitCode = 1; }); };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  return { ...listener, close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await startSupervisorHost(process.argv.slice(2)).catch(() => {
    process.stderr.write("SLOP_CASH_SUPERVISOR_START_FAILED\n");
    process.exitCode = 1;
  });
}
