import { expect, test } from "vitest";
import {
  coordinateKnowledgeFork,
  verifiedKnowledgeForkPort,
  type ForkRequest,
  type ForkScope,
  type KnowledgeForkPort,
  type QualifiedReleaseCodec,
  type VerifiedForkHost,
} from "../src/backroom-privacy/knowledge-fork-coordinator";

const SCOPE: ForkScope = { ownerId: "owner_1", projectId: "project_1" };
const REQUEST: ForkRequest = { releaseId: "rel_1", manifestSha256: "a".repeat(64) };
const INVALID = { state: "refused", reason: "invalid_selection" };

// Each case is a scope or request that is not an object at all.
const CASES: [string, unknown, unknown][] = [
  ["null scope", null, REQUEST],
  ["undefined scope", undefined, REQUEST],
  ["null request", SCOPE, null],
  ["undefined request", SCOPE, undefined],
];

function trap(calls: string[]): any {
  return new Proxy({}, {
    get: (_target, name) => async () => {
      calls.push(String(name));
      throw new Error("port must not be called for a malformed request");
    },
  });
}

for (const [label, scope, request] of CASES) {
  test(`coordinateKnowledgeFork refuses a ${label} as invalid_selection without calling the port`, async () => {
    const calls: string[] = [];
    const port = trap(calls) as KnowledgeForkPort;
    await expect(coordinateKnowledgeFork(port, scope as ForkScope, request as ForkRequest)).resolves.toEqual(INVALID);
    expect(calls).toEqual([]);
  });

  test(`verifiedKnowledgeForkPort.reserveOrRead refuses a ${label} as invalid_selection without calling the host`, async () => {
    const calls: string[] = [];
    const port = verifiedKnowledgeForkPort(trap(calls) as QualifiedReleaseCodec, trap(calls) as VerifiedForkHost);
    await expect(port.reserveOrRead(scope as ForkScope, request as ForkRequest)).resolves.toEqual(INVALID);
    expect(calls).toEqual([]);
  });
}
