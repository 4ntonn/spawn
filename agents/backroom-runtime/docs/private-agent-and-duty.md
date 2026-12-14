# Private agent and duty reference runtime

This package includes a portable private-agent bridge and a catalogue-driven duty runner. Both execute through explicit host authority. The public export includes their contracts, implementations and tests, but supplies no deployment bindings, provider credentials or installed room IDs.

## Private-agent authority

[`PrivateAgentAuthority`](../src/private-agent-contract.ts) separates selection, admission, execution, receipt reads and cancellation. A selector identifies the owner, project, room, run and run epoch. The authority resolves it to the retained binding and dispatches the existing private work. The reference bridge does not start a new provider call from a free-form prompt.

[`PrivateNativeRuntime`](../src/cloudflare.ts) exposes `send`, `read` and `abort` through an optional `PRIVATE_AGENTS` host binding. Without that binding it fails with `PRIVATE_ROOM_RUNTIME_AUTHORITY_UNAVAILABLE`. The existing runtime configuration provides no such binding and adds no public HTTP route. An operator must separately qualify and bind its native authority before using this entrypoint.

The bridge retains the original admission, delivery key and conversation identity across retries. The provider resolves the existing conversation through the native authority and accepts only the strict opaque receipt schema. It emits a constant status response; it does not persist a private brief, provider output or credential in the agent transcript. Invalid and unexpectedly detailed results fail closed. A synthetic zero-cost runtime message is not evidence of provider spend, billing or settlement.

BYOA integrations can implement the authority port while retaining their native ownership, funding, receipt and cancellation checks. A BYOK implementation keeps credentials and model execution behind that authority; the reference runtime neither accepts provider secrets nor fetches provider APIs. The public code does not introduce an alternate model provider or bypass the host's configured inference boundary.

## Duty catalogue and execution

[`duty-catalogue.ts`](../src/duty-catalogue.ts) loads the public catalogue at [`protocol/catalogue/backroom-manifests.v1.json`](../../../protocol/catalogue/backroom-manifests.v1.json). Its 111 room manifests cover 11 campuses. Every record has `native_target_room_id: null`, a digest over the public record, and a source digest retained for provenance. The exported catalogue is a set of definitions; it does not identify installed rooms or grant execution authority.

[`executeBackroomDuty`](../src/duty-runner.ts) validates the manifest digest before a stage executes, resolves ordered stage dependencies and requests a lifecycle fence before work and before committing its receipt. A host supplies the lifecycle fence, durable stage journal and archetype provider. Their contracts distinguish issuing new stage work, reconciling an uncertain original attempt, accepting a human submission and replaying a completed receipt.

| Condition | Runtime behavior |
| --- | --- |
| Altered manifest | Rejects the digest before calling a provider |
| Completed original attempt | Reuses the retained receipt without another effect |
| Uncertain original attempt | Reconciles the retained attempt rather than issuing new work |
| Human stage without accepted evidence | Returns a pending human stage |
| Lifecycle authority revoked after an effect | Rejects the receipt commit |
| Missing stage journal or inactive lifecycle | Denies execution |
| Default preview archetype handler | Returns `checks_passed: false`; it cannot pass a duty as completed |

The host must persist the journal and bind it to its native run authority. The in-memory journal in the unit tests is a fixture, not a production storage implementation. Catalogue prices, skill declarations and preview handlers cannot establish a funded run or successful output.

## Verification

From `agents/backroom-runtime/`, after installing dependencies:

```sh
node --test tests/private-agent.test.ts tests/duty-catalogue.test.ts
npm run check:types
node tests/private-agent.workerd.mjs
```

The Node tests cover binding and selector validation, receipt confinement, all 111 public manifest digests, retained attempts, lifecycle revocation and human evidence. The Workerd suite uses the actual runtime with a synthetic native authority. It checks duplicate delivery, a lost acknowledgment followed by a full Worker restart, sanitized errors, rejection of extra output fields, and durable storage for private sentinel leakage. Its fetch stub counts external provider attempts and requires zero. These tests demonstrate the local contract and recovery behavior; they do not qualify a production authority or provider.
