"""Synthetic journal/receipt regression; no Lean, Docker or qualification."""
import copy
import json
from pathlib import Path
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pnp_worker.contracts import (
    COMMAND_PROFILE, DEFAULT_LIMITS, PIN_FIELDS, WorkerError, canonical, digest,
    empty_result, intent_digest, make_receipt, sha256, validate_request,
)
from pnp_worker.reproduction import (
    assert_reproduction_journal, reproduction_scope, verify_reproduction_receipt,
)
from pnp_worker.store import Store, snapshot


def profile():
    return {"schema": "spawn.pnp.worker-profile.v1", "pins": {
        **{key: "a" * (40 if key in ("base_sha", "mathlib_sha") else 64) for key in PIN_FIELDS},
        "command_profile": COMMAND_PROFILE}, "limits": dict(DEFAULT_LIMITS)}


def request(p, source="theorem PEqualNP.Outside.L_test : True := trivial\n"):
    statement = "True"
    manifest = {**p["pins"], "schema": "spawn.pnp.proof-manifest.v1", "scope": reproduction_scope(p),
                "attempt_id": "synthetic-local", "gap_id": "L-test", "file": "lean/PEqualNP/Outside/L_test.lean",
                "module": "PEqualNP.Outside.L_test", "statement": statement,
                "statement_sha256": sha256(statement), "imports": []}
    r = {"schema": "spawn.pnp.worker-check.v1", "operation_id": "pending", "manifest": manifest,
         "manifest_sha256": digest(manifest), "candidate_source": source, "candidate_sha256": sha256(source)}
    r["operation_id"] = "pnp-check:" + intent_digest(r)
    return validate_request(r)


class ReproductionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "checks.sqlite3"
        self.store = Store(self.path)
        self.profile = profile()
        self.request = request(self.profile)
        self.key = intent_digest(self.request)
        self.cases = [("synthetic", self.request)]
        self.deps = {"rests_on": [{"module": self.request["manifest"]["module"], "sha256": self.request["candidate_sha256"]}], "defs": []}
        self.output = {"stdout": ("MANIFEST " + canonical(self.deps) + "\nACCEPTED (check): PEqualNP.Outside.L_test; synthetic\n").encode(), "stderr": b""}

    def finish(self, verdict="accepted"):
        self.store.create(self.request, 300)
        job = self.store.start(self.key, 2700)
        if verdict == "rejected":
            self.output["stdout"] = b"REJECTED synthetic\n"
        result = {**empty_result("synthetic receipt controls only"), "verdict": verdict,
                  "exit_code": 0 if verdict == "accepted" else 1, "inputs_unchanged": True,
                  "official_manifest": self.deps if verdict == "accepted" else None,
                  "stdout_bytes": self.output["stdout"], "stderr_bytes": self.output["stderr"],
                  "command": ["timeout", "-k", "30", "1200", "node", "/work/base/tools/check-lean.mjs",
                              "/work/base/" + self.request["manifest"]["file"], "/work/control/statement.txt", "check"]}
        receipt = make_receipt(job, result, DEFAULT_LIMITS)
        self.store.prepare(self.key, receipt)
        # Simulate loss of completion ACK: reconstruct the actual on-disk store.
        self.store = Store(self.path)
        retained = json.loads(self.store.get(self.key)["prepared_json"])
        self.store.finish(self.key, retained)
        return snapshot(self.store.get(self.key))

    def verify(self, item, expected="accepted", p=None):
        return verify_reproduction_receipt(self.request, item, item, p or self.profile, expected,
                                           lambda stream, maximum: self.output[stream])

    def test_same_original_survives_reopen_and_lost_ack(self):
        item = self.finish()
        reopened = Store(self.path)
        assert_reproduction_journal(reopened, self.cases)
        self.assertEqual(snapshot(reopened.create(self.request, 300)), item)
        self.assertEqual(self.verify(item), item["receipt"])
        self.assertIsNone(reopened.qualification(digest(self.profile)))
        with reopened.connection() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM checks").fetchone()[0], 1)

    def test_negative_control_is_separate_from_acceptance(self):
        item = self.finish("rejected")
        self.assertEqual(self.verify(item, "rejected")["verdict"], "rejected")
        with self.assertRaises(ValueError):
            self.verify(item, "accepted")

    def test_changed_full_profile_cannot_replay_old_original(self):
        self.finish()
        changed = copy.deepcopy(self.profile)
        changed["limits"]["pids"] += 1
        fresh = request(changed)
        self.assertNotEqual(fresh["operation_id"], self.request["operation_id"])
        with self.assertRaisesRegex(ValueError, "unrelated originals"):
            assert_reproduction_journal(self.store, [("changed", fresh)])
        with self.assertRaisesRegex(ValueError, "profile changed"):
            self.verify(snapshot(self.store.get(self.key)), p=changed)

    def test_lost_ack_concurrent_creates_one_original(self):
        with ThreadPoolExecutor(max_workers=4) as pool:
            values = list(pool.map(lambda _: Store(self.path).create(self.request, 300), range(12)))
        self.assertEqual({v["check_id"] for v in values}, {self.key})
        with self.store.connection() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM checks").fetchone()[0], 1)

    def test_changed_bytes_cannot_bind_same_operation(self):
        self.store.create(self.request, 300)
        changed = request(self.profile, "theorem PEqualNP.Outside.L_test : True := by trivial\n")
        changed["operation_id"] = self.request["operation_id"]
        with self.assertRaises(WorkerError) as err:
            self.store.create(changed, 300)
        self.assertEqual(err.exception.code, "operation_conflict")

    def test_cancel_before_dispatch_survives_restart(self):
        self.store.cancel_original(self.key, self.request)
        reopened = Store(self.path)
        row = reopened.create(self.request, 300)
        self.assertEqual(row["state"], "cancel_requested")
        self.assertIsNone(row["started_at"])
        self.assertEqual(reopened.start(self.key, 2700)["state"], "cancel_requested")

    def test_receipt_tampering_even_with_recomputed_digest_fails(self):
        item = self.finish()
        for field, value in (("image_sha256", "f" * 64), ("command", []), ("limits", {}), ("inputs_unchanged", False)):
            changed = copy.deepcopy(item)
            changed["receipt"][field] = value
            changed["receipt"]["receipt_sha256"] = digest({k: v for k, v in changed["receipt"].items() if k != "receipt_sha256"})
            with self.subTest(field=field), self.assertRaises(ValueError):
                self.verify(changed)

    def test_retained_output_corruption_fails(self):
        item = self.finish()
        self.output["stdout"] += b"tamper"
        with self.assertRaisesRegex(ValueError, "output changed"):
            self.verify(item)

    def test_qualified_or_unrelated_journal_fails_before_execution(self):
        with self.store.connection(True) as db:
            db.execute("INSERT INTO qualifications VALUES (?,?,?,?)", ("fixture", "fixture", "fixture", "fixture"))
        with self.assertRaisesRegex(ValueError, "unqualified"):
            assert_reproduction_journal(self.store, self.cases)

    def test_retained_official_evidence_is_reparsed(self):
        item = self.finish()
        changed = copy.deepcopy(item)
        self.output["stdout"] = b"ACCEPTED (check): PEqualNP.Outside.L_test; synthetic\n"
        changed["receipt"]["stdout"].update(bytes=len(self.output["stdout"]), sha256=sha256(self.output["stdout"]))
        changed["receipt"]["receipt_sha256"] = digest({k: v for k, v in changed["receipt"].items() if k != "receipt_sha256"})
        with self.assertRaisesRegex(ValueError, "official evidence changed"):
            self.verify(changed)


if __name__ == "__main__":
    unittest.main()
