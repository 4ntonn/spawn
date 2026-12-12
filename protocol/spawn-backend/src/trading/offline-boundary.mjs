// Offline boundary regression. Static defense-in-depth, not a JS sandbox.
export const marketFiles = Object.freeze([
  "common.ts",
  "stock-assets/amounts.ts",
  "stock-assets/contracts.ts",
  "stock-assets/xstocks.ts",
  "trading/autonomous-contracts.ts",
  "trading/causal/controls-domain.ts",
  "trading/causal/domain.ts",
  "trading/contracts.ts",
  "trading/fixtures.ts",
  "trading/historical-evaluation-contracts.ts",
  "trading/historical-evaluation-kernel.ts",
  "trading/historical-clock.mjs",
  "trading/paper.ts",
  "trading/paper-input-boundary.mjs",
  "trading/policy.ts",
  "trading/research-resolution.ts",
  "trading/trusted-research-contracts.ts",
  "trading/trusted-research-fixtures.ts"
]);
const external = new Set(["zod", "bs58", "@noble/hashes/sha2.js"]);
const paths = new Set(marketFiles);
function resolve(from, specifier) {
  const parts = from.split("/").slice(0,-1);
  for (const part of specifier.split("/")) {
    if (part === "." || !part) continue;
    if (part === "..") { if (!parts.length) throw new Error("IMPORT_ESCAPE"); parts.pop(); }
    else parts.push(part);
  }
  const path = parts.join("/").replace(/\.js$/, ".ts");
  return /\.(?:ts|mjs)$/.test(path) ? path : path + ".ts";
}
export function checkMarketsBoundary(sources) {
  const edges = [];
  for (const path of marketFiles) {
    const source = sources[path];
    if (typeof source !== "string") throw new Error("MISSING_SOURCE:" + path);
    if (/\b(?:import\s*\(|require\s*\(|eval\s*\(|new\s+Function\s*\(|fetch\s*\(|new\s+(?:WebSocket|XMLHttpRequest)\s*\(|process\s*\.\s*env\b|(?:signTransaction|signAllTransactions|sendTransaction|sendRawTransaction|broadcastTransaction|placeOrder|submitOrder)\s*\()/m.test(source)) throw new Error("ACTIVE_AUTHORITY:" + path);
    for (const m of source.matchAll(/\b(?:from\s*|import\s*)(["'])([^"'\n]+)\1/g)) {
      const spec = m[2];
      const target = spec.startsWith(".") ? resolve(path,spec) : spec;
      if (spec.startsWith(".") ? !paths.has(target) : !external.has(spec)) throw new Error("FORBIDDEN_IMPORT:" + path + ":" + spec);
      edges.push([path,target]);
    }
  }
  return edges;
}
