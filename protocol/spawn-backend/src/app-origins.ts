import { assert } from "./common";

export interface AppOriginEnvironment {
  APP_ORIGIN?: string;
  MARKETS_ORIGIN?: string;
  ALLOW_LOCAL_HTTP?: string;
}

/** Immutable resource URLs and private service authority retain this origin. */
export function canonicalAppOrigin(env: AppOriginEnvironment): string {
  assert(env.APP_ORIGIN, "AUTH_UNCONFIGURED", 503);
  let url: URL;
  try { url = new URL(env.APP_ORIGIN); }
  catch { assert(false, "INVALID_ORIGIN_CONFIG", 503); }
  assert(
    url.protocol === "https:" ||
      (env.ALLOW_LOCAL_HTTP === "true" && url.protocol === "http:" &&
        ["localhost", "127.0.0.1"].includes(url.hostname)),
    "INVALID_ORIGIN_CONFIG", 503,
  );
  assert(url.origin === env.APP_ORIGIN, "INVALID_ORIGIN_CONFIG", 503);
  return url.origin;
}

/** One separately reviewed host, deliberately not a wildcard or origin list. */
export function reviewedMarketsOrigin(canonical: string, markets?: string): string | undefined {
  if (markets === undefined) return undefined;
  assert(canonical === "https://spawnbackrooms.com" &&
    markets === "https://markets.spawnbackrooms.com", "INVALID_MARKETS_ORIGIN_CONFIG", 503);
  return markets;
}

export function checkedBrowserOrigin(value: unknown, canonical: string, markets?: string): string {
  const secondary = reviewedMarketsOrigin(canonical, markets);
  assert(typeof value === "string" &&
    (value === canonical || (secondary !== undefined && value === secondary)), "ORIGIN_MISMATCH", 403);
  return value;
}

export function browserRequestOrigin(request: Request, env: AppOriginEnvironment): string {
  return checkedBrowserOrigin(new URL(request.url).origin, canonicalAppOrigin(env), env.MARKETS_ORIGIN);
}

/** A cookie or allowed Origin is never portable to a different request host. */
export function browserMutationOrigin(request: Request, env: AppOriginEnvironment): string {
  const selected = browserRequestOrigin(request, env);
  assert(request.headers.get("origin") === selected, "ORIGIN_MISMATCH", 403);
  return selected;
}
