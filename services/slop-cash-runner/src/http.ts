import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  RepositoryAcquisitionError,
  parseAcquisitionRequest,
  type RepositoryAcquisitionPort,
} from "./contracts.ts";

const REQUEST_BYTES = 16_384;
const REQUEST_MS = 120_000;
type Handler = (
  request: IncomingMessage,
  response: ServerResponse,
) => Promise<void>;

async function body(
  request: IncomingMessage,
  signal: AbortSignal,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    if (signal.aborted) throw signal.reason;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.byteLength;
    if (total > REQUEST_BYTES)
      throw new RepositoryAcquisitionError(
        "SLOP_CASH_ACQUISITION_REQUEST_LIMIT",
        413,
      );
    chunks.push(bytes);
  }
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
    );
  } catch {
    throw new RepositoryAcquisitionError("SLOP_CASH_ACQUISITION_INVALID", 422);
  }
}
function json(response: ServerResponse, status: number, value: unknown) {
  if (response.destroyed || response.writableEnded) return;
  const bytes = Buffer.from(JSON.stringify(value));
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": bytes.byteLength,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(bytes);
}

/** Private source-only protocol adapter. Authentication and work authority stay
 * in Workspace; deployment must expose this handler only to its trusted service
 * binding. No browser session or credential is accepted or forwarded here. */
export function createRepositoryAcquisitionHttpHandler(
  service: RepositoryAcquisitionPort,
): Handler {
  return async (request, response) => {
    const controller = new AbortController();
    const timer = setTimeout(
      () =>
        controller.abort(
          new RepositoryAcquisitionError("SLOP_CASH_ACQUISITION_TIMEOUT", 504),
        ),
      REQUEST_MS,
    );
    const disconnect = () => {
      if (!response.writableEnded)
        controller.abort(
          new RepositoryAcquisitionError(
            "SLOP_CASH_ACQUISITION_CONNECTION_CLOSED",
            499,
          ),
        );
    };
    request.once("aborted", disconnect);
    response.once("close", disconnect);
    try {
      if (
        request.method !== "POST" ||
        ![
          "/v1/repository-preparations/acquire",
          "/v1/repository-preparations/reconcile",
        ].includes(request.url ?? "")
      )
        throw new RepositoryAcquisitionError(
          "SLOP_CASH_ACQUISITION_NOT_FOUND",
          404,
        );
      if (
        request.headers.authorization ||
        request.headers.cookie ||
        request.headers["proxy-authorization"]
      )
        throw new RepositoryAcquisitionError(
          "SLOP_CASH_ACQUISITION_CREDENTIALS_FORBIDDEN",
          422,
        );
      if (
        request.headers["content-type"]
          ?.split(";", 1)[0]
          .trim()
          .toLowerCase() !== "application/json"
      )
        throw new RepositoryAcquisitionError(
          "SLOP_CASH_ACQUISITION_CONTENT_TYPE",
          415,
        );
      const length = request.headers["content-length"];
      if (
        length !== undefined &&
        (!/^(0|[1-9][0-9]*)$/.test(length) || Number(length) > REQUEST_BYTES)
      )
        throw new RepositoryAcquisitionError(
          "SLOP_CASH_ACQUISITION_REQUEST_LIMIT",
          413,
        );
      const original = parseAcquisitionRequest(
        await body(request, controller.signal),
      );
      const result = request.url!.endsWith("/acquire")
        ? await service.acquire(original, controller.signal)
        : await service.reconcile(original, controller.signal);
      json(response, 200, result);
    } catch (error) {
      const known = error instanceof RepositoryAcquisitionError;
      json(response, known ? error.status : 503, {
        error: {
          code: known ? error.code : "SLOP_CASH_ACQUISITION_UNAVAILABLE",
        },
      });
    } finally {
      clearTimeout(timer);
      request.off("aborted", disconnect);
      response.off("close", disconnect);
    }
  };
}

/** Local composition used by the mounted runtime and service development.
 * This does not publish an endpoint or install a production binding. */
export async function listenRepositoryAcquisitionHttp(
  service: RepositoryAcquisitionPort,
): Promise<{
  server: Server;
  origin: string;
  close(): Promise<void>;
}> {
  const handler = createRepositoryAcquisitionHttpHandler(service);
  const server = createServer((request, response) => {
    void handler(request, response);
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = REQUEST_MS;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("SLOP_CASH_ACQUISITION_LISTEN_FAILED");
  return {
    server,
    origin: "http://127.0.0.1:" + address.port,
    close: () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}
