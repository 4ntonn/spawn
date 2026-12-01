"""Source-closure regression checks. These fixtures do not qualify a real image."""
import copy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from pnp_worker.contracts import CONTROL_SOURCES, DEFAULT_LIMITS, PIN_FIELDS, SOURCE_PINS, WorkerError, validate_source_files, verify_source_files
from pnp_worker.runner import DockerRunner
from provision import copy_cache
from test_worker import request


class SourceProfileTests(unittest.TestCase):
    def setUp(self):
        self.files = {path: "a" * 64 for path in CONTROL_SOURCES}
        self.measured = [{"path": path, "sha256": value} for path, value in self.files.items()]

    def test_imported_public_cache_is_readable_by_the_checker(self):
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "source/.lake"
            target = Path(temporary) / "package/.lake"
            build = source / "build/lib"
            build.mkdir(parents=True, mode=0o700)
            source.chmod(0o700)
            trace = build / "LibraryNote.trace"
            trace.write_bytes(b"public trace")
            trace.chmod(0o600)
            executable = build / "tool"
            executable.touch(mode=0o700)
            (source / "package-state").touch(mode=0o600)

            copy_cache(source, target)

            self.assertEqual(target.stat().st_mode & 0o777, 0o711)
            self.assertEqual(source.stat().st_mode & 0o777, 0o700)
            self.assertEqual((target / "build/lib/LibraryNote.trace").read_bytes(), b"public trace")
            self.assertEqual((target / "build/lib/LibraryNote.trace").stat().st_mode & 0o777, 0o644)
            self.assertEqual((target / "build/lib").stat().st_mode & 0o777, 0o755)
            self.assertEqual((target / "build/lib/tool").stat().st_mode & 0o777, 0o744)
            self.assertEqual((target / "package-state").stat().st_mode & 0o777, 0o600)
            self.assertEqual(trace.stat().st_mode & 0o777, 0o600)

    def test_missing_duplicate_or_changed_control_cannot_pass(self):
        verify_source_files(self.measured, self.files)
        for path in CONTROL_SOURCES:
            for changed in (False, True):
                measurement = copy.deepcopy(self.measured)
                index = next(k for k, item in enumerate(measurement) if item["path"] == path)
                if changed:
                    measurement[index]["sha256"] = "b" * 64
                else:
                    measurement.pop(index)
                with self.subTest(path=path, changed=changed), self.assertRaises(WorkerError):
                    verify_source_files(measurement, self.files)
        with self.assertRaises(WorkerError):
            verify_source_files(self.measured + [self.measured[0]], self.files)

    def test_old_profile_requires_registration_and_qualification_again(self):
        for files in (None, {path: self.files[path] for path in SOURCE_PINS}, {**self.files, "unreviewed": "a" * 64}):
            with self.subTest(files=files), self.assertRaises(WorkerError):
                validate_source_files(files)
        source = json.loads((ROOT / "source-pins.json").read_text())
        validate_source_files({item["path"]: item["sha256"] for item in source["files"] if item["path"] in CONTROL_SOURCES})

    def test_launch_mounts_executable_work_and_nonexecutable_tmp(self):
        original = request()
        pins = {key: original["manifest"][key] for key in PIN_FIELDS}
        with tempfile.TemporaryDirectory() as temporary:
            profile = Path(temporary) / "profile.json"
            profile.write_text(json.dumps({"schema": "spawn.pnp.worker-profile.v1", "pins": pins, "source_files": self.files}))
            runner = DockerRunner(profile, temporary)
            job = {"check_id": "mount-check", "request_json": json.dumps(original), "deadline_at": "2026-01-01T00:00:00Z"}
            with patch("pnp_worker.runner.os.sched_getaffinity", return_value={0, 1}, create=True), patch(
                "pnp_worker.runner.run_command", return_value=subprocess.CompletedProcess([], 0)
            ) as docker:
                runner.launch(job)
        command = docker.call_args_list[0].args[0]
        self.assertEqual(command[:2], ["docker", "create"])
        self.assertCountEqual([arg for arg in command if arg.startswith("--tmpfs=")], [
            "--tmpfs=/work:rw,exec,nosuid,nodev,size=4294967296,nr_inodes=131072,mode=0755",
            "--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=536870912,nr_inodes=32768,mode=1777",
        ])

    def test_runtime_refuses_build_control_drift_with_matching_primary_pins(self):
        pins = {key: request()["manifest"][key] for key in PIN_FIELDS}
        profile = {"schema": "spawn.pnp.worker-profile.v1", "pins": pins, "limits": DEFAULT_LIMITS,
                   "source_files": self.files, "runtime_sha256": "e" * 64,
                   "launcher_sha256": "f" * 64, "contracts_sha256": "1" * 64}
        measured = {"pins": {key: value for key, value in pins.items() if key != "image_sha256"},
                    "prewarmed": True, "source_verification": self.measured,
                    **{key: profile[key] for key in ("runtime_sha256", "launcher_sha256", "contracts_sha256")}}
        info = {"SecurityOptions": ["name=rootless", "name=seccomp"], "OSType": "linux",
                "CgroupVersion": "2", "CgroupDriver": "systemd", "MemTotal": 16 * 1024 ** 3,
                **{key: True for key in ("MemoryLimit", "SwapLimit", "PidsLimit", "CpuCfsQuota", "CPUSet")}}
        def docker(argv, **kwargs):
            if argv[1] == "info":
                value = info
            elif argv[1] == "image":
                value = [{"Id": "sha256:" + pins["image_sha256"], "Os": "linux"}]
            else:
                value = measured
            return subprocess.CompletedProcess(argv, 0, json.dumps(value).encode(), b"")
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "profile.json"
            path.write_text(json.dumps(profile))
            runner = DockerRunner(path, temporary)
            with patch("pnp_worker.runner.run_command", side_effect=docker), patch("pnp_worker.runner.Path.read_text", return_value="SwapTotal: 12582912 kB\n"), patch("pnp_worker.runner.os.sched_getaffinity", return_value={0, 1}, create=True):
                self.assertTrue(runner.verify())
                for path in ("tools/build.sh", "tools/bin/lake", ".github/scripts/locked-ns.sh"):
                    measured["source_verification"] = [item for item in self.measured if item["path"] != path]
                    with self.subTest(path=path):
                        self.assertFalse(runner.verify())
                        self.assertFalse(runner.provisioned)
                        self.assertIn("source closure", runner.reason)


if __name__ == "__main__":
    unittest.main()
