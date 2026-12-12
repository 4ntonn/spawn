# Offline Markets research (Core #65)

This is a source opening of the existing deterministic paper ledger, exact rational accounting, risk policy, causal controls, as-of resolver and historical evaluation engine. All input, observation and authority fixtures are synthetic. These modules neither place orders nor sign transactions; no native session, provider, custody, scheduler or live-execution implementation is imported. Stock identities and eligibility data are data schemas, not capabilities. The source graph regression is defense-in-depth, not a JavaScript sandbox.

## Reproduce locally

Use Node >=24, the committed npm lock, and no exchange or wallet credentials:

```sh
cd protocol
npm ci --ignore-scripts
npm run check
npx --no-install vitest run spawn-backend/tests/trading-paper-kernel.test.ts spawn-backend/tests/trading-historical-evaluation-kernel.test.ts spawn-backend/tests/markets-offline-boundary.test.ts
```

The tests retain the existing pure paper and historical vectors, including future-quote rejection, first-fill selection, loss anchors, turnover, cost basis, serialized cursor recovery, strictly earlier within-partition controls, full-family inference and prospective risk. Historical decisions use event time AND first availability AND effective time. Execution observations are reserved for fill evaluation, not decision inputs. No future revisions may be selected at a historical decision cut; unknown availability is refused. This is not evidence of an economically profitable strategy or external data provenance.

## Closure and limitations

The historical kernel imports the pure resolver directly; only the synthetic corpus is exposed, not its native acquisition/authorization producer. Host-specific paper tests remain in native authority work; the public kernel tests are not proof of mounted session or storage behavior. Existing public common.ts is retained to avoid overwriting approved public semantics. The source inventory pins the public and native hash implementations separately. Native parity requires independent review. The public protocol lock already contains bs58 6.0.0 and base-x 5.0.1 with the required integrity hashes; their use here is public-key encoding. Source licenses: Apache-2.0; see THIRD_PARTY_NOTICES.md for dependencies.

No live signing, custody keys, exchange credentials, external transport or provider placement is exposed. No production admission, real portfolio evaluation, real funds or deployment. Human DCO and independent review required.


## Versioned offline hardening

The public candidate uses `risk-accounting.v2`, `historical-evaluation-kernel.v4` and `causal-controls.v2`. Reproduce earlier registrations and results with their original revision. Version 4 values native fee liabilities using execution prices available after the corresponding fill. Historical outputs and donor selection use code-unit order for identifiers and hashes across host locales.

- Paper mutation entrypoints validate plain data, exact fixture-mode provenance, the existing strict command and strategy schemas, bounded quote lists, and safe attempt identifiers before copying or applying a ledger change. Descriptor checks reject ordinary getters, functions, cycles and special dictionary keys; these checks are not a sandbox for hostile JS proxies. A plain-data node/depth ceiling is an additional public offline bound. Direct risk/decision entrypoints also reject foreign fixture labels.
- Settlement reselects the exact admitted quote from the hashed original input and recomputes the expected reservation, rejecting changed, dropped or duplicate pending bindings. The deterministic tie-break now uses code-unit order rather than host locale. This is a behavior change, not a migration of native stored attempts.
- Historical execution candidates must be available/effective at their actual fill and at the score cutoff. Native fee-asset identity is checked only against records known at that fill. Later fee-asset changes cannot retroactively refuse earlier fills. Unknown or expired evidence remains unavailable.
- The public library has no signer, provider placement or transport import. It does not authenticate a caller-supplied portfolio, historical record, or receipt as a native original.

Run the new dependency-free checks with `cd protocol && npm run test:markets-boundary`. They are also included in `npm run check`.

Verification at this candidate: Node 22.16.0 normal node:test entrypoint, 15/15 passed (9 input/quote checks, 6 clock/identity checks). All four helper/test blobs match the tested bytes. TAP log SHA-256 10eb756f3b76ec02a00a8309dcc797d8f0d4e8edd4e87651cfe41dd5f1a56a8d. Source-projected static scan of 18 exact source modules, 49 import references, and five injected live/network probes passed. New integrated paper and historical Vitest tests are committed but have not run; complete pinned Node >=24 typecheck/Vitest, independent reproduction, native versioned adoption and maintainer acceptance remain gates. No production authority or real funds.

## Deterministic causal oracle

`npm run test:markets-boundary` now also includes an independent single-pass quote-ranking and interval-intersection oracle. Run the new suite alone with `node --test spawn-backend/tests/markets-causal-oracle.test.mjs` from `protocol`. On Linux x86_64 / Node 22.16.0, the two exact helper blobs from `7f291ed1301122d036dee533bd592d835041ef82` passed four test groups: 4,096 quote sets, 4,096 execution clock sets, 4,096 fee identity sets, and noncanonical array-key controls. See `reproduction/markets-causal-oracle-20261201.json`. This validates synthetic helper predicates, not complete portfolio or historical inference. No runtime kernel change. The external 47-test approval is for `02c9b9fcdce8754d9340cf9718ae22b605dbc9af`, not this versioned candidate. On public main `cc6084ee` with the quote-narrowing correction, Node 24.19.0 passed the clean offline lockfile install, TypeScript check and 714 protocol tests (five skipped). The focused Markets suites passed all 52 tests, and the three standalone suites passed all 19 tests with the same oracle counts recorded above. Draft acceptance, native parity and canonical export remain with the maintainers.
