# Reusable encrypted journal ports

Core #38, #41 and #47. This is a portable adaptation of the existing v1 private-room encrypted memory and journal interfaces, not a second native storage or permission system. Production composition must inject the qualified Rings canonicalJson encoder; the AAD, v1 record fields, SHA-256 ciphertext locator and AES-GCM-256 remain unchanged. The existing public disclosure-policy engine remains the source of truth for destination inventory, not this module.

The host resolves keys only after current authenticated scope and grant/epoch checks, including historical-key eligibility. Bind each resolver instance to the exact authenticated operation, original/current grant and policy revision; re-resolve around asynchronous storage and decode. A host-level atomic disclosure/admission fence is still required. Historical records can remain retained without authorizing decryption. No plaintext fallback; a write denied after storage may leave an uncommitted orphan ciphertext. Do not treat the object reference as a committed accepted-memory receipt.

Source lineage: native reusable memory ports (original blob 1983de87eef21ecb464883de28540f4ceb88465b), journal method boundary (b8efc2168e23f0567ff655e90e71bc11b6eff0b9), and room selector/checkpoint contract (d1aaba54a03bbc834c78cdc76689093707d26c0b). Canonicalization reference Rings codec blob 79230957dd2b46744108d26afc69c347f3ceaf33. New adaptation and test source, no third-party code or production data. Apache-2.0 repo terms, maintainer source/attribution and export mapping review required.

Run from protocol:

    node --experimental-strip-types --test spawn-backend/tests/encrypted-journal.node.test.mjs

Eight actual WebCrypto/file-backed SQLite synthetic tests passed on Node 22.16.0 (with --experimental-sqlite) and isolated strict TS 5.8.3. Removing the async rechecks fails four cases. Keys are generated test-only and held in the fixture across DB reopen; this is not actual key vault restart, native authorization, cross-host atomicity, provider qualification, or a new membership protocol. No production keys or journal rows. S1 owns native mounting, authenticated current/retained key resolver, actual accepted-episode commit and destination disclosure; Rings owns epoch/proof design.
