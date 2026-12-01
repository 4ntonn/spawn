/** Loopback composition only. Deployment must install authenticated private
 * service routing; this listener does not publish or qualify a runtime. */
import { createServer, type Server } from "node:http";
import {
  createPrivateRunnerHandler,
  type PrivateRunnerHandlerOptions,
} from "./runner-http.ts";
export async function listenRunnerHTTP(
  options: PrivateRunnerHandlerOptions,
): Promise<{ server: Server; origin: string; close(): Promise<void> }> {
  const handle = createPrivateRunnerHandler(options);
  const server = createServer(async (incoming, outgoing) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    const disconnect = () => {
      if (!outgoing.writableEnded) controller.abort();
    };
    incoming.once("aborted", disconnect);
    outgoing.once("close", disconnect);
    try {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of incoming) {
        controller.signal.throwIfAborted();
        const bytes = Buffer.from(chunk);
        total += bytes.length;
        if (total > 131072) throw Error("request limit");
        chunks.push(bytes);
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(incoming.headers)) {
        if (Array.isArray(value))
          value.forEach((item) => headers.append(key, item));
        else if (value !== undefined) headers.set(key, value);
      }
      const request = new Request("http://127.0.0.1" + (incoming.url ?? "/"), {
        method: incoming.method,
        headers,
        body:
          incoming.method === "GET" || incoming.method === "HEAD"
            ? undefined
            : Buffer.concat(chunks),
        signal: controller.signal,
      });
      const response = await handle(request);
      const body = new Uint8Array(await response.arrayBuffer());
      if (body.length > 131072) throw Error("response limit");
      if (!outgoing.destroyed) {
        outgoing.writeHead(
          response.status,
          Object.fromEntries(response.headers),
        );
        outgoing.end(body);
      }
    } catch {
      if (!outgoing.destroyed) {
        outgoing.writeHead(503, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        outgoing.end('{"error":"SLOP_CASH_RUNNER_UNAVAILABLE"}');
      }
    } finally {
      clearTimeout(timer);
      incoming.off("aborted", disconnect);
      outgoing.off("close", disconnect);
    }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 120_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw Error("SLOP_CASH_RUNNER_LISTEN_FAILED");
  return {
    server,
    origin: "http://127.0.0.1:" + address.port,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}
