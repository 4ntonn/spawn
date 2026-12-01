import copy
import http.client
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from pnp_worker.contracts import COMMAND_PROFILE, DEFAULT_LIMITS, WorkerError, canonical, digest, empty_result, intent_digest, make_receipt, sha256, utc_now, validate_request
from pnp_worker.runner import DockerRunner, FixtureRunner, bounded_file
from pnp_worker.server import Engine, ProofHttpServer, decode_json
from pnp_worker.store import Store


def request(operation="pnp-check:test", candidate="theorem L_test_001 : True := by trivial\n"):
    manifest = {
        "schema": "spawn.pnp.proof-manifest.v1", "scope": "a" * 64, "attempt_id": "assignment-1", "gap_id": "L-test-001",
        "file": "lean/PEqualNP/Outside/L_test_001.lean", "module": "PEqualNP.Outside.L_test_001",
        "statement": "True", "statement_sha256": sha256("True"), "imports": ["PEqualNP.Defs"],
        "base_sha": "b" * 40, "mathlib_sha": "c" * 40, "command_profile": COMMAND_PROFILE,
        **{key: "d" * 64 for key in ("checker_sha256", "verifier_sha256", "guard_sha256", "toolchain_sha256", "lakefile_sha256", "lake_manifest_sha256", "image_sha256")},
    }
    return {"schema": "spawn.pnp.worker-check.v1", "operation_id": operation, "manifest": manifest, "manifest_sha256": digest(manifest), "candidate_source": candidate, "candidate_sha256": sha256(candidate)}


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.path = Path(self.temporary.name)
        self.store = Store(self.path / "checks.sqlite3")
        self.runner = FixtureRunner()
        self.engine = Engine(self.store, self.runner, fixture=True)

    def tearDown(self):
        self.engine.close()
        self.temporary.cleanup()

    def test_original_intent_survives_lost_response_and_restart(self):
        original = self.engine.dispatch(request())
        resumed = Engine(Store(self.path / "checks.sqlite3"), self.runner, fixture=True)
        recovered = resumed.read(operation_id=request()["operation_id"])
        replay = resumed.dispatch(request())
        self.assertEqual(original, recovered)
        self.assertEqual(original, replay)
        resumed.step()
        self.assertEqual(self.runner.calls, 1)
        result = resumed.read(original["check_id"])
        self.assertEqual(result["state"], "completed")
        self.assertEqual(result["receipt"]["verdict"], "fault")
        self.assertEqual(result["receipt"]["execution"], "fixture")
        receipt = dict(result["receipt"])
        receipt_hash = receipt.pop("receipt_sha256")
        self.assertEqual(digest(receipt), receipt_hash)
        self.assertEqual(resumed.dispatch(request()), result)
        self.assertEqual(self.runner.calls, 1)

    def test_key_conflict_and_semantic_duplicate_do_not_run(self):
        self.engine.dispatch(request())
        with self.assertRaises(WorkerError) as changed:
            self.engine.dispatch(request(candidate="theorem L_test_001 : True := True.intro\n"))
        self.assertEqual(changed.exception.code, "operation_conflict")
        with self.assertRaises(WorkerError) as duplicate:
            self.engine.dispatch(request(operation="another-operation"))
        self.assertEqual(duplicate.exception.code, "intent_already_bound")
        self.assertEqual(self.runner.calls, 0)

    def test_interrupted_started_job_is_not_dispatched_again(self):
        job = self.engine.dispatch(request())
        self.store.start(job["check_id"], 2700)
        resumed = Engine(Store(self.path / "checks.sqlite3"), self.runner, fixture=True)
        resumed.step()
        result = resumed.read(job["check_id"])
        self.assertEqual(self.runner.calls, 0)
        self.assertEqual(result["receipt"]["verdict"], "fault")
        self.assertIn("not restarted", result["receipt"]["reason"])

    def test_queue_expiry_is_fault_before_execution(self):
        job = self.engine.dispatch(request())
        with self.store.connection(True) as db:
            db.execute("UPDATE checks SET deadline_at='2000-01-01T00:00:00.000Z'")
        self.engine.step()
        result = self.engine.read(job["check_id"])
        self.assertEqual(self.runner.calls, 0)
        self.assertTrue(result["receipt"]["timed_out"])
        self.assertEqual(result["receipt"]["verdict"], "fault")

    def test_cancel_queued_and_repeat_is_terminal_and_original(self):
        job = self.engine.dispatch(request())
        self.assertEqual(self.engine.cancel(job["check_id"])["state"], "cancel_requested")
        self.engine.step()
        result = self.engine.read(job["check_id"])
        self.assertEqual(result["state"], "cancelled")
        self.assertEqual(self.runner.calls, 0)
        self.assertEqual(self.engine.cancel(job["check_id"]), result)
        self.assertEqual(self.engine.dispatch(request()), result)

    def test_cancel_before_dispatch_survives_restart_and_delayed_dispatch(self):
        original = request()
        check_id = intent_digest(original)
        with self.assertRaises(WorkerError) as missing:
            self.engine.read(operation_id=original["operation_id"])
        self.assertEqual(missing.exception.status, 404)
        cancelled = self.engine.cancel(check_id, original)
        self.assertEqual(cancelled["state"], "cancelled")
        self.assertIsNone(cancelled["started_at"])
        self.assertEqual(cancelled["receipt"]["verdict"], "cancelled")
        self.assertEqual(cancelled["receipt"]["command"], [])
        self.assertFalse(self.store.pending())
        self.assertEqual(self.runner.calls, 0)
        resumed = Engine(Store(self.path / "checks.sqlite3"), self.runner, fixture=False)
        self.assertEqual(resumed.dispatch(original), cancelled)
        self.assertEqual(resumed.cancel(check_id, original), cancelled)
        self.assertFalse(resumed.step())
        self.assertEqual(self.runner.calls, 0)

    def test_original_cancel_rejects_key_manifest_and_check_conflicts(self):
        original = request()
        queued = self.engine.dispatch(original)
        changed = request(candidate="theorem L_test_001 : True := True.intro\n")
        for check_id, value, code in (
            (intent_digest(changed), changed, "operation_conflict"),
            ("f" * 64, original, "check_id_mismatch"),
            (queued["check_id"], request(operation="other-operation"), "intent_already_bound"),
        ):
            with self.assertRaises(WorkerError) as conflict:
                self.engine.cancel(check_id, value)
            self.assertEqual(conflict.exception.code, code)
            self.assertEqual(self.engine.read(queued["check_id"]), queued)
        malformed = copy.deepcopy(original)
        malformed["manifest"]["statement"] = "False"
        with self.assertRaises(WorkerError) as conflict:
            self.engine.cancel(queued["check_id"], malformed)
        self.assertEqual(conflict.exception.code, "input_hash_mismatch")
        self.assertEqual(self.engine.read(queued["check_id"]), queued)
        self.assertEqual(self.engine.cancel(queued["check_id"], original)["state"], "cancelled")
        self.assertEqual(self.runner.calls, 0)

    def test_cancellation_wins_while_original_dispatch_is_waiting_for_admission(self):
        original = request()
        entered = threading.Event()
        resume = threading.Event()
        result = []
        create = self.store.create
        def delayed_create(*args, **kwargs):
            entered.set()
            if not resume.wait(3):
                raise RuntimeError("Dispatch fixture was not resumed.")
            return create(*args, **kwargs)
        with patch.object(self.store, "create", side_effect=delayed_create):
            dispatch = threading.Thread(target=lambda: result.append(self.engine.dispatch(original)))
            dispatch.start()
            try:
                self.assertTrue(entered.wait(2))
                cancelled = self.engine.cancel(intent_digest(original), original)
                self.assertEqual(cancelled["state"], "cancelled")
            finally:
                resume.set()
                dispatch.join(3)
        self.assertFalse(dispatch.is_alive())
        self.assertEqual(result, [cancelled])
        self.assertFalse(self.engine.step())
        self.assertEqual(self.runner.calls, 0)

    def test_cancel_running_is_confirmed_without_replacement(self):
        self.runner.delay = 1
        job = self.engine.dispatch(request())
        thread = threading.Thread(target=self.engine.step)
        thread.start()
        deadline = time.monotonic() + 2
        while self.engine.read(job["check_id"])["state"] != "running" and time.monotonic() < deadline:
            time.sleep(0.01)
        self.engine.cancel(job["check_id"])
        thread.join(3)
        self.assertFalse(thread.is_alive())
        self.assertEqual(self.runner.calls, 1)
        self.assertEqual(self.engine.read(job["check_id"])["receipt"]["verdict"], "cancelled")

    def test_acknowledged_cancellation_wins_at_terminal_commit(self):
        job = self.engine.dispatch(request())
        row = self.store.start(job["check_id"], 2700)
        prepared = make_receipt(row, empty_result("Fixture finished.", execution="fixture"), DEFAULT_LIMITS)
        self.store.prepare(job["check_id"], prepared)
        self.assertEqual(self.engine.cancel(job["check_id"])["state"], "cancel_requested")
        self.store.finish(job["check_id"], prepared)
        terminal = self.engine.read(job["check_id"])
        self.assertEqual(terminal["state"], "cancelled")
        self.assertEqual(terminal["receipt"]["verdict"], "cancelled")
        receipt = dict(terminal["receipt"])
        receipt_hash = receipt.pop("receipt_sha256")
        self.assertEqual(digest(receipt), receipt_hash)

    def test_delayed_start_and_failed_removal_block_terminal_receipt_and_next_job(self):
        class DelayedStartFixture(FixtureRunner):
            status = "created"
            name = DockerRunner.name
            cleanup = DockerRunner.cleanup

            def inspect(self, check_id):
                return None if self.status is None else {"State": {"Status": self.status, "Running": self.status == "running", "ExitCode": 0}}

            def run(self, job, is_cancelled, recover=False):
                self.calls += 1
                result = DockerRunner.run(self, job, is_cancelled, recover)
                return {**result, "execution": "fixture"}

        runner = DelayedStartFixture()
        engine = Engine(self.store, runner, fixture=True)
        with patch("pnp_worker.store.utc_now", return_value=utc_now()):
            first = engine.dispatch(request())
            second = engine.dispatch(request(operation="second", candidate="theorem L_test_001 : True := by\n  trivial\n"))
        self.assertGreater(first["check_id"], second["check_id"])
        removal_calls = []
        def failed_remove(argv, timeout):
            removal_calls.append(argv)
            runner.status = "running"
            return subprocess.CompletedProcess(argv, 1, b"", b"Removal was not acknowledged.")
        with patch("pnp_worker.runner.run_command", side_effect=failed_remove):
            self.assertFalse(engine.step())
            self.assertIsNotNone(self.store.get(first["check_id"])["prepared_json"])
            self.assertIsNone(engine.read(first["check_id"])["receipt"])
            self.assertFalse(engine.step())
            self.assertEqual(engine.read(second["check_id"])["state"], "queued")
            self.assertEqual(runner.calls, 1)
        def confirmed_remove(argv, timeout):
            runner.status = None
            return subprocess.CompletedProcess(argv, 0, b"removed", b"")
        resumed = Engine(Store(self.path / "checks.sqlite3"), runner, fixture=True)
        with patch("pnp_worker.runner.run_command", side_effect=confirmed_remove):
            self.assertTrue(resumed.step())
        self.assertEqual(runner.calls, 1)
        self.assertEqual(resumed.read(first["check_id"])["receipt"]["verdict"], "fault")
        self.assertEqual(resumed.read(second["check_id"])["state"], "queued")
        self.assertTrue(all(command[:3] == ["docker", "rm", "--force"] for command in removal_calls))

    def test_started_cleanup_keeps_priority_over_newer_admission_after_clock_rollback(self):
        with patch("pnp_worker.store.utc_now", return_value="2026-11-23T14:00:00.123Z"):
            first = self.engine.dispatch(request())
        started = self.store.start(first["check_id"], 60)
        self.store.prepare(first["check_id"], make_receipt(started, empty_result("Fixture cleanup pending."), self.runner.limits))
        with patch("pnp_worker.store.utc_now", return_value="2026-11-23T13:59:59.999Z"):
            second = self.engine.dispatch(request(operation="later", candidate="theorem L_test_001 : True := by\n  trivial\n"))
        reopened = Store(self.path / "checks.sqlite3")
        self.assertEqual([item["check_id"] for item in reopened.pending()], [first["check_id"], second["check_id"]])

    def test_readiness_and_qualification_cannot_be_faked_by_fixture(self):
        capabilities = self.engine.capabilities()
        self.assertFalse(capabilities["ready"])
        self.assertFalse(capabilities["provisioned"])
        self.assertFalse(capabilities["qualified"])
        job = self.engine.dispatch(request())
        row = self.store.get(job["check_id"])
        fake = {**empty_result("Fixture tried to claim acceptance.", execution="fixture"), "verdict": "accepted", "exit_code": 0, "inputs_unchanged": True, "official_manifest": {"rests_on": [], "defs": []}}
        receipt = make_receipt(row, fake, DEFAULT_LIMITS)
        self.assertEqual(receipt["verdict"], "fault")
        with self.assertRaises(WorkerError):
            self.store.qualify("0" * 64, receipt)

    def test_production_dispatch_requires_measured_ready_profile(self):
        production = Engine(self.store, FixtureRunner(), fixture=False)
        with self.assertRaises(WorkerError) as caught:
            production.dispatch(request())
        self.assertEqual(caught.exception.code, "worker_not_ready")
        self.assertEqual(len(self.store.pending()), 0)

    def test_exact_hash_path_and_utf8_bounds_are_validated(self):
        valid = request()
        self.assertEqual(validate_request(valid), valid)
        for mutate in (
            lambda item: item.update(candidate_sha256="e" * 64),
            lambda item: item["manifest"].update(file="../../escape.lean"),
            lambda item: item["manifest"].update(statement="False"),
            lambda item: item.update(candidate_source="λ" * 262145),
        ):
            candidate = copy.deepcopy(valid)
            mutate(candidate)
            with self.assertRaises(WorkerError):
                validate_request(candidate)
        with self.assertRaises(WorkerError):
            decode_json(b'{"schema":"one","schema":"two"}')

    def test_artifact_reads_reject_links_and_excess(self):
        target = self.path / "log"
        target.write_bytes(b"12345")
        link = self.path / "link"
        link.symlink_to(target)
        with self.assertRaises(OSError):
            bounded_file(link, 10)
        with self.assertRaises(WorkerError):
            bounded_file(target, 4)

    def test_http_auth_recovery_and_dispatch_use_real_fixture_service(self):
        token = "test-only-" + "x" * 40
        server = ProofHttpServer(("127.0.0.1", 0), self.engine, token)
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        def call(method, path, body=None, authorized=True):
            connection = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=3)
            headers = {"Content-Type": "application/json"}
            if authorized:
                headers["Authorization"] = "Bearer " + token
            connection.request(method, path, body=canonical(body) if body is not None else None, headers=headers)
            response = connection.getresponse()
            value = json.loads(response.read())
            connection.close()
            return response.status, value
        try:
            self.assertEqual(call("GET", "/v1/capabilities", authorized=False)[0], 401)
            self.assertEqual(call("GET", "/v1/operations/missing")[0], 404)
            status, created = call("POST", "/v1/checks", request())
            self.assertEqual(status, 202)
            self.assertEqual(call("POST", "/v1/checks", request())[1], created)
            self.assertEqual(call("GET", "/v1/operations/pnp-check%3Atest")[1], created)
            self.engine.step()
            status, completed = call("GET", "/v1/checks/" + created["check_id"])
            self.assertEqual(status, 200)
            self.assertEqual(completed["receipt"]["execution"], "fixture")
            self.assertEqual(completed["receipt"]["verdict"], "fault")
            late = request(operation="late", candidate="theorem L_test_001 : True := by\n  trivial\n")
            late_id = intent_digest(late)
            calls_before = self.runner.calls
            status, cancelled = call("POST", f"/v1/checks/{late_id}/cancel", {"original": late})
            self.assertEqual(status, 200)
            self.assertEqual(cancelled["state"], "cancelled")
            self.assertEqual(call("POST", "/v1/checks", late)[1], cancelled)
            self.assertFalse(self.engine.step())
            self.assertEqual(self.runner.calls, calls_before)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(3)

    def test_exit_zero_and_counterfeit_marker_do_not_supply_proof_evidence(self):
        spec = importlib.util.spec_from_file_location("pnp_isolated_runtime", ROOT / "image/runtime.py")
        runtime = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(runtime)
        self.assertEqual(runtime.official_verdict(0, b"", True)[0], "fault")
        self.assertEqual(runtime.official_verdict(0, b"ACCEPTED (check): counterfeit without manifest\n", True)[0], "fault")
        self.assertEqual(runtime.official_verdict(137, b"", True)[0], "fault")
        self.assertEqual(runtime.official_verdict(3, b"", False)[0], "fault")

    def test_log_limit_does_not_limit_trusted_artifact_size(self):
        base = self.path / "base"
        (base / "lean/.lake/packages").mkdir(parents=True)
        (base / "trusted-verifier.bin").write_bytes(b"x" * 262144)
        work = self.path / "work"
        output = self.path / "output"
        output.mkdir()
        job = self.path / "job.json"
        job.write_text(canonical({"request": request(), "limits": {**DEFAULT_LIMITS, "output_bytes": 65536}, "deadline_at": "2099-01-01T00:00:00.000Z"}))
        script = """
import importlib.util,json,pathlib,sys
root,base,work,output,job=map(pathlib.Path,sys.argv[1:])
sys.path.insert(0,str(root))
spec=importlib.util.spec_from_file_location('runtime_fixture',root/'image/runtime.py')
runtime=importlib.util.module_from_spec(spec)
spec.loader.exec_module(runtime)
runtime.BASE,runtime.WORK,runtime.OUTPUT=base,work,output
manifest=json.loads(job.read_text())['request']['manifest']
runtime.probe=lambda:{'prewarmed':True,'pins':{key:manifest[key] for key in runtime.PIN_FIELDS if key!='image_sha256'}}
runtime.kill_compilers=lambda:None
runtime.run_bounded=lambda *args,**kwargs:{'code':1,'stdout':b'REFUSED: fixture stops after trusted copy\\n','stderr':b'','timed_out':False,'exceeded':False}
record,stdout,stderr=runtime.check(job)
print(json.dumps({'verdict':record['verdict'],'reason':record['reason'],'copied_bytes':(work/'base/trusted-verifier.bin').stat().st_size}))
"""
        child = subprocess.run([sys.executable, "-c", script, str(ROOT), str(base), str(work), str(output), str(job)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=5, check=True)
        result = json.loads(child.stdout)
        self.assertEqual(result["verdict"], "refused")
        self.assertIn("fixture stops after trusted copy", result["reason"])
        self.assertEqual(result["copied_bytes"], 262144)


if __name__ == "__main__":
    unittest.main()
