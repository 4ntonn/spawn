import { openSupervisorEvidenceStore } from "../src/supervisor-evidence.ts";

// Real subprocess: an acknowledgement is sent only after retainEvidence commits.
process.once("message", async ({ options, record, wait }) => {
  let store;
  try {
    store = openSupervisorEvidenceStore(options);
    if (record) await store.retainEvidence(record);
    process.send({ status: "acknowledged" });
    if (!wait) {
      store.close();
      process.disconnect();
    }
  } catch (error) {
    store?.close();
    process.send({ status: "refused", error: error.message });
    process.disconnect();
  }
});
