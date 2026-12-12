import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkMarketsBoundary, marketFiles } from "../src/trading/offline-boundary.mjs";
const sources = Object.fromEntries(marketFiles.map(path => [path,readFileSync(new URL("../src/" + path, import.meta.url),"utf8")]));
describe("offline markets authority boundary", () => {
  it("closes the deterministic kernel import graph without signing, transport or execution modules", () => {
    expect(checkMarketsBoundary(sources).length).toBeGreaterThan(0);
  });
  it("rejects live and network escape paths", () => {
    for (const injected of ['import {sign} from "../wallet/signer";','import("node:net");','fetch("https://example.invalid");','process.env.LIVE_KEY;','sendTransaction({});']) {
      expect(() => checkMarketsBoundary({...sources,"trading/paper.ts":sources["trading/paper.ts"]+"\n"+injected})).toThrow();
    }
  });
});
