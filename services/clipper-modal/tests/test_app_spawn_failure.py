"""A failed Modal .spawn() after claiming a job ID must not wedge the job in queued."""

import asyncio
import os
import sys
import unittest
from unittest import mock

from test_app_job_claim import (
    SECRET,
    _Request,
    _import_body,
    _install_stubs,
    _job_body,
    _render_body,
)


class SpawnFailureTest(unittest.TestCase):
    def setUp(self):
        sys.modules.pop("spawn_clipper.app", None)
        patcher = mock.patch.dict(sys.modules, _install_stubs())
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(sys.modules.pop, "spawn_clipper.app", None)
        env = mock.patch.dict(os.environ, {"SPAWN_CLIP_MODAL_SECRET": SECRET})
        env.start()
        self.addCleanup(env.stop)
        import spawn_clipper.app as app

        self.app = app
        self.routes = app.api.fn().routes

    def test_failed_analysis_spawn_marks_job_failed_instead_of_wedged_queued(self):
        with mock.patch.object(self.app.process, "spawn", side_effect=RuntimeError("modal unavailable")):
            with self.assertRaises(RuntimeError):
                asyncio.run(self.routes[("POST", "/v1/jobs")](_Request("/v1/jobs", _job_body())))

        view = self.app._view("clipjob_abc")
        self.assertEqual(view["state"], "failed")
        self.assertEqual(view["error"], "CLIP_SPAWN_FAILED")

        # Retrying the same job_id still returns duplicate terminal failure rather than starting a second run.
        retry = asyncio.run(self.routes[("POST", "/v1/jobs")](_Request("/v1/jobs", _job_body())))
        self.assertEqual(retry.status_code, 202)
        self.assertTrue(retry.content["duplicate"])
        self.assertEqual(retry.content["state"], "failed")
        self.assertEqual(retry.content["error"], "CLIP_SPAWN_FAILED")
        self.assertEqual(self.app.process.spawned, [])

    def test_failed_render_spawn_marks_job_failed_and_preserves_concurrent_cancel(self):
        with mock.patch.object(self.app.process_render, "spawn", side_effect=RuntimeError("modal unavailable")):
            with self.assertRaises(RuntimeError):
                asyncio.run(self.routes[("POST", "/v1/renders")](_Request("/v1/renders", _render_body())))

        view = self.app._view("clipjob_abc")
        self.assertEqual(view["state"], "failed")
        self.assertEqual(view["error"], "CLIP_SPAWN_FAILED")

        # If a cancellation landed during spawn(), cancellation remains authoritative.
        self.app.jobs.clear()
        self.app.cancelled.clear()

        def cancel_then_fail(_payload):
            self.app._cancel_job("clipjob_abc")
            raise RuntimeError("modal unavailable")

        with mock.patch.object(self.app.process_render, "spawn", side_effect=cancel_then_fail):
            with self.assertRaises(RuntimeError):
                asyncio.run(self.routes[("POST", "/v1/renders")](_Request("/v1/renders", _render_body())))

        cancelled_view = self.app._view("clipjob_abc")
        self.assertEqual(cancelled_view["state"], "failed")
        self.assertEqual(cancelled_view["error"], "CANCELLED")

    def test_failed_import_spawn_writes_terminal_failure_without_overwriting_cancel(self):
        with mock.patch.object(self.app.process_import, "spawn", side_effect=RuntimeError("modal unavailable")):
            with self.assertRaises(RuntimeError):
                asyncio.run(self.routes[("POST", "/v1/imports")](_Request("/v1/imports", _import_body())))

        view = self.app._import_view("srcimport_abc")
        self.assertEqual(view["state"], "failed")
        self.assertEqual(view["error"], "IMPORT_SPAWN_FAILED")

        # Concurrent cancel during spawn() keeps CANCELLED terminal state.
        self.app.imports.clear()

        def cancel_then_fail(_payload):
            self.app._cancel_import("srcimport_abc")
            raise RuntimeError("modal unavailable")

        with mock.patch.object(self.app.process_import, "spawn", side_effect=cancel_then_fail):
            with self.assertRaises(RuntimeError):
                asyncio.run(self.routes[("POST", "/v1/imports")](_Request("/v1/imports", _import_body())))

        cancelled_view = self.app._import_view("srcimport_abc")
        self.assertEqual(cancelled_view["state"], "failed")
        self.assertEqual(cancelled_view["error"], "CANCELLED")


if __name__ == "__main__":
    unittest.main()
