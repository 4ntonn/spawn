import { describe, expect, it } from "vitest";
import { noSecrets } from "../src/common";

describe("noSecrets npm access token shape", () => {
  it("refuses a bare npm access token like the other unlabeled credential shapes", () => {
    const token = `npm_${"A1".repeat(18)}`;
    expect(noSecrets(`publish with ${token} today`)).toBe(false);
    expect(noSecrets(`"${token}"`)).toBe(false);
    expect(noSecrets(`${token}.`)).toBe(false);
  });

  it("keeps short npm_ identifiers and ordinary prose working", () => {
    expect(noSecrets(`npm_${"A1".repeat(17)} captions`)).toBe(true);
    expect(noSecrets("npm_install and the npm registry are ordinary words")).toBe(true);
  });
});
