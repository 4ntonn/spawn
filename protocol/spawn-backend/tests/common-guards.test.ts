import { describe, expect, it } from "vitest";
import { runInNewContext } from "node:vm";
import { canonical, hash, noSecrets, publicErrorFields, remoteDomainError } from "../src/common";

describe("common.ts guards", () => {
  it("noSecrets rejects hyphenated sk- API keys, RFC 6750 Bearer tokens, and non-string values", () => {
    expect(noSecrets("ordinary text about sk-test short ids")).toBe(true);
    expect(noSecrets("use sk-proj-AbCdEf1234567890")).toBe(false);
    expect(noSecrets("key=sk-ant-api03-1234567890abcdef")).toBe(false);
    expect(noSecrets("Authorization: Bearer ab+/cd1234567890==")).toBe(false);
    expect(noSecrets("Authorization: Bearer a~b/c+d1234567890=")).toBe(false);
    expect(noSecrets(null as never)).toBe(false);
    expect(noSecrets(undefined as never)).toBe(false);
  });

  it("noSecrets rejects an Authorization Basic credential like a Bearer token", () => {
    // Basic credentials are base64 user:password; the Bearer alternative
    // refused that header shape while the same header with Basic passed.
    expect(noSecrets("Authorization: Basic Zm9vYmFyOmJhenF1eA==")).toBe(false);
    expect(noSecrets("authorization: basic Zm9vYmFyOmJhenF1eA==")).toBe(false);
    expect(noSecrets('"authorization": "Basic Zm9vYmFyOmJhenF1eA=="')).toBe(false);
    // Ordinary prose about the scheme and redacted markers still pass.
    expect(noSecrets("basic authentication is required for this endpoint")).toBe(true);
    expect(noSecrets("Authorization: Basic redacted")).toBe(true);
    expect(noSecrets("Authorization: Basic placeholder")).toBe(true);
  });

  it("noSecrets rejects unlabeled Stripe, GitHub and AWS credential shapes the mods/backrooms checkers refuse", () => {
    expect(noSecrets(`use sk_live_${"a1".repeat(12)} here`)).toBe(false);
    expect(noSecrets(`use sk_test_${"b2".repeat(12)} here`)).toBe(false);
    expect(noSecrets(`use pk_live_${"c3".repeat(12)} here`)).toBe(false);
    expect(noSecrets(`use pk_test_${"c3".repeat(12)} here`)).toBe(false);
    expect(noSecrets(`use rk_live_${"d4".repeat(12)} here`)).toBe(false);
    expect(noSecrets(`use rk_test_${"d4".repeat(12)} here`)).toBe(false);
    expect(noSecrets(`token ghp_${"c3".repeat(18)}`)).toBe(false);
    expect(noSecrets(`token gho_${"c3".repeat(18)}`)).toBe(false);
    expect(noSecrets(`token github_pat_${"d4".repeat(14)}`)).toBe(false);
    expect(noSecrets(`key AKIA${"E5".repeat(8)}`)).toBe(false);
    expect(noSecrets(`key ASIA${"E5".repeat(8)}`)).toBe(false);
    // Short lookalikes and ordinary prose still pass.
    expect(noSecrets("sk_live_short and ghp_short ids")).toBe(true);
    expect(noSecrets("ordinary text about tokens and keys")).toBe(true);
  });

  it("noSecrets matches AWS key ids case-sensitively, like the mods/backrooms checkers", () => {
    // AWS key ids are upper-case. Real lower-case hostnames such as
    // asianamericanstudies.cornell.edu are four letters plus 16 more, and must pass.
    expect(noSecrets("Source: https://asianamericanstudies.cornell.edu/about-us")).toBe(true);
    expect(noSecrets("akiaexamplelowercase and asiaexamplelowercase")).toBe(true);
    expect(noSecrets(`key ASIA${"E5".repeat(8)}`)).toBe(false);
  });

  it("noSecrets rejects generic values under the other canonical secret labels", () => {
    // A generic value has no recognizable credential shape, so the label is
    // the only thing that can refuse it. client_secret / auth_token /
    // refresh_token / private_key / a bare secret are the same pasted-config
    // leak as api_key and must not pass just because the label differs.
    expect(noSecrets("client_secret=a1b2c3d4e5f6a7b8")).toBe(false);
    expect(noSecrets("secret: a1b2c3d4e5f6a7b8")).toBe(false);
    expect(noSecrets("auth_token=a1b2c3d4e5f6a7b8")).toBe(false);
    expect(noSecrets("refresh_token: a1b2c3d4e5f6a7b8")).toBe(false);
    expect(noSecrets("private_key=a1b2c3d4e5f6a7b8")).toBe(false);
    // Short values and prose mentioning the label still pass.
    expect(noSecrets("secret: short")).toBe(true);
    expect(noSecrets("the secret ingredient is love and patience")).toBe(true);
    expect(noSecrets("client_secret is required in the config")).toBe(true);
    // Pasted JSON/YAML quotes the label, so the closing quote sits between
    // the label and the colon; *_secret labels (webhook_secret, app_secret)
    // and secret_key are the same leak, and \bsecret alone cannot match
    // after an underscore.
    expect(noSecrets('"client_secret": "a1b2c3d4e5f6"')).toBe(false);
    expect(noSecrets("'webhook_secret': 'a1b2c3d4e5f6a7b8'")).toBe(false);
    expect(noSecrets("webhook_secret=a1b2c3d4e5f6a7b8")).toBe(false);
    expect(noSecrets("app_secret=a1b2c3d4e5f6a7b8")).toBe(false);
    expect(noSecrets("secret_key=a1b2c3d4e5f6a7b8")).toBe(false);
    // Short quoted values, redacted/placeholder markers and prose still pass.
    expect(noSecrets('"client_secret": "short"')).toBe(true);
    expect(noSecrets('"client_secret": "redacted"')).toBe(true);
    expect(noSecrets("webhook_secret=redacted")).toBe(true);
    expect(noSecrets('"secret": "placeholder"')).toBe(true);
    expect(noSecrets("webhook_secret is required in the config")).toBe(true);
    // The closing quote must match the opening one: a value containing the
    // other quote character is still one quoted value, not a short prefix.
    expect(noSecrets("\"password\": \"o'brien12345\"")).toBe(false);
    expect(noSecrets("'password': 'say\"hi123456'")).toBe(false);
  });

  it("noSecrets rejects generic values under the AWS secret-access-key and session-token labels", () => {
    // aws_secret_access_key / secret_access_key / session_token are the
    // canonical AWS config labels. The bare-secret alternative cannot
    // reach them: after "secret" it allows only an optional "key", so
    // "_access_key" (and the underscore before "secret", which defeats
    // the word boundary) left a pasted AWS credential unrefused, and
    // session_token was not a listed label at all.
    expect(noSecrets("aws_secret_access_key = a1b2c3d4e5f6a7b8")).toBe(false);
    expect(noSecrets("secret_access_key=a1b2c3d4e5f6a7b8")).toBe(false);
    expect(noSecrets('"aws_secret_access_key": "a1b2c3d4e5f6a7b8"')).toBe(false);
    expect(noSecrets("aws_session_token = a1b2c3d4e5f6a7b8")).toBe(false);
    expect(noSecrets("session_token: a1b2c3d4e5f6a7b8")).toBe(false);
    // Short values, markers and prose mentioning the labels still pass.
    expect(noSecrets("aws_secret_access_key = short")).toBe(true);
    expect(noSecrets("aws_secret_access_key = redacted")).toBe(true);
    expect(noSecrets("the secret access key is required in the config")).toBe(true);
    expect(noSecrets("session_token is required in the config")).toBe(true);
  });

  it("noSecrets refuses a quoted multi-word passphrase under a secret label", () => {
    // A quoted value is one pasted config value, so the whole quoted
    // string — spaces included — is measured against the 8-character
    // threshold, not just its first whitespace-free run.
    expect(noSecrets('"password": "correct horse battery staple"')).toBe(false);
    expect(noSecrets("'client_secret': 'my secret phrase here'")).toBe(false);
    expect(noSecrets('"password": "ab cd ef"')).toBe(false);
    expect(noSecrets('"password": "abcdefgh"')).toBe(false);
    expect(noSecrets("\"password\": \"o'brien has a horse\"")).toBe(false);
    expect(noSecrets("'password': 'say \"hi\" to me now'")).toBe(false);
    // Below the threshold in total, an exact placeholder marker, and a
    // short quoted value next to a long quoted string still pass.
    expect(noSecrets('"password": "ab cd"')).toBe(true);
    expect(noSecrets('"password": "placeholder"')).toBe(true);
    expect(noSecrets('"password": "short", "note": "some long prose here"')).toBe(true);
    // An unterminated quoted value (a truncated paste) is still refused
    // once it reaches the threshold — the closing quote is optional, not
    // the measurement — while an unterminated exact placeholder still passes.
    expect(noSecrets('"password": "abcdefgh')).toBe(false);
    expect(noSecrets("'password': 'abcdefgh")).toBe(false);
    expect(noSecrets('"password": "correct horse battery')).toBe(false);
    expect(noSecrets('"password": "placeholder')).toBe(true);
  });

  it("noSecrets refuses a quoted value split by an escaped quote under a secret label", () => {
    // An escaped quote inside the value is one escaped character, not the
    // end of the value: the whole value is still measured against the
    // 8-character threshold, in both quote styles.
    expect(noSecrets("\"password\": \"abcd\\\"efghij\"")).toBe(false);
    expect(noSecrets("'password': 'abcd\\'efghij'")).toBe(false);
    // A first segment under 8 characters is still refused once the escaped
    // remainder pushes the whole value past the threshold.
    expect(noSecrets("\"password\": \"abc\\\"defghij\"")).toBe(false);
    // Below the threshold in total, a value with an escaped quote still passes.
    expect(noSecrets("\"password\": \"ab\\\"cd\"")).toBe(true);
    expect(noSecrets("'password': 'ab\\'cd'")).toBe(true);
  });

  it("noSecrets refuses a password carried in URL userinfo, which has no secret label", () => {
    expect(noSecrets("connect with postgres://app:s3cret-pass@db.example.com/app")).toBe(false);
    expect(noSecrets("https://deploy:hunter2hunter2@example.com/hook")).toBe(false);
    expect(noSecrets("redis://default:p%40ssw0rd-value@cache.example.com:6379/0")).toBe(false);
    expect(noSecrets("amqp://guest:guest-password@mq.example.com/vhost")).toBe(false);
    expect(noSecrets("redis://:only-password@cache.example.com:6379/0")).toBe(false);
    expect(noSecrets("postgres://app:placeholder1@db.example.com/app")).toBe(false);
    expect(noSecrets("https://user@example.com/account")).toBe(true);
    expect(noSecrets("ssh://git@github.com/Spawn-Backrooms/spawn.git")).toBe(true);
    expect(noSecrets("https://example.com:8080/path")).toBe(true);
    expect(noSecrets("postgres://app:short@db.example.com/app")).toBe(true);
    expect(noSecrets("postgres://app:redacted@db.example.com/app")).toBe(true);
    expect(noSecrets("postgres://app:placeholder@db.example.com/app")).toBe(true);
    expect(noSecrets("postgres://app:changeme@db.example.com/app")).toBe(true);
    expect(noSecrets("see https://example.com/docs?next=/a:b@c for details")).toBe(true);
    expect(noSecrets("postgres://app:p@ssw0rd-long@db.example.com/app")).toBe(false);
    expect(noSecrets("//app:s3cret-pass@db.example.com/app")).toBe(false);
    const user = encodeURIComponent("user@corp");
    const pass = encodeURIComponent("p@ss/w#rd?long");
    expect(noSecrets(`postgres://${user}:${pass}@db.example.com/app`)).toBe(false);
  });

  it("noSecrets refuses a bare JWT, the same credential it refuses after Bearer", () => {
    const jwt = `eyJ${"a1".repeat(10)}.${"b2".repeat(10)}.${"c3".repeat(10)}`;
    expect(noSecrets(`session ${jwt} here`)).toBe(false);
    expect(noSecrets(`"${jwt}"`)).toBe(false);
    expect(noSecrets(`${jwt}.`)).toBe(false);
    // A five-segment JWE matches on its first three segments.
    expect(noSecrets(`${jwt}.${"d4".repeat(10)}.${"e5".repeat(10)}`)).toBe(false);
    // Short or two-segment dotted strings are not a credential shape.
    expect(noSecrets("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0")).toBe(true);
    expect(noSecrets("eyJshort.short.short")).toBe(true);
    expect(noSecrets("ordinary dotted.text.here and eyJ alone")).toBe(true);
  });

  it("remoteDomainError enforces non-retryable BETA_TOKEN_REQUIRED without details and trims padded codes", () => {
    const withoutDetails = remoteDomainError(
      402,
      { code: "BETA_TOKEN_REQUIRED", retryable: true },
      "FALLBACK",
    );
    expect(withoutDetails.code).toBe("BETA_TOKEN_REQUIRED");
    expect(withoutDetails.retryable).toBe(false);
    expect(withoutDetails.envelope).toEqual({ retryable: true });
    expect(publicErrorFields(withoutDetails)).toEqual({
      message: "BETA_TOKEN_REQUIRED",
      retryable: true,
    });
    const unflagged = remoteDomainError(
      404,
      { code: "NOT_FOUND" },
      "REMOTE_ERROR",
    );
    expect(unflagged.envelope).toBeUndefined();

    const padded = remoteDomainError(
      402,
      { code: "  BETA_TOKEN_REQUIRED  ", retryable: true, details: { shortfall: 10 } },
      "FALLBACK",
    );
    expect(padded.code).toBe("BETA_TOKEN_REQUIRED");
    expect(padded.retryable).toBe(false);

    const nonPlainDetails = remoteDomainError(
      502,
      { code: "UPSTREAM_FAIL", retryable: true, details: new Date("2026-12-01T00:00:00Z") },
      "FALLBACK",
    );
    expect(nonPlainDetails.envelope).toBeUndefined();
    expect(nonPlainDetails.retryable).toBe(true);
  });

  it("canonical matches JSON.stringify for boxed primitives and throws TypeError on cyclic toJSON wrappers", () => {
    expect(canonical(new Number(42))).toBe("42");
    expect(canonical(new Number(NaN))).toBe("null");
    expect(canonical(new Boolean(true))).toBe("true");
    expect(canonical(new Boolean(false))).toBe("false");
    expect(canonical(new String("hi"))).toBe('"hi"');
    expect(() => canonical(Object(1n))).toThrow(TypeError);
    expect(hash({ n: new Number(42) })).toBe(hash({ n: 42 }));

    const cyclicToJson: Record<string, unknown> = {};
    cyclicToJson.toJSON = () => ({ self: cyclicToJson });
    expect(() => canonical(cyclicToJson)).toThrow(TypeError);
  });

  it("noSecrets refuses aws_secret_access_key and passwd labels", () => {
    expect(noSecrets("aws_secret_access_key=a1b2c3d4e5f6a7b8")).toBe(false);
    expect(noSecrets('"aws_secret_access_key": "a1b2c3d4e5f6a7b8"')).toBe(false);
    expect(noSecrets("secret_access_key: a1b2c3d4e5f6a7b8")).toBe(false);
    expect(noSecrets("passwd=a1b2c3d4e5f6a7b8")).toBe(false);
    expect(noSecrets('"passwd": "correct horse battery staple"')).toBe(false);
    expect(noSecrets('"aws_secret_access_key": "redacted"')).toBe(true);
    expect(noSecrets("passwd: short")).toBe(true);
    expect(noSecrets("passwd is required in the config")).toBe(true);
  });

  it("noSecrets refuses an unlabeled Slack token, which has no secret label", () => {
    expect(noSecrets(`use xoxb-${"1".repeat(12)}-${"a1".repeat(12)} here`)).toBe(false);
    expect(noSecrets(`use xoxp-${"2".repeat(12)}-${"b2".repeat(12)} here`)).toBe(false);
    expect(noSecrets(`use xapp-1-${"A1".repeat(6)}-${"3".repeat(12)}-${"c3".repeat(16)} here`)).toBe(false);
    expect(noSecrets(`use xoxe.xoxb-1-${"d4".repeat(16)} here`)).toBe(false);
    expect(noSecrets(`use xoxe-1-${"e5".repeat(16)} here`)).toBe(false);
    // Short suffixes and prose mentioning a prefix are not a credential shape.
    expect(noSecrets("xoxb-short and xapp-1 ids")).toBe(true);
    expect(noSecrets("ordinary text about Slack bot tokens")).toBe(true);
  });

  it("noSecrets refuses an unlabeled Google API key, which has no secret label", () => {
    // The documented Google API key shape is AIza plus 35 URL-safe
    // characters; pasted bare into a plan or conversation it is the same
    // credential the api_key label clause already refuses when labeled.
    expect(noSecrets(`use AIza${"a1-_".repeat(8)}abc here`)).toBe(false);
    expect(noSecrets(`"AIza${"b2".repeat(17)}c"`)).toBe(false);
    expect(noSecrets(`key=AIza${"c3".repeat(17)}d`)).toBe(false);
    // Short lookalikes, the lower-case spelling and prose still pass.
    expect(noSecrets(`AIza${"a1".repeat(10)} short`)).toBe(true);
    expect(noSecrets(`aiza${"a1".repeat(17)}b lower`)).toBe(true);
    expect(noSecrets("ordinary text about AIza prefixes and Google keys")).toBe(true);
  });

  it("noSecrets refuses consolidated bare provider credentials without false positives", () => {
    const bareSecrets = [
      "-----BEGIN PGP PRIVATE KEY BLOCK-----",
      `whsec_${"a1B2".repeat(5)}`,
      `hooks.slack.com/services/T00000001/B00000002/${"aB3c".repeat(6)}`,
      `discord.com/api/webhooks/123456789012345678/${"xy9Z_".repeat(11)}`,
      `SG.${"a1B2c3D4e5F6g7H8i9J0kL"}.${"m1N2o3P4q5R6s7T8u9V0wX1yZ2a3B4c5D6e7F8g9H0i"}`,
      `123456789:${"aB1c_".repeat(7)}`,
      `hf_${"aB1c".repeat(9)}`,
      `gsk_${"aB1c".repeat(13)}`,
      `glpat-${"aB1c-".repeat(4)}z9`,
      `npm_${"aB1c".repeat(9)}`,
      `pypi-${"aB1c_".repeat(11)}`,
      `dop_v1_${"0123456789abcdef".repeat(4)}`,
      `xai-${"aB1c".repeat(12)}`,
      `pplx-${"aB1c".repeat(12)}`,
      `figd_${"aB1c".repeat(10)}`,
      `ntn_${"aB1c".repeat(10)}`,
    ];
    for (const s of bareSecrets) {
      expect(noSecrets(`config uses ${s}`), s).toBe(false);
    }
    expect(noSecrets("Discuss Slack, Discord, GitLab, npm, Figma, Notion, and Anthropic safely.")).toBe(true);
  });
});


it("canonical rejects native BigInt wrappers across realms without trusting valueOf", () => {
  const overridden = Object(1n);
  overridden.valueOf = () => 1;
  for (const value of [Object(1n), overridden, runInNewContext("Object(1n)")]) {
    expect(() => JSON.stringify(value)).toThrow(TypeError);
    expect(() => canonical(value)).toThrow(TypeError);
    expect(() => canonical({ nested: value })).toThrow(TypeError);
  }
  const impostor = Object.create(BigInt.prototype);
  expect(canonical(impostor)).toBe(JSON.stringify(impostor));
  const serializable = Object.assign(Object(1n), { toJSON: () => "1" });
  expect(canonical(serializable)).toBe(JSON.stringify(serializable));
});
