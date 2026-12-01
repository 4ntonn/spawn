import { createServer, type Server } from "node:http";
import { Readable } from "node:stream";
import { createSupervisorHostHandler, type SupervisorHostHTTPOptions } from "./supervisor-host-http.ts";

export async function listenSupervisorHostHTTP(
  options: SupervisorHostHTTPOptions & { port?: number },
): Promise<{ server: Server; origin: string; close(): Promise<void> }> {
  const handle = createSupervisorHostHandler(options);
  const port = options.port ?? 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error("SLOP_CASH_SUPERVISOR_HTTP_PORT");
  const server = createServer(async (incoming, outgoing) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    const disconnected = () => { if (!outgoing.writableEnded) controller.abort(); };
    incoming.once("aborted", disconnected);
    outgoing.once("close", disconnected);
    try {
      const headers = new Headers();
      for (const [key, value] of Object.entries(incoming.headers)) {
        if (Array.isArray(value)) value.forEach((item) => headers.append(key, item));
        else if (value !== undefined) headers.set(key, value);
      }
      const url = incoming.url ?? "/";
      if (!url.startsWith("/") || url.startsWith("//")) throw new Error("invalid target");
      const init: RequestInit & { duplex: "half" } = {
        method: incoming.method, headers, signal: controller.signal, duplex: "half",
        body: incoming.method === "GET" || incoming.method === "HEAD" ? undefined :
          Readable.toWeb(incoming) as ReadableStream<Uint8Array>,
      };
      const response = await handle(new Request(options.origin + url, init));
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!outgoing.destroyed) {
        outgoing.writeHead(response.status, Object.fromEntries(response.headers));
        outgoing.end(bytes);
      }
    } catch {
      if (!outgoing.destroyed) {
        outgoing.writeHead(503, { "content-type": "application/json", "cache-control": "no-store" });
        outgoing.end('{"error":"SLOP_CASH_SUPERVISOR_UNAVAILABLE"}');
      }
    } finally {
      clearTimeout(timer);
      incoming.off("aborted", disconnected);
      outgoing.off("close", disconnected);
    }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 120_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("SLOP_CASH_SUPERVISOR_HTTP_LISTEN");
  return {
    server, origin: "http://127.0.0.1:" + address.port,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}
