# Public checker opening — historical profile v1

This is the merged reusable proof worker and exact client/binding source, exported for local review under #63. It is not the current upstream serving profile. The official checker and all source control pins are in source-pins.json; upstream-pins/lake-manifest.json is the exact inherited dependency lock. See THIRD_PARTY_NOTICES.md.

## Reproduce

From repository root, run `python3 -m unittest discover -s services/pnp-proof-worker/tests -v` and `node --test protocol/spawn-backend/tests/pnp-research-check-binding.test.mjs` with Node >=24. These exercise the real journal and binding code with fixture transport, not Lean acceptance. See PROVISIONING.md for the pinned, offline build using an operator-selected immutable approved base image and matching prewarmed source/dependencies. No such image is included or assumed to be qualified.

From this package, after preparing and registering an image using that procedure, run:

    python3 reproduce.py --checkout /path/to/pinned/public/checkout --profile /path/to/registered/profile.json --state-dir /path/to/private/reproduction

Use a dedicated journal owned by the execution user. The harness reads the existing known public proof L-gct-126, verifies its Git blob, and derives a wrong-statement control. It uses the actual isolated official checker and retained result store, not a model or an upstream lease. Both requests use content-derived original IDs. Rerunning recovers the same receipts; no qualification record is written. A fault or refusal is not a negative proof. Retain stdout/stderr and the output JSON; compare request/receipt/output digests across restart. Independently repeat in another clean journal (timestamps differ; compare candidate, checker pins, commands, verdict and protected-input/dependency evidence, not timestamped receipt digests across independent runs).

## Remaining boundaries

The later qualification-only source profile, upstream check-job/reader separation, exact connected adoption and single-critic work are not merged and are not included here. The public worker/client/binding/journal are real source; the private controller's RoomStore, workspace session, grants and funded native stages are not yet portable. No gateway submission or credential acquisition is included. No live assignment, upstream submission, checker execution or production acceptance is established by this publication. Human DCO and independent review remain required. The local reproduction harness is a candidate and must run on a real approved Linux rootless Docker host before any claim of reproduction.
