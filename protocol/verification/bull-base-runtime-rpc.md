# Base Bull v5 runtime observation (operator-only)

Companion to #561. This is a standalone read-only evidence utility, not a new financial verifier, provider adapter, or admission gate. It compares the retained exact Sourcify runtime fixture at blob 0293518444ec282a2a77b364375da1773245ac41 with two operator-selected HTTPS Base mainnet RPC endpoints. The CLI rejects a changed fixture before any RPC.

Offline regression command (no network):

    node --test protocol/verification/bull-base-runtime-rpc.node.test.mjs

The repository's Node 24 `npm run check` also runs this suite through `npm run test:bull-runtime-rpc`. It exercises the actual CLI in separate processes with the retained fixture, changed or missing fixtures, and a failing provider. The tests replace only the external RPC transport and assert that invalid fixtures cause zero dispatches, failures print no endpoint/provider details, and a successful report remains non-authoritative. The finalized regression case uses a valid RPC quantity so it reaches the actual regression guard.

Only when read-only RPC use is authorized, configure BULL_BASE_RPC_A and BULL_BASE_RPC_B in the operator environment (never commit their values), then run:

    node protocol/verification/bull-base-runtime-rpc.mjs

The tool uses only eth_chainId, eth_getBlockByNumber and eth_getCode. It chooses the lower of the two reported finalized heights, checks that both endpoints agree on the canonical block hash, requires EIP-1898 blockHash and requireCanonical for bytecode, compares exact bytes, rechecks finality and the canonical anchor. At most 12 calls, no retry or redirects, 10-second per-request timeout, 128 KiB response bound. Failure returns nonzero and a generic held disposition; no endpoint or response text is printed.

Matching replies do NOT independently establish separate administrative control, canonical consensus, execution semantics, pooled-credit provenance, or fee bounds. Operators must separately document provider administration, retention, chain finality, the original signed request and all transaction-specific evidence required by the existing journal. The report is an observation only, with independent_administration unverified and submission_authorized false. No production route consumes this report. The injected transport and expectedRuntime parameter are for offline regression tests; do not treat caller-controlled inputs as authority.

Offline tests do not qualify live RPC administration or deployed execution. Record exact-head package checks and independent review separately from any authorized live observation.
