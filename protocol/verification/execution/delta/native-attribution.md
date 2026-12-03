# Attach a W6 certificate check to a selected Delta Git candidate

A receiver can retain a supplemental W6 execution receipt against a selected `formalization` original from the Delta v2 mission driver. The receiver independently resolves the mission plan and its selected release, recovers the original Git checkout, reads the marked certificate from a changed Lean file, and re-verifies the complete W6 stage receipt. The retained record identifies the exact native candidate, source receipt, proof, assignment and `pass` or `reject` result.

The driver and checkout APIs exercised here are from [Core #473 at a142302](https://github.com/Spawn-Backrooms/spawn/tree/a142302bc26f497918ec53e8674385cf35ff4e1c). The receiver’s W6 verifier, research transport and SQLite evidence store come from Core main. This optional bridge uses the driver's read operations. The native validator jobs, axiom audit, independent review and programme-owner acceptance keep their existing authority. The annotation binds bytes to a candidate; its presence adds no Lean assertion.

## Source binding

In one expressly selected changed `.lean` file under `ArkLib/Research/ProximityGap/`, put one full line beginning with `-- spawn.delta-w6-certificate.v1 `, followed by the lowercase hexadecimal encoding of 1–105 certificate bytes. For example, `-- spawn.delta-w6-certificate.v1 010300010203000102` carries the public one-signature fixture. The binding checks the complete source blob against its SHA-256 in the recovered base-to-head selection before decoding that line. Changing the marker, the certificate or the surrounding Lean file changes the source commitment. It then compares the decoded bytes to the verified receipt's input commitment. The Git candidate and the file candidate used by the public W6 delivery retain their separate identities.

## Host integration

Instantiate `NativeDeltaW6Attribution` with the receiver's installed authorities. Call `attach(authenticatedSubject, retainedFormalizationRequest)` after native formalization and W6 stage selection. A retry verifies the original again and returns the same retained record. `reverify(subject, retainedFormalizationRequest)` requires a retained attribution and repeats the native checkout and proof checks. A different native mission or work revision gets a different original key.

| Installed dependency | Required behavior |
|---|---|
| `missionPort` | Provide the native driver's `hash`, `assertCurrent(..., "read")`, `readPlan` and `readOriginal`. The reads must resolve the actual retained mission, native original and formalization selection. |
| `stageEvidence` | Supply the actual receiving `ResearchStageEvidence` instance. It verifies the full retained receipt using current local trust pins and recovers the canonical exchange assignment. |
| `recoverCandidateCheckout` | Install the native candidate checkout verifier. It rebuilds the full retained base/head source and checks the expected receipt and physical checkout. |
| `resolveCheckout(subject, link)` | Return `selection`, `expectedReceipt`, `checkoutRoot`, `fileBytes`, `authorize` and an `AbortSignal` in `signal` from the local source custodian. Select the full Lean file named by `link.path`. |
| `resolveLink(action, subject, request, original)` | Synchronously read the receiver's approved link for `attach` or `reverify`, inside the receiver SQLite transaction. Require current subject, native mission, release and checkout authority. Return a negative decision when any current grant is unavailable. |

The link contains the independently approved `native_original_key`, `native_request_sha256`, `native_selection_sha256`, `native_release_sha256`, `source_receipt_sha256`, W6 `delivery_id`, `stage_record_sha256` and changed Lean `path`. It also carries three opaque generations. `fence` covers the link itself, `native_fence` covers the live mission and selection authority, and `checkout_fence` covers the source custody/read grant. Update the corresponding generation on revocation, replacement or semantic changes. The host must resolve these from an authoritative transactionally fenced view, including any independently administered native authority. An installation lacking that view cannot enable the adapter safely. Metadata in a request or proof cannot grant these generations.

At commit the receiver checks the exact native original again and compares all three current generations along with the stage's proof profile, rule, requirement, verifier, input, artifact, receipt and read grant. One SQLite row per native original holds the attribution. The source receipt, public exchange original and complete proof remain in their existing stores. A proved `reject` is a retained negative subcheck. Neither outcome invokes a validator, dispatches paid work or changes the original mission selection.

## Local qualification

Use a clean, separate Git checkout of #473, Node 24 with SQLite, Linux, Git and the locally qualified RISC Zero and OpenVM verifier binaries described in the [W6 README](README.md). The test checks the exact native commit and requires a clean tracked and untracked working tree before importing its verifier. Run from the Core repository root.

```sh
git clone --no-checkout https://github.com/Spawn-Backrooms/spawn.git /path/to/native-delta
git -C /path/to/native-delta fetch origin refs/pull/473/head
git -C /path/to/native-delta checkout --detach a142302bc26f497918ec53e8674385cf35ff4e1c
export SPAWN_DELTA_NATIVE_CHECKOUT=/path/to/native-delta
export SPAWN_RECEIPT_VERIFIER=/path/to/qualified/spawn-receipt-verifier
export SPAWN_OPENVM_VERIFIER=/path/to/qualified/spawn-openvm-count-lf-verifier
for engine in risc0 openvm; do
  for sample in pass reject; do
    SPAWN_ATTRIBUTION_ENGINE="$engine" SPAWN_ATTRIBUTION_CASE="$sample" \
      node --test protocol/verification/execution/delta/qualification/native-attribution.test.mjs
  done
done
```

The fixtures create deterministic, disposable Git commits inside a private execution-user-owned directory, use the actual upstream checkout materializer, remove its raw input, and recover its retained Git objects. The actual #473 mission driver selects four research-role originals against a fixture authority port. The fixture supplies no validator binding, so the driver stops at `validator_binding_unavailable`. Each case runs the public request, acceptance and candidate delivery sequence and verifies a real retained RISC Zero or OpenVM proof. A separate Node process reopens the SQLite store, rereads the fixture native original and recovers the checkout and proof again using the same authenticated fixture configuration. Controls cover mismatched release, request, checkout, proof, source file, independently changed certificate and authority withdrawal. The run uses fixture mission policy and Git content. Official Linux supervisor qualification and production mission acceptance require their designated operators.
