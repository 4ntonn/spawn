import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import {
  coordinatorPlanningContract,
  coordinatorPlanningPrompt,
  type CoordinatorPlanOutputContract,
} from "../src/core/coordinator-contract";

describe("coordinatorPlanningPrompt outputContract validation", () => {
  it("rejects falsy non-undefined values and unhashable objects with 422 COORDINATOR_PLAN_INVALID", () => {
    const circular: Record<string, unknown> = {
      kind: "coordinator_plan_json_v2",
      room_kind: "coding",
      max_steps: 2,
    };
    circular.self = circular;

    const throwingGetter = Object.defineProperty({}, "kind", {
      enumerable: true,
      get() {
        throw new TypeError("getter failed");
      },
    });
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();

    const invalidContracts = [
      null,
      false,
      "",
      0,
      {
        kind: "coordinator_plan_json_v2",
        room_kind: "coding",
        max_steps: 2n,
      },
      circular,
      throwingGetter,
      revocable.proxy,
    ];

    for (const bad of invalidContracts) {
      let caught: unknown;
      try {
        coordinatorPlanningPrompt(
          "Review the patch",
          "coding",
          "5000",
          "1000",
          bad as unknown as CoordinatorPlanOutputContract,
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect((caught as DomainError).code).toBe("COORDINATOR_PLAN_INVALID");
      expect((caught as DomainError).status).toBe(422);
    }
  });

  it("still accepts undefined and a matching outputContract", () => {
    const legacyPrompt = coordinatorPlanningPrompt(
      "Review the patch",
      "coding",
      "5000",
      "1000",
    );
    expect(legacyPrompt).toContain('"type":"complete"');

    const contract = coordinatorPlanningContract("coding", "5000", "1000");
    const strictPrompt = coordinatorPlanningPrompt(
      "Review the patch",
      "coding",
      "5000",
      "1000",
      contract,
    );
    expect(strictPrompt).toContain("without an action wrapper");
  });
});
