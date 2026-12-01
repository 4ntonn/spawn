# Provision an isolated proof worker

Use this procedure on an approved Linux worker host. These commands prepare and qualify a service. They do not claim a desk assignment or submit a proof. Image construction and a real qualification consume compute and run Lean, so they belong to the operator's deployment procedure.

## Prepare the host

1. Provision Linux with rootless Docker, delegated systemd cgroup v2, seccomp, two available CPUs, and the chosen memory and swap limits.
2. Provision at least 8 GiB of host memory and 12 GiB of swap for the default 6.5 GiB checker limit.
3. Use a dedicated service account and a private state directory. Keep its Docker socket inaccessible to other users.
4. Install an audited Linux base image that contains Python 3.11 or newer, Node.js, Git, GNU coreutils, and util-linux. Pin that image by its immutable repository digest. The build has no package installation step and uses no network.
5. Obtain a clean checkout at the revision in `source-pins.json` and its pinned Lean toolchain. Prewarm the complete Mathlib cache using the upstream [authoritative workflow](https://github.com/open-goat/pequalnp-proofs/blob/218e6c6a3be9786e97215d4786f82a34d4d4b36e/.github/workflows/authoritative.yml). Keep outside-written sources absent during trusted builds.

The worker does not provision swap, change host privileges, or download a toolchain during a proof request. A host that cannot enforce the configured limits remains unavailable.

## Create the pinned image

Run these commands from `services/pnp-proof-worker`. Replace the paths and digest with the operator's actual reviewed inputs.

```sh
python3 provision.py prepare \
  --checkout /srv/pnp/trusted-pequalnp-proofs \
  --toolchain /srv/pnp/lean-4.36.0-linux \
  --base-image 'registry.example/pnp-linux-base@sha256:REPLACE_WITH_REVIEWED_DIGEST' \
  --output /srv/pnp/build-context
```

The preparation command verifies the audited source hashes and exact base revision. It makes fresh Git checkouts from local objects, strips hooks and credential-bearing Git configuration, and copies pinned dependency caches. It copies no project build artifacts. The image build compiles the verifier and definitions from their fresh trusted sources. The preparation command records the selected base image in `base-image.txt`.

Verify that the exact base image is already installed. Build with networking disabled. The image preparation step rebuilds trusted library metadata at the image's fixed paths while the outside source directory is absent. It never compiles the submitted candidate.

```sh
docker image inspect 'registry.example/pnp-linux-base@sha256:REPLACE_WITH_REVIEWED_DIGEST'
docker build --network=none --pull=false \
  --build-arg 'BASE_IMAGE=registry.example/pnp-linux-base@sha256:REPLACE_WITH_REVIEWED_DIGEST' \
  --tag spawn-pnp-worker:reviewed /srv/pnp/build-context
docker image inspect --format '{{.Id}}' spawn-pnp-worker:reviewed
```

Register the image using the actual `sha256:` image ID printed by Docker. Registration probes the installed image, checks its source and runtime hashes, and writes the exact worker profile. An image tag is insufficient.

```sh
python3 provision.py register \
  --image 'sha256:REPLACE_WITH_ACTUAL_IMAGE_ID' \
  --output /srv/pnp/profile.json
```

An operator may reduce the configured memory limit to fit the host reserve. The total memory-plus-swap limit must exceed the memory cap and fit provisioned swap. Every profile change requires a new qualification because the qualification key includes the whole profile digest.

The registered profile includes a `source_files` map for every reviewed checker,
build and isolation control. Both registration and service startup reject missing
or changed measurements. Re-register and re-qualify older profiles after this
protocol update. This worker retains the 6.5 GiB default; the current upstream
GitHub workflow can allocate more RAM on larger hosts. A timeout here remains an
infrastructure outcome and does not disprove the candidate.

The upstream namespace scripts are pinned as part of the audited source closure.
They are not this image's launcher: the worker uses `lake_locked.py` with its own
rootless container boundary. Qualification must test that actual installed image.

## Qualify the installed profile

Create an exact `spawn.pnp.worker-check.v1` request for an existing public accepted proof. Pin the same source revision, statement bytes, permitted imports, image, and current worker profile. Use a dedicated qualification attempt ID and its content-derived operation ID. Save this request as `/srv/pnp/qualification-request.json`. Do not claim a new task for qualification.

Create the private state directory, then run the actual isolated check.

```sh
install -d -m 0700 /srv/pnp/state
python3 -m pnp_worker.server qualify \
  --state-dir /srv/pnp/state \
  --profile /srv/pnp/profile.json \
  --request /srv/pnp/qualification-request.json
```

The qualifier holds the same exclusive journal lock as the service. It writes qualification only after a real `isolated-official` accepted receipt. A timeout, rejection, refusal, fixture result, or infrastructure fault cannot qualify the profile. Keep the request, receipt, output, image ID, and profile together for review.

Inspect the returned capability record. `provisioned`, `qualified`, and `ready` must all be true. The measured source hashes, image ID, and qualification receipt must match the intended deployment.

## Start the private service

Create a random service token of at least 32 characters in a private file. Keep it outside the image, request body, and repository.

```sh
umask 077
python3 -c 'import secrets; print(secrets.token_urlsafe(48))' > /srv/pnp/worker.token
python3 -m pnp_worker.server serve \
  --state-dir /srv/pnp/state \
  --profile /srv/pnp/profile.json \
  --token-file /srv/pnp/worker.token \
  --bind 127.0.0.1 \
  --port 8791
```

Place the loopback endpoint behind the approved HTTPS service proxy. Configure the backend's fixed worker URL and service token through its secret configuration. The worker container receives neither token nor backend environment. Use the backend's `createPnpWorkerClient` to read capabilities before enabling dispatch.

Archive completed receipts and logs according to the deployment's retention policy. Preserve the SQLite journal and its WAL together during live backups, or stop the service before copying the database. After restart, recover original operations before dispatching new work.

## Run local behavior checks

The explicit fixture service runs without Docker or Lean. It emits only non-accepting fixture receipts and remains unqualified.

```sh
install -d -m 0700 /tmp/pnp-worker-fixture
umask 077
python3 -c 'import secrets; print(secrets.token_urlsafe(48))' > /tmp/pnp-worker-fixture/token
python3 -m pnp_worker.server serve \
  --fixture \
  --state-dir /tmp/pnp-worker-fixture \
  --token-file /tmp/pnp-worker-fixture/token
```

The production client requires an explicit `allowLoopbackHttp: true` option to call this local HTTP endpoint. The contribution gateway still rejects every fixture receipt.
