import json
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from pnp_worker import contracts
from pnp_worker.store import Store
from pnp_worker.runner import DockerRunner
from test_worker import request


class OfficialEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.store = Store(Path(self.temporary.name) / "checks.sqlite3")
        self.request = request()
        self.store.create(self.request, contracts.DEFAULT_LIMITS["queue_seconds"])
        self.row = self.store.get(contracts.intent_digest(self.request))
        self.desired = {
            "rests_on": [{"module": self.request["manifest"]["module"], "sha256": self.request["candidate_sha256"]}],
            "defs": [{"module": "PEqualNP.Defs", "sha256": "3" * 64}],
        }

    def tearDown(self):
        self.temporary.cleanup()

    def evidence(self, raw_manifest, reported_manifest=None):
        summary = self.desired if reported_manifest is None else reported_manifest
        return {**contracts.empty_result("synthetic acceptance evidence"), "verdict": "accepted",
                "exit_code": 0, "inputs_unchanged": True, "official_manifest": summary,
                "stdout_bytes": b"MANIFEST " + json.dumps(raw_manifest).encode() + f"\nACCEPTED (check): {self.request['manifest']['module']}; synthetic\n".encode()}

    def receipt(self, result):
        return contracts.make_receipt(self.row, result, contracts.DEFAULT_LIMITS)

    def test_acceptance_requires_exact_candidate_in_the_raw_dependency_manifest(self):
        self.assertEqual(self.receipt(self.evidence(self.desired))["verdict"], "accepted")
        for entry in [
            [],
            [{**self.desired["rests_on"][0], "module": "PEqualNP.Outside.Other"}],
            [{**self.desired["rests_on"][0], "sha256": "4" * 64}],
        ]:
            with self.subTest(entry=entry):
                wrong = {**self.desired, "rests_on": entry}
                receipt = self.receipt(self.evidence(wrong, wrong))
                self.assertEqual(receipt["verdict"], "fault")
                self.assertIsNone(receipt["official_manifest"])

    def test_acceptance_requires_matching_retained_stdout(self):
        reported = {**self.desired, "defs": []}
        self.assertEqual(self.receipt(self.evidence(self.desired, reported))["verdict"], "fault")
        unsupported = self.evidence(self.desired)
        unsupported["stdout_bytes"] = unsupported["stdout_bytes"].replace(b"ACCEPTED (check)", b"ACCEPTED (refute)")
        self.assertEqual(self.receipt(unsupported)["verdict"], "fault")
        wrong_marker = self.evidence(self.desired)
        wrong_marker["stdout_bytes"] = wrong_marker["stdout_bytes"].replace(
            b"ACCEPTED (check): PEqualNP.Outside.L_test_001;",
            b"ACCEPTED (check): PEqualNP.Outside.Other;",
        )
        self.assertEqual(self.receipt(wrong_marker)["verdict"], "fault")

    def test_rejection_requires_original_unchanged_inputs_and_clean_checker_exit(self):
        rejected = {**contracts.empty_result("synthetic rejection evidence"), "verdict": "rejected",
                    "exit_code": 1, "inputs_unchanged": True, "stdout_bytes": b"REJECTED (synthetic)\n"}
        self.assertEqual(self.receipt(rejected)["verdict"], "rejected")
        for changes in [{"inputs_unchanged": False}, {"exit_code": 3}, {"timed_out": True},
                        {"stdout_bytes": b"CHECKER FAULT\n"}]:
            with self.subTest(changes=changes):
                self.assertEqual(self.receipt({**rejected, **changes})["verdict"], "fault")

    def test_isolated_outer_exit_must_confirm_rejection(self):
        runner = object.__new__(DockerRunner)  # Use collector only; do not start a container.
        runner.limits = contracts.DEFAULT_LIMITS
        outputs = Path(self.temporary.name) / "result"
        outputs.mkdir()
        runner.paths = lambda _identifier: (outputs, outputs, outputs)
        stdout, stderr = b"REJECTED (synthetic)\n", b""
        record = {**contracts.empty_result("synthetic rejection evidence"), "verdict": "rejected",
                  "exit_code": 1, "inputs_unchanged": True,
                  "schema": "spawn.pnp.isolated-result.v1",
                  "intent_sha256": self.row["intent_sha256"],
                  "stdout_sha256": contracts.sha256(stdout), "stderr_sha256": contracts.sha256(stderr)}
        del record["stdout_bytes"], record["stderr_bytes"]
        (outputs / "stdout.bin").write_bytes(stdout)
        (outputs / "stderr.bin").write_bytes(stderr)
        (outputs / "result.json").write_text(json.dumps(record))
        self.assertEqual(runner.collect(self.row, {"State": {"ExitCode": 1}})["verdict"], "rejected")
        self.assertEqual(runner.collect(self.row, {"State": {"ExitCode": 0}})["verdict"], "fault")


if __name__ == "__main__":
    unittest.main()
