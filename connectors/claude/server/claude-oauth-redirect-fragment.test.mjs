// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OAuthError,
  createClaudeOAuth,
  redirectUriMatches,
} from "./claude-oauth.mjs";

const CODE_ID = "https://claude.ai/oauth/claude-code-client-metadata";

test("redirectUriMatches refuses fragments and userinfo even on an exact match", () => {
  // The port-relaxed loopback path already requires empty hash and no
  // credentials; an identical string must not bypass that through the
  // exact-match shortcut (RFC 6749 §3.1.2: no fragment in redirect_uri).
  assert.equal(
    redirectUriMatches(
      "http://localhost:27902/callback#frag",
      "http://localhost:27902/callback#frag",
    ),
    false,
  );
  assert.equal(
    redirectUriMatches(
      "http://user:pass@localhost:27902/callback",
      "http://user:pass@localhost:27902/callback",
    ),
    false,
  );
  assert.equal(
    redirectUriMatches(
      "http://localhost:27902/callback",
      "http://localhost:27902/callback",
    ),
    true,
  );
});

test("a loopback redirect_uri carrying a fragment is not an allowed redirect", async () => {
  const oauth = createClaudeOAuth({
    fetch: async () =>
      new Response(
        JSON.stringify({
          client_id: CODE_ID,
          redirect_uris: ["http://localhost:27902/callback#frag"],
          grant_types: ["authorization_code"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
        { headers: { "content-type": "application/json" } },
      ),
  });
  await assert.rejects(
    oauth.resolveMetadataClient(CODE_ID),
    (err) => err instanceof OAuthError && err.code === "invalid_client",
  );
});
