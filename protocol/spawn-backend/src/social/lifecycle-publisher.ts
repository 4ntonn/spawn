import { assert } from "../common";
import { PublisherClient } from "./publisher-client";

const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

function isSafeLifecycleRoute(origin: string, path: string): boolean {
  if (
    typeof path !== "string" ||
    !path.startsWith("/v1/lifecycle/") ||
    /[\x00-\x20\x7f-\x9f\\#]/.test(path) ||
    LONE_SURROGATE.test(path)
  ) {
    return false;
  }
  const qIndex = path.indexOf("?");
  const pathname = qIndex === -1 ? path : path.slice(0, qIndex);
  const query = qIndex === -1 ? "" : path.slice(qIndex + 1);
  if (pathname.includes("//")) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  if (
    /%(?:2[35fF]|3[fF]|5[cC]|0[0-9a-fA-F]|1[0-9a-fA-F]|20|7[fF])/.test(
      pathname,
    ) ||
    /[\x00-\x20\x7f-\x9f\\?#]/.test(decoded) ||
    decoded.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    return false;
  }
  if (query.length > 0) {
    let decodedQuery: string;
    try {
      decodedQuery = decodeURIComponent(query);
    } catch {
      return false;
    }
    if (
      /%(?:0[0-9a-fA-F]|1[0-9a-fA-F]|7[fF])/.test(query) ||
      /[\x00-\x1f\x7f-\x9f]/.test(decodedQuery)
    ) {
      return false;
    }
  }
  let base: URL;
  let resolved: URL;
  try {
    base = new URL(origin);
    resolved = new URL(origin + path);
  } catch {
    return false;
  }
  return resolved.origin === base.origin && resolved.pathname === pathname;
}

/** Distinct service key, issuer, audience and subject. It has no customer scope
 * parameter. The publisher resolves its reviewed central resource grant. */
export class CentralLifecyclePublisher {
  private client: PublisherClient;
  constructor(options: {
    binding: { fetch(request: Request): Promise<Response> };
    hmacKey: string;
    origin: string;
    now?: () => number;
  }) {
    this.client = new PublisherClient({
      ...options,
      issuer: "spawn-lifecycle-service",
      audience: "spawn-lifecycle-publisher",
    });
  }
  request<T>(
    path: string,
    input: Parameters<PublisherClient["request"]>[2] = {},
  ) {
    // Check the actual URL as well as the supplied prefix and decoded segments.
    // Request/URL may normalize dot segments, while downstream routers may also
    // percent-decode encoded slashes, backslashes, or ASCII control/space bytes.
    assert(
      isSafeLifecycleRoute(this.client.origin, path),
      "LIFECYCLE_SERVICE_ROUTE_INVALID",
      403,
    );
    return this.client.request<T>(
      {
        owner_id: "spawn-lifecycle-consumer",
        project_id: "spawn-lifecycle-service",
      },
      path,
      input,
    );
  }
}
