import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The local x402 replay is skipped by the normal protocol suite. Only the
// dedicated workflow executes it, and that workflow is filtered by path, so a
// change to any module the replay imports must be one of those paths.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const workflow = ".github/workflows/bull-local-qualification.yml";
const replay = "protocol/spawn-backend/tests/bull-local-x402-replay.test.ts";

function pullRequestPaths() {
  const text = readFileSync(join(root, workflow), "utf8");
  const block = /^ {2}pull_request:\n(?:(?: {4}#.*)?\n)*? {4}paths:\n((?: {6}- .*\n)+)/m.exec(text);
  expect(block, "pull_request.paths list").not.toBeNull();
  return block![1].split("\n").filter(Boolean)
    .map(line => line.trim().replace(/^- /, "").replace(/^'(.*)'$/, "$1"));
}

function importClosure(entry: string) {
  const seen = new Set<string>();
  const pending = [entry];
  while (pending.length) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(join(root, file), "utf8");
    for (const [, spec] of source.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) {
      const base = join(dirname(file), spec);
      const found = [base, base.replace(/\.js$/, ".ts"), base + ".ts", join(base, "index.ts")]
        .find(candidate => existsSync(join(root, candidate)) && candidate.endsWith(".ts"));
      expect(found, `${file} imports ${spec}`).toBeDefined();
      pending.push(relative(root, join(root, found!)));
    }
  }
  return [...seen].sort();
}

describe("Bull isolated local qualification trigger", () => {
  it("runs when any module the opt-in replay imports changes", () => {
    const paths = pullRequestPaths();
    const closure = importClosure(replay);
    expect(closure).toContain("protocol/spawn-backend/src/external-work/bull-x402-lock.ts");
    expect(closure.filter(file => !paths.includes(file))).toEqual([]);
  });

  it("runs when the lockfile that pins the replay's toolchain changes", () => {
    expect(pullRequestPaths()).toContain("protocol/package-lock.json");
  });
});
