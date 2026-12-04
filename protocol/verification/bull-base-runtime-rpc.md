# Base Bull v5 runtime observation (operator-only)

Companion to #561. This is a standalone read-only evidence utility, not a new financial verifier, provider adapter, or admission gate. It compares the retained exact Sourcify runtime fixture at blob 0293518444ec282a2a77b364375da1773245ac41 with two operator-selected HTTPS Base mainnet RPC endpoints. The CLI rejects a changed fixture before any RPC.

Offline regression command (no network):

    node --test protocol/verification/bull-base-runtime-rpc.node.test.mjs

Only when read-only RPC use is authorized, configure BULL_BASE_RPC_A and BULL_BASE_RPC_B in the operator environment (never commit their values), then run:

    node protocol/verification/bull-base-runtime-rpc.mjs

The tool uses only eth_chainId, eth_getBlockByNumber and eth_getCode. It chooses the lower of the two reported finalized heights, checks that both endpoints agree on the canonical block hash, requires EIP-1898 blockHash and requireCanonical for bytecode, compares exact bytes, rechecks finality and the canonical anchor. At most 12 calls, no retry or redirects, 10-second per-request timeout, 128 KiB response bound. Failure returns nonzero and a generic held disposition; no endpoint or response text is printed.

Matching replies do NOT independently establish separate administrative control, canonical consensus, execution semantics, pooled-credit provenance, or fee bounds. Operators must separately document provider administration, retention, chain finality, the original signed request and all transaction-specific evidence required by the existing journal. The report is an observation only, with independent_administration unverified and submission_authorized false. No production route consumes this report. The injected transport and expectedRuntime parameter are for offline regression tests; do not treat caller-controlled inputs as authority.

Local fixture tests were executed with Node 22.16.0; repository Node 24 checks and independent review remain separate. No live RPC requests were executed, no credentials or balances were accessed, and no deployment or expenditure was performed.
