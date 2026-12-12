"""A render input that Modal restarts must not count its clips twice.

Modal can preempt any Function, GPU Functions included, and then "restart
it on the same input" (https://modal.com/docs/guide/preemption); retries=0
does not stop that. The interrupt is not an Exception, so the first run
leaves its row "running" with the clips it already recorded. The restart
renders every clip again and on base appended them, so a 2-clip render
reported 3 or 4 records, with index 0 twice.
"""

import unittest

import test_app_render_progress as progress  # installs the modal stub

app = progress.app


def _record(index, digest):
    return {"index": index, "bytes": 1000 + index, "sha256": digest * 64}


class RenderRestartTests(unittest.TestCase):
    def setUp(self):
        self.case = progress.RenderProgressTests()
        self.case.setUp()

    def tearDown(self):
        self.case.tearDown()

    def _first_run_preempted_after(self, count):
        def render_chosen(payload, on_clip=None):
            for index in range(count):
                on_clip(_record(index, "a"))
            raise KeyboardInterrupt  # Modal's preemption interrupt
        self.case.runner.render_chosen = render_chosen
        app.jobs["job"] = {"state": "queued", "suggestion_sha256": None, "renders": [], "error": None}
        with self.assertRaises(KeyboardInterrupt):
            app.process_render({"job_id": "job", "clips": [{}, {}]})
        self.assertEqual(app.jobs["job"]["state"], "running")

    def test_restart_progress_counts_each_clip_once(self):
        self._first_run_preempted_after(1)
        seen = []

        def render_chosen(payload, on_clip=None):
            on_clip(_record(0, "b"))
            seen.append(app._view("job")["renders"])
            on_clip(_record(1, "b"))
            seen.append(app._view("job")["renders"])
            return {"suggestion_sha256": "c" * 64, "renders": [_record(0, "b"), _record(1, "b")]}
        self.case.runner.render_chosen = render_chosen
        app.process_render({"job_id": "job", "clips": [{}, {}]})
        self.assertEqual(seen, [[_record(0, "b")], [_record(0, "b"), _record(1, "b")]])

    def test_failed_restart_reports_each_clip_once(self):
        self._first_run_preempted_after(2)

        def render_chosen(payload, on_clip=None):
            on_clip(_record(0, "b"))
            raise progress.PolicyError("SUGGESTION_UPLOAD_FAILED")
        self.case.runner.render_chosen = render_chosen
        with self.assertRaises(progress.PolicyError):
            app.process_render({"job_id": "job", "clips": [{}, {}]})
        view = app._view("job")
        self.assertEqual(view["state"], "failed")
        # Clip 0 was uploaded again; clip 1 is still at its put_url from the first run.
        self.assertEqual(view["renders"], [_record(0, "b"), _record(1, "a")])


if __name__ == "__main__":
    unittest.main()
