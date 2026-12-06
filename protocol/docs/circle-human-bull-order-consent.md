# Circle consent for an original native Bull order

Status: source-only companion to the existing human Circle enrollment and Bull buyer composition. It has synthetic provider/native-host tests against real, file-backed SQLite. It does not mount a native route, browser SDK ceremony or production approval adapter. Off-chain commercial consent does not authorize spending or qualify a transaction for submission.

`CircleHumanBullOrderConsent` accepts an authenticated host subject and one quoted order locator: `role`, `installation_id`, and `order: { conversation_id, quote_id }`. It binds the native owner's exact approval message and terms to the current verified mainnet EOA enrollment. The owner/project, installation, role, wallet, quote digest and grant epoch must remain the same for fresh consent operations. Callers cannot supply an arbitrary message or transaction.

## API and durable state

The host supplies its durable SQLite `SqlLike` store, synchronous atomic transaction function, existing `CircleHumanWalletProvisioning`, trusted native approval port and clock. Every process must share the same durable store and transaction authority. The new `bull_circle_order_consents_v1` table records one original signing ceremony and its native apply outcome; the existing native approval and financial journals retain their authority.

| Method | Behavior |
| --- | --- |
| `create(subject, input)` | Pins the original native message, terms, enrollment and trace. Claims one Circle sign-message POST before dispatch. A repeated call reuses the retained original; an ambiguous reply remains held. |
| `presentation(subject, input)` | Rechecks current eligibility and the original pending Circle challenge. After all awaited checks, atomically rechecks the original request/challenge and pending state before returning its ID, exact message and temporary SDK credentials with a `no-store` requirement. |
| `retainResult(subject, input, challengeId, result)` | Asynchronously rejects malformed results. Accepts only `SIGN_MESSAGE` / `COMPLETE` with `data.signature`, matching the retained original challenge. Verifies the exact textual EIP-191 message, low-s signature and enrolled signer before retention. |
| `apply(subject, input)` | Durably claims one native approval mutation before awaiting the existing native verifier. Retains an authenticated original receipt when available; a missing or failed reply remains unknown. |
| `status(subject, input)` | Returns redacted original facts after fresh owner/session/enrollment authentication. It does not require a new unexpired native challenge. |
| `reconcile(subject, input)` | Uses the optional read-only native receipt lookup for an unknown original apply, including after quote expiry. Missing or unavailable lookup leaves the original held. |

All methods return Promises. Ordinary summaries contain request/order identity, role, state, original receipt when known, and `spendingAuthorized: false`. They do not return the raw signature or credentials. Only `presentation` provides temporary credentials; the mounting route and UI must honor its `no-store` requirement and avoid logging or persisting them.

The retained progression is `reserved` → `awaiting_provider` → `awaiting_user` → `signature_retained` → `native_outcome_unknown` → `approved`. `awaiting_provider` is claimed before the external signing request, and `native_outcome_unknown` before the native approval call. Neither state permits an automatic replacement or mutation retry. An authentic late provider challenge ID or native receipt is retained even when the requesting session has meanwhile lost disclosure authority; current checks still gate the returned result. An SDK signature alone never creates a native approval receipt.

## Trusted native port

`CircleBullNativeApprovalHost` is a private host implementation, never a browser-supplied object. It preserves the existing `NativeBullApprovals.owner("challenge" / "approve")` seam:

- `challenge(subject, input)` delegates to the native preview and adds its authenticated canonical owner/project and current installation epoch. Native selection, fee-quote verification, proof-admission rules, exact message formatting and current authorization remain native responsibilities. Reauthorize after asynchronous work.
- `approve(subject, inputWithSignature)` delegates to the existing native signature verifier and approval persistence. It must recheck current session and grant authority at the write; a previously returned preview is insufficient. This port does not sign or submit a financial transaction.
- Optional `lookupOriginalReceipt(subject, original)` independently authenticates the same original owner/project and reads the existing committed native record. It verifies the retained quote, exact message, historical epoch and stored signature using the native formatter/verifier, then rechecks authorization and row snapshots after awaits. It returns only the original receipt or `null`.

Historical lookup must not use a fresh unexpired challenge as its proof: the required case is a committed approval whose reply was lost before quote expiry. A missing row or unavailable lookup proves no absence of effect and cannot release the once-claimed apply. This companion declares the port but does not implement that native lookup or create another native approval ledger.

Native mounting must preserve the composed trusted origin/room resolver, current-authority checks, proof holds and operations/recovery ports. Constructor or route changes belong to that existing composition. The browser integration must own its SDK lifecycle, explicitly refresh account/session configuration, serialize ceremonies, fence callbacks by the original challenge and current account/generation, and enforce a per-ceremony timeout. SDK callbacks are authenticated client relays, not provider creation attestations.

## Qualification and remaining work

Run from `protocol` on Node 24 or newer:

```sh
npx vitest run spawn-backend/tests/circle-human-bull-order-consent.test.ts
npm run check
```

The focused suite exercises both parties, concurrent connections, restart and a new session, lost provider replies, late responses after revocation/expiry, native-binding changes, authorization races, invalid SDK envelopes/signatures, unknown native apply, historical receipt recovery, corrupt retained rows and testnet-enrollment refusal. A second SQLite connection consumes a presentation while its final native check is delayed; the first connection must withhold credentials and preserve the original unknown approval outcome. Native preview/approval/lookup and Circle responses are synthetic; the test repeats the native message fixture rather than executing the actual native formatter.

Remaining gates are independent review, native adapter and historical lookup implementation, tests against the actual native authorization/formatter/persistence path, mounted restart/race recovery, browser SDK lifecycle and served-origin provider qualification, and genuine human contribution certification. Public source acceptance, native mounting, production deployment and permission for financial operations are separate decisions. No live provider or chain call is required by these tests.
