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

The historical kernel imports the pure resolver directly; only the synthetic corpus is exposed, not its native acquisition/authorization producer. Host-specific paper tests remain in native authority work; the public kernel tests are not proof of mounted session or storage behavior. Existing public common.ts is retained to avoid overwriting approved public semantics. Source inventory records that canonical hash normalization differs from the native revision on undefined values; full clean public test execution is required before parity acceptance. bs58 6.0.0 and base-x 5.0.1 are locked with integrity hashes copied from the existing public token dependency lock; their use here is only public-key encoding. Source licenses: Apache-2.0; see THIRD_PARTY_NOTICES.md for dependencies.

No live signing, custody keys, exchange credentials, external transport or provider placement is exposed. No production admission, real portfolio evaluation, real funds or deployment. Human DCO and independent review required.
