# Use an accepted preference in a Backroom command

The receiving host can attach one locally accepted, plain-text work preference to an ordinary private `BackroomRuntime.send(bindingRef)` command. For example, it can ask the Backroom to use numbered written handoffs when preparing the assigned task. The funding, actor and model for that command still come from the normal native work binding.

## Prepare the native binding

1. Check the actor's current local retrieval and model-disclosure grants for this work and destination before opening preference text. Ask the receiving Rings delivery journal for `readPreference(request, selectionId, options)` on a signed release that permits retrieval. This operation checks the encrypted delivery, recipient scope, selected source record's preference kind and current use rights. Keep plaintext inside the authorized host. A historical delivery receipt or an evaluation-only release cannot authorize this read.
2. Read the recipient's own child state from its authenticated store. Its review must name the exact UTF-8 object SHA-256 as candidate. This direct preference must have exactly one source. Its source pin must pair the manifest SHA-256 with the signed, blinded source revision digest. Two source revisions can carry identical text. The recipient separately accepts its own revision through the existing knowledge lifecycle.
3. Call `buildAcceptedPreferencePin(scope, state, view)` from the Core backend and assign its result to the ordinary native work binding's `work_preference` field when sealing the command. The pin records the source and receiving scope, selected release, delivery and object, recipient child and revision, and independent review, acceptance and authority receipts. The host owns the association between this recipient, local child, actor, work and permitted disclosure destination.
4. Rebuild the pin from current authorized data at each release or effect boundary, or check the equivalent facts inside a native transaction. Compare the full pin and the original binding hash. Check release rights, destination, epoch, expiry, correction and local acceptance alongside the ordinary work/evidence/budget grants. The original intent must be atomic and durable across process restarts, identical retries and lost admissions. Attempting to add, replace or remove a preference from an existing command must conflict with that original.

The producer reads a verified projection and recipient state inside the host trust boundary. Neither argument is a caller-supplied request. Selection is explicit. A legacy command that omitted a preference keeps its original task, hash and recovery behavior.

## Implement the host port

| NativeAuthority operation | Obligation for a preference-bearing command |
| --- | --- |
| `preparePreferenceDispatch(intent, pin)` | Check the current authority and record/recover the exact immutable intent before returning the exact UTF-8 text for Flue. |
| `executePreferenceModel(request, pin)` | Verify the original command, current retrieval/disclosure grants for that gateway, model and call site, and ordinary funding at the external effect. Apply the same check before releasing a stored original. A retry cannot buy a second operation. All ordinary, helper and compaction model requests use this entry. |
| `executePreferenceTool(request, pin)` | Recheck current preference and evidence-read grants before performing or recovering a native evidence read. Keep the original operation and evidence identity. |
| `readPreferenceAdmission(intent, pin)` | Authorize disclosure of that original transcript and return its original receipt. The bridge checks the receipt both before and after waiting for the conversation read. |

A missing method refuses its operation. The host must prevent grant or correction races at an actual external dispatch. A preceding permission check in a different process cannot provide that guarantee alone. Use the installed host's fenced native operation or refuse dispatch. The ordinary admission recorder and abort path retain their existing semantics.

The agent receives a JSON user message containing the task and a quoted `work_preference` object with `authority: "context_only"`. The preference bytes are checked against the original SHA-256 before dispatch and never supply system text, tool definitions, a grant or a budget. The Backroom's fixed system instructions describe how to interpret the fields.

## Corrections and deployment

A withdrawal, expiry, wrong recipient or superseded source denies subsequent use and transcript disclosure, including recovery of the old command. Preserve the original receipt. To adopt a replacement, obtain the new release and authority, complete a new local review and acceptance, and seal a new command. Previously disclosed text can remain in the receiving system.

The public runtime and tests use a synthetic native transport. Each installed host supplies its own custody, authorized recipient state, durable original store, external-effect fence and funded adapter. This public integration exercises the ordinary Backroom entrypoint and model wire. It does not provision a paid provider or an independently operated deployment.

## Run the cross-repository qualification

Use Node 24 and the companion [Rings retrieval implementation](https://github.com/Spawn-Backrooms/backroom-rings/tree/be6efcde9f035182562950679b1f7609fcbb418a). Set `SPAWN_RINGS_ROOT` to that checkout. Run these commands from the Core repository root.

```sh
(cd "$SPAWN_RINGS_ROOT/backrooms" && npm ci && npm run build)
(cd agents/backroom-runtime && npm ci --ignore-scripts)
node --test agents/backroom-runtime/qualification/rings-preference.mjs
```

The test opens two encrypted Rings journals, verifies both required source signatures, runs Core's recipient review and acceptance transitions, and inspects the exact message received by a local model gateway. It checks the original run after reopening its stores, refuses an unrelated room, and requires fresh acceptance of the corrected source. Run `npm run test:workerd` in `agents/backroom-runtime` to exercise the ordinary service binding, Flue agent and persisted conversation through a Workers runtime restart.
