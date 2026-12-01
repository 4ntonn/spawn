import { assert } from "../common";
import { PublisherClient } from "./publisher-client";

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
    // Check the actual URL as well as the supplied prefix. Request/URL may
    // normalize percent-encoded dot segments into a different service route.
    assert(
      typeof path === "string" && path.startsWith("/v1/lifecycle/") &&
        !/[\x00-\x20\x7f\\#]/.test(path) &&
        new URL(this.client.origin + path).pathname === path.split("?", 1)[0],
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
