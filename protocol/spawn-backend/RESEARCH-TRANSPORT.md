# Local research transport conformance

This slice exposes the SQLite reference for same-workspace research message retention, replay, and capacity accounting. It uses synthetic local inputs. It is not hosted authorization, cross-workspace permission, or production readiness evidence.

Run from the repository root with Node 24 or newer:

```sh
node --test protocol/spawn-backend/tests/research-thread-transport.test.mjs protocol/spawn-backend/tests/research-local-capacity.test.mjs
```

The tests create disposable SQLite databases. No connected accounts, credentials, deployment, paid actions, or network services are required. Production storage, authentication, and service mounting are outside this package.

For the complete local implementation, including bilateral project enrollment, selected-byte handoff and engineering coordination, see the [local collaboration guide](../docs/local-collaboration.md). It documents the broader test command and the remaining host qualification boundaries.
