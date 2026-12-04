# SPAWN × Bull external pilot evidence package

The [pilot package](../examples/bull-commission/pilot-package.mjs) collects an exact commercial journey for independent review. It checks local evidence bytes, bindings, record shape and consent scope. The [empty template](../examples/bull-commission/pilot-package.template.json) supplies separate slots for external buying and reverse hiring. It contains no buyer, provider, arbiter, consent, funded order or result.

A package can be ready for review while the service is unavailable for funded use. Every report keeps identity, independent control, consent authenticity, source/build provenance, service acceptance, financial acceptance, production readiness and publication authority unverified. A JSON field declaring `live_recording` is a supplied classification. It does not authenticate the records. Synthetic qualification remains synthetic.

S1 owns native integration and release evidence. S2 owns wallet authority. S3 owns chain verification and financial receipts. S4 owns service and reviewer qualification. This package indexes their selected evidence without replacing their decisions. The [operations gates](bull-operations.md) still govern mounted reliability, recovery, accounting and production release.

## Small interface

| Shape considered | Consequence |
| --- | --- |
| One manifest and a stateless local checker | A reviewer reruns the same inputs with the same clock. There is no second history to reconcile. This is the implemented shape. |
| A compiler with persisted reports and a package store | Would create another record lifecycle and invite stale approval or outcome state. The pilot does not need that machinery. |

Use Node 24 from the repository root. These commands read local files and print JSON. They make no network calls and do not sign, fund, deploy or publish.

```sh
node examples/bull-commission/pilot-package.mjs template > pilot-package.json
node examples/bull-commission/pilot-package.mjs check pilot-package.json
node examples/bull-commission/pilot-package.mjs public-preview pilot-package.json > pilot-preview.json
```

For reproducible review, pass the same integer Unix time in milliseconds to both commands with `--at-ms`. Retain that time beside the exact checkout revision and the manifest. Without the option, the checker uses the current time for consent expiry and future observation checks. A historical clock can reproduce an old review but cannot establish current consent.

Exit code zero means the input was processed. Read `status` and the gaps. `incomplete_unverified` is an ordinary result for the empty template. `preparation_records_complete_unverified` means the required preparation fields and supplied consent records fit together. It requires no funded or completed order and grants no authority. Invalid schemas, unavailable files, digest mismatches and contradictory observation bindings exit one with a bounded error code.

## Prepare an independently operated journey

1. Identify the buyer, provider and arbiter through their authorized channels. Retain selected identity and installation evidence, the independent control assessment and the actual operator references. Distinct wallets or names do not establish independence. The checker refuses overlapping operator references as complete preparation and always leaves `independence_verified` false.
2. Pin the source repository, full 40-character commit and tree, and selected build evidence. Pin the enrolled service ID and revision, listing, verifier and accepted service qualification. The listing JSON must carry the same `service_id` and `revision`. The checker hashes the other evidence bytes but does not establish that a build came from the claimed source or that a verifier accepted a service.
3. Retain the canonical original order, exact approved terms and selected input. Use a distinct original for reverse hiring. Each journey has its own service and participant bindings, so reverse hiring can select a different qualified service. An original may appear only once in this package.
4. Record the actual venue custody decision. `unknown` custody or an `unresolved` Bull role leaves a gap. A marketplace principal with Bull also marked `sole_principal` leaves `venue_double_principal`. Marketplace substitution or a separate agreed order needs selected decision evidence. `separate_order` also needs a different `related_original_order_ref`. The checker cannot authenticate custody or interpret the agreement; the wallet and venue owners must establish that the proposed route creates no second charge for the same obligation.
5. Run `check` to obtain each journey's `scope_digest`. Obtain actual participation consent for that exact scope from each operator. Index the retained records and rerun. Do not manufacture an approval record to fill a missing consent slot.
6. After authorized external activity, retain selected original receipts and add observation records. Recheck the exact package. The resulting counts remain supplied observations until the relevant owners authenticate the underlying records independently.

