# Synthetic knowledge release and receiving UI

This is an extraction of the existing SPAWN knowledge release preview component, with standalone accessible HTML primitives and local styles (not the original design-system dependency graph). The source selection model is the unchanged reusable contract from the parent extraction. Preview callback wiring makes selection invalidation and expiry visible to the demo; it grants no authority. The additional receiving panel and service are newly authored synthetic examples, not a native backend or a second workflow library.

Run in a full checkout with Node >=24:
 
    cd examples/knowledge-release-preview
    npm test        # service tests; no install needed
    npm install     # only for the UI build/dev server below
    npm run build
    npm run dev

Open the loopback URL. Load options, select a recipient and exact workflow plus knowledge dependency, preview, explicitly record a synthetic release, record critic review, accept review and create an inactive child, record separate fresh admission, test reuse, then correct and revoke. The old receipt list remains unchanged. The separate template option exports no knowledge. Switch off fixture session to test disabled controls. Reset only discards this in-memory example. No actual tasks run.

All identities, hashes of selected records and receipt roles are fixtures. Manifest hash is a synthetic digest of the exact preview request, not Rings signing bytes. This harness never loads user credentials, donor running jobs, grants, balances, keys or data. No network services or native calls. Production authority and epoch/reuse fencing remain host duties.

Source lineage: component blob 77485a3655a7c35f87128604dee40bacd4610708, model blob 2e2c38d2be6707875dd8ca7c0cb70c03693a4eee. The service tests (`tests/synthetic-service.node.test.mjs` and `tests/synthetic-service-guards.node.test.mjs`) run with no install on Node >=24 and are exercised by the `knowledge-release-preview` CI job. The React/Vite versions are pinned to the source application; rendered browser, keyboard and narrow-viewport acceptance is not established by the service tests. Apache-2.0 repository terms.
