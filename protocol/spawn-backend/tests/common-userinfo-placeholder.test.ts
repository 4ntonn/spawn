import { describe, expect, it } from "vitest";
import { noSecrets } from "../src/common";

describe("credential-bearing URL authority", () => {
  it("requires the whole password before the last at-sign to be a placeholder", () => {
    for (const password of [
      "example@actual-password",
      "redacted@actual-password",
      "placeholder@actual-password",
      "changeme@actual-password",
      "example%40actual-password",
      "%65xample%40actual-password",
      "%61ctual-password",
      "actual%ZZpassword",
    ]) {
      for (const prefix of ["https:", "ssh:", ""]) {
        expect(
          noSecrets(`${prefix}//user:${password}@host.invalid/path`),
          password,
        ).toBe(false);
      }
    }
  });

  it("preserves exact placeholders, short values and authorities without passwords", () => {
    for (const password of [
      "example",
      "redacted",
      "placeholder",
      "changeme",
      "REDACTED",
      "%65xample",
      "%72edacted",
      "short12",
    ]) {
      expect(
        noSecrets(`https://user:${password}@host.invalid/path`),
        password,
      ).toBe(true);
    }
    for (const text of [
      "https://host.invalid:8443/path",
      "ssh://user@host.invalid/path",
      "https://host.invalid/path?next=user:actual-password@elsewhere",
      "https://host.invalid/path#user:actual-password@elsewhere",
      "See user@example.invalid for a public contact.",
    ]) {
      expect(noSecrets(text), text).toBe(true);
    }
  });
});
