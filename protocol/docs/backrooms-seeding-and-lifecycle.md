# Backroom catalogue, cloning and lifecycle

The public package now includes the 111-room catalogue, its complete skill dependencies, private cloning, local skill customization, campus provisioning and the room power/lease state machine. The implementations preserve the native command, replay and authorization boundaries through explicit host adapters.

## Public catalogue profile

`catalogue/backroom-manifests.v1.json` contains 111 descriptors across 11 campuses, including 100 workflow blueprints and all 325 stages. The public profiles are `spawn.public-backroom-manifest.v1` and `spawn.public-backroom-manifests.v1`.

Each descriptor has its own content-checked `manifest_sha256`. `source_manifest_sha256` records the source descriptor's digest. The catalogue similarly records `source_catalogue_sha256`. Every `native_target_room_id` is null. A directory authorized for the current visitor can resolve a public name to an installation; the catalogue grants no access to that installation.

`parseBackroomCatalogue` checks duplicate identities, campus/site bindings, ordered stage dependencies, services, skills and their digests. `resolveForkManifest` accepts a public room name or site, verifies the independently pinned catalogue release and checks the actual definition bytes. `forkDependencies` repeats those checks at materialization. Rehashing a modified selection cannot replace the approved release.

The generator is deterministic:

```sh
node scripts/project-backroom-catalogue.mjs source.json catalogue/backroom-manifests.v1.json --check
```

Without `--check`, it writes the projected catalogue for review. Source schema changes and corrupt source digests fail. A new catalogue release also requires reviewing the independent fork release pin and rerunning the package checks.

## Trusted host adapters

The package does not configure a hosted Worker, credentials, a wallet or a provider. It exposes the existing algorithms against these interfaces:

| Interface | Responsibility |
| --- | --- |
| `RoomLifecycleWorkspacePort` | Current owner/project session checks at transaction entry and exit; exact idempotent command receipts on the same SQL connection. |
| `RoomLifecycleRoomPort` | Owned room reads and revision-checked writes on that connection. |
| `RoomDefinitionRoomPort` / `RoomForkStoragePort` | Fresh private room storage, approved catalogue materialization and local skill persistence. |
| `PlatformSeedWorkspacePort` / `PlatformSeedRoomPort` | Explicitly configured fresh agent and room provisioning; all work remains idle. |
| `RoomLifecycleStrategyPort` | Authoritative retained strategy records, verified by the host, updated inside the room transition transaction. |

Adapters are trusted server composition. A schema-valid session, descriptor, callback result or caller-supplied principal does not establish authority. The native `WorkspaceSessionFence` is included in the protocol package. An adapter must validate original retained rows and maintain the same transaction and ownership guarantees as its host store.

## Clone and customize

`roomDefinitionCommand` parses clone and skill-edit commands. `roomDefinitionRequest` serializes changes with power transitions, refreshes the authenticated session, checks the exact previous receipt, performs any separate admission and wake invalidation, then repeats authorization before committing.

`forkCatalogueRoom` creates a fresh private room using only the approved public definition. It copies no source membership, provider credentials, context, artifacts, work, capability authority or portfolio. The clone starts powered off with a new lease. A host may retain private setup intent or create fresh members separately; it must not start execution or spending merely because the room exists.

`editSkills` retains the child's own verified dependencies, versions changed instructions and validates stage identifiers. Local capability tags remain local metadata. An equivalent edit creates an idempotent command receipt without invalidating a wake destination or retiring another lease.

## Power and receipt behavior

`roomLifecycleRequest` distinguishes observational reads and exact retries from fresh transitions. Reads cannot provision tables, wake a room or trigger funding recovery. Current ownership is checked even before returning an old receipt.

Power-off retires the current execution lease and makes the room unavailable for fresh work. Restart snapshots the installed skills, advances the power generation and issues a fresh lease. Previous run policies and financial holds retain their original bytes. `LifecycleWorkspaceStore` composes the host's execution hooks so a restarted room cannot silently renew an old run's lease.

If an installation has independently scheduled trading work, it must supply `RoomLifecycleStrategyPort`. The transition fails closed when that store is missing. Pending originals retain their existing admission and settlement data while fresh strategy authority is paused.

## Campus provisioning

`CorePlatformRoomSeeder` retains the native six-template registration flow and adds `seedCampusWithSession`. Construct it with a configuration built by `buildPlatformRoomSeedPacket`, an explicit operator and model selections. No operator identity is embedded in this package.

Seed one campus per authorized owner/project scope. The host's room limit remains 50. The seeder pins the public catalogue, definitions, configuration and original command key, so retries return the same identities. The discovery provisioner creates fresh software residents and preserves human roles and ordered stage inputs. Its model selection remains restricted to the host's configured OpenRouter gateway. Provisioning performs no inference, dispatch, offer activation or spending.

## Qualification

The focused lifecycle, fork and seed suites use real SQLite transactions and `WorkspaceSessionFence`. They exercise all 111 clones, all 111 campus seeds, retained receipt recovery, async invalidation races, non-owner and revoked-session denial, dependency tampering, empty inherited authority, paused strategies and stale execution leases. The host fixture has no network, wallet, funding or provider callback. Production deployment and an installation's host adapters require their own qualification.
