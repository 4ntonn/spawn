import { describe, expect, it } from "vitest";
import { originalScope } from "../src/core/research-exchange.mjs";

const base = () => ({
  assignment: { agenda_id: "agenda", question_id: "question", assignment_id: "assignment" },
  source: { room_ref: "private_a", project_ref: "project_a" },
  actor: { principal_ref: "owner_project_a", installation_ref: null, agent_ref: "agent_private_a" },
  original_key: "k_1",
});

describe("originalScope own-data and prototype guards", () => {
  it("rejects getter accessors on original_key that could cause TOCTOU scope forgery", () => {
    let reads = 0;
    const evil: Record<string, unknown> = {
      ...base(),
      get original_key() {
        reads++;
        return reads === 1 ? "k_1" : "forged_key";
      },
    };
    expect(() => originalScope(evil as never)).toThrow("RESEARCH_INVALID");
  });

  it("rejects getter accessors on actor that could forge principal_ref after validation", () => {
    let reads = 0;
    const evil: Record<string, unknown> = {
      ...base(),
      get actor() {
        reads++;
        return reads === 1
          ? { principal_ref: "owner_project_a", installation_ref: null, agent_ref: "agent_private_a" }
          : { principal_ref: "victim_principal", installation_ref: null, agent_ref: null };
      },
    };
    expect(() => originalScope(evil as never)).toThrow("RESEARCH_INVALID");
  });

  it("rejects custom prototypes and prototype-inherited scope fields", () => {
    const inherited = Object.create(base());
    expect(() => originalScope(inherited)).toThrow("RESEARCH_INVALID");

    class CustomEnvelope {
      assignment = base().assignment;
      source = base().source;
      actor = base().actor;
      original_key = "k_1";
    }
    expect(() => originalScope(new CustomEnvelope() as never)).toThrow("RESEARCH_INVALID");

    const nonEnum = base();
    Object.defineProperty(nonEnum, "original_key", {
      value: "k_1",
      enumerable: false,
      configurable: true,
    });
    expect(() => originalScope(nonEnum as never)).toThrow("RESEARCH_INVALID");
  });

  it("still accepts plain objects and null-prototype objects with extra envelope fields", () => {
    const withExtra = { ...base(), message_id: "m_1", sequence: 1 };
    const nullProto = Object.assign(Object.create(null), withExtra);
    expect(originalScope(withExtra as never)).toBe(originalScope(nullProto));
  });
});