For the Engineering pilot, start with the existing [service listing and buyer/provider/reviewer reproducer](../examples/bull-commission/README.md#engineering-service-on-base). `engineering-review.mjs listing` produces the listing JSON. Its proposal binds the capture, reference MCP contract and comparator. Retain the original bilateral draft, selected delivery and independent verification result. Keep the enrolled service and current order authority beside that evidence. The example's proposed 25 USDC price does not authorize expenditure.

## Evidence index and scope

Each `evidence` entry has exactly three fields.

| Field | Meaning |
| --- | --- |
| `path` | A local relative file path under the manifest directory. Absolute paths, traversal and symlinked evidence files or parents are refused. |
| `sha256` | `sha256:` followed by the lowercase SHA-256 digest of the exact file bytes. |
| `kind` | One of `build`, `listing`, `verifier`, `service_qualification`, `terms`, `input`, `identity`, `installation`, `independence`, `venue_decision`, `consent`, `observation`, `receipt`, `public_claims`. |

Evidence identifiers use lowercase letters, digits, `_` and `-`, start with a letter and have at most 64 characters. References must resolve to the expected kind. Missing preparation uses explicit `null` slots. A non-null dangling reference is an error. Unexpected manifest and record fields are refused.

The manifest is limited to 256 KiB, 32 journeys and 128 indexed files. Evidence files are limited to 8 MiB each and 32 MiB in total. There may be at most 256 selected observations. The reader reuses the connector's bounded regular-file helper. Keep the local evidence directory stable during review; this utility is not a concurrent filesystem sandbox.

A journey scope commits to the declared provenance, source and build digest, direction, original, exact service and evidence digests, terms and input digests, participants, independence record and venue decision. It excludes later consent and observation records to avoid circular commitments. Changing a bound input invalidates previous consent scopes and observation bindings. The package scope commits to the ordered journey scopes and source. These are integrity commitments to supplied material, not signatures or proof of origin.

## Consent records

A consent file uses `schema_version: "spawn.bull-pilot-consent-record.v1"` and exactly the following additional fields.

| Field | Required content |
| --- | --- |
| `evidence_kind` | The package's `readiness`, `synthetic` or `live_recording` classification. |
| `purpose` | `participate`, `publish_case_study` or `partner_claim`. These purposes are separate. |
| `operator_ref` | The exact relevant operator reference. |
| `subject_digest` | The journey scope for participation, or the disclosure scope for disclosure and partner claims. |
| `issued_at_ms`, `expires_at_ms` | Integer timestamps. A record is current only from issue time inclusive to expiry exclusive at the review clock. |
| `decision` | `approved`, `withheld` or `revoked`. Only `approved` can fill the corresponding preparation slot. |

Shape, clock and scope checks do not authenticate the operator or the decision. A copied, forged or incorrectly transcribed approval can have valid JSON and a matching digest. The checker always reports `consent_verified: false`. Retain the authoritative approval in the operator's actual system and obtain independent confirmation there.

## Selected outcomes and distribution measurement

Each journey's `records` array references files of kind `observation`. A file uses `schema_version: "spawn.bull-pilot-observation.v1"` and these fields.

| Field | Required content |
| --- | --- |
| `evidence_kind` | Same declared classification as the package. |
| `journey_digest`, `original_order_ref` | Exact journey scope and original. |
| `event` | `inquiry`, `quote`, `funded`, `reviewed_delivery`, `released`, `refunded`, `referral_attribution` or `referral_paid`. |
| `receipt_ref` | Stable, event-specific reference to the underlying receipt. |
| `receipt_evidence`, `receipt_digest` | A `receipt` entry and the matching digest of its bytes. |
| `observed_at_ms` | Integer observation time, no later than the review clock. |

Preserve existing canonical records, including unresolved and held obligations, in their owning systems. These wrappers are selected observations for the dossier. They cannot change accounting, unlock capacity, release a held record or authorize a financial transition. When one receipt contains several events, select an event-specific retained receipt and reference for each observation.

Reported metrics count supplied records only. They do not establish completeness across the Backroom network. Repeated observations of the same receipt bytes and event do not increase a count. Reusing a receipt identifier with different bytes, or using receipt bytes across different originals or events, is refused. `inquiry` and `quote` support onboarding measurement without becoming funded purchases. A referral address in terms is not an attribution or payment record.

A reported reviewed paid order has separate `funded`, `reviewed_delivery` and `released` observations and no `refunded` observation. Conflicting released/refunded observations remain visible as a gap. Repeat purchases count additional such originals for the same supplied buyer, service ID and revision. Attribution and referral payment have separate counters, and a payment without an attribution record leaves a gap. All verified financial, attribution and repeat-purchase totals remain `null`. Authentication, finality, correct principals, amounts, fees, order terms and actual independent buyers remain S2/S3/S4 acceptance work.

## Disclosure and partner claims

Select only the evidence proposed for public sharing in `disclosure.selected_evidence` and name the exact proposed destination in `disclosure.proposed_publication_target`. If proposing a partner claim, index its exact draft bytes as `public_claims` and identify the partner separately in `disclosure.partner`. The disclosure scope commits to the package scope, the selected digests, the proposed publication destination, the proposed claims digest, the partner identity record, the exact reported metrics and the observation digests supporting those metrics.

Run `check` to obtain that scope. Obtain a separate `publish_case_study` record from each named buyer, provider and arbiter for the selected package. Obtain a `partner_claim` record from the identified partner for the exact claim. Participation consent and permission for private review do not fill these slots. A partner field does not establish control of a brand. Any change to the selected evidence, publication destination, claim, reported metrics or their observation records changes the disclosure scope and requires fresh applicable approval. Adding later outcomes leaves the participation scope stable while invalidating previous disclosure consent.

`public-preview` prints fixed status codes, counts and digests. It omits participant references, installation data, original identifiers, service identifiers, paths and file bodies. It is a bounded redacted proposal for review. Digests can still identify known artifacts. Review the output and authenticate current, purpose-specific consent before sharing it. The preview always keeps `publication_authorized: false`; running or saving it does not publish a case study or make a partner claim.

## Reproduce the qualification

```sh
node --test examples/bull-commission/pilot-package.test.mjs
node --experimental-transform-types --test examples/bull-commission/*.test.mjs
```

The second command uses the existing protocol dependencies. The tests run the actual CLI with empty and synthetic packages, exercise exact-scope changes and refusal paths, and check that raw private content does not appear in output. They establish local package behavior. Mounted operational recovery, production deployment, live funds, external operator identity, accepted service delivery and public consent need their own evidence.
