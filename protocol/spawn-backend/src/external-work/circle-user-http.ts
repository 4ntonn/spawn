import { DomainError } from "../common";
const ORIGIN="https://api.circle.com", DEADLINE_MS=15_000, MAX_RESPONSE_BYTES=32_768;
export const credential=(v:unknown):v is string=>typeof v==="string"&&v.length>0&&v.length<=8192&&/^[\x21-\x7e]+$/.test(v);
export type ObjectValue=Record<string,unknown>;
export function object(v:unknown):ObjectValue|undefined {
  return v!==null&&typeof v==="object"&&!Array.isArray(v)?v as ObjectValue:undefined;
}
export interface CircleUserHttpHost {fetch(url:string,init:RequestInit):Promise<Response>;}
/** Parse a bounded provider response, keeping errors, token material and raw
 * response bytes out of the caller's error/result. A deadline remains terminal
 * even when a supplied transport fails to honor cancellation. */
export async function circleUserJson(host: CircleUserHttpHost, credentials: {apiKey:string;userToken?:string},
  path:string, method:"GET"|"POST", traceId:string, code:string, body?:string,
  allowNotFound=false): Promise<ObjectValue|null> {
  const controller = new AbortController();
  const url = ORIGIN + path;
  if (!path.startsWith("/v1/w3s/") || !credential(credentials.apiKey) ||
    (credentials.userToken !== undefined && !credential(credentials.userToken))) throw new DomainError(code,503);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = async () => {
    const response = await host.fetch(url, {
      method, redirect: "manual", cache: "no-store", credentials: "omit", signal: controller.signal,
      headers: { Authorization: "Bearer " + credentials.apiKey, ...(credentials.userToken===undefined?{}:{"X-User-Token":credentials.userToken}),
        "X-Request-Id": traceId, Accept: "application/json",
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}) },
      ...(body === undefined ? {} : { body }),
    });
    if (controller.signal.aborted || response.redirected || (response.url && response.url !== url)) throw Error();
    if (allowNotFound && method==="GET" && response.status===404) { void response.body?.cancel().catch(()=>{}); return null; }
    if ((response.status !== 200 && !(method === "POST" && response.status === 201)) || !response.body) throw Error();
    const length = response.headers.get("content-length");
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_RESPONSE_BYTES)) throw Error();
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0, data = "";
    try {
      for (;;) {
        const part = await reader.read();
        if (controller.signal.aborted) throw Error();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > MAX_RESPONSE_BYTES) throw Error();
        data += decoder.decode(part.value, { stream: true });
      }
      const parsed = object(JSON.parse(data + decoder.decode()));
      if (!parsed) throw Error();
      return parsed;
    } finally {
      // Cancel an unfinished body without delaying the bounded caller.
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  };
  try {
    return await Promise.race([work(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error()); }, DEADLINE_MS);
    })]);
  } catch {
    controller.abort();
    throw new DomainError(code, 503);
  } finally {
    clearTimeout(timer);
  }
}

