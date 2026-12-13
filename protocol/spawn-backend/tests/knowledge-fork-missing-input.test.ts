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

// Each case is a scope or request that is not an object at all, or carries
// undeclared extra fields, symbol/non-enumerable keys, or getters.
const HIDDEN_SCOPE = { ...SCOPE };
Object.defineProperty(HIDDEN_SCOPE, "hidden", { value: "x", enumerable: false });
const GETTER_SCOPE = {
  get ownerId() {
    return "owner_1";
  },
  projectId: "project_1",
};
const THROWING_REQUEST = {
  get releaseId() {
    throw new Error("getter_boom");
  },
  manifestSha256: REQUEST.manifestSha256,
};
const CASES: [string, unknown, unknown][] = [
  ["null scope", null, REQUEST],
  ["undefined scope", undefined, REQUEST],
  ["null request", SCOPE, null],
  ["undefined request", SCOPE, undefined],
  ["scope with undeclared extra key", { ...SCOPE, extra: "smuggled" }, REQUEST],
  ["scope with symbol key", { ...SCOPE, [Symbol("k")]: "smuggled" }, REQUEST],
  ["scope with non-enumerable key", HIDDEN_SCOPE, REQUEST],
  ["scope with getter property", GETTER_SCOPE, REQUEST],
  ["request with undeclared extra key", SCOPE, { ...REQUEST, extra: "smuggled" }],
  ["request with symbol key", SCOPE, { ...REQUEST, [Symbol("k")]: "smuggled" }],
  ["request with throwing getter", SCOPE, THROWING_REQUEST],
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
