import errno
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

with patch.object(sys, "path", [str(Path(__file__).resolve().parents[1] / "image"), *sys.path]):
    import prewarm


class PrewarmTests(unittest.TestCase):
    def test_cross_device_compiler_failure_restores_originals(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / "repo"
            outside = base / "lean/PEqualNP/Outside"
            aside = base.parent / "prewarm-outside"
            outside.mkdir(parents=True)
            source = outside / "Candidate.lean"
            source.write_bytes(b"original proof bytes\n")
            source.chmod(0o750)
            (outside / "linked").symlink_to(source.name)

            def failed_build(*args, **kwargs):
                self.assertFalse(outside.exists())
                self.assertEqual((aside / source.name).read_bytes(), b"original proof bytes\n")
                raise subprocess.CalledProcessError(1, args[0])

            with patch.object(prewarm, "BASE", base), \
                    patch.object(Path, "rename", side_effect=OSError(errno.EXDEV, "cross-device link")), \
                    patch.object(subprocess, "run", side_effect=failed_build):
                with self.assertRaises(subprocess.CalledProcessError):
                    prewarm.main()
            self.assertFalse(aside.exists())
            self.assertEqual(source.read_bytes(), b"original proof bytes\n")
            self.assertEqual(source.stat().st_mode & 0o777, 0o750)
            self.assertEqual((outside / "linked").readlink(), Path(source.name))

    def test_occupied_holding_path_denies_build(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / "repo"
            held = base.parent / "prewarm-outside"
            held.symlink_to("unavailable")
            with patch.object(prewarm, "BASE", base), patch.object(subprocess, "run") as run:
                with self.assertRaisesRegex(RuntimeError, "already occupied"):
                    prewarm.main()
                run.assert_not_called()
            self.assertEqual(held.readlink(), Path("unavailable"))
