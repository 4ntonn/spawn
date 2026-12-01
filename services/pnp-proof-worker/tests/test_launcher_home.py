"""Compiler HOME allocation boundaries; no Lean or container qualification."""
from pathlib import Path
import stat
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "image"))
from lake_locked import OUTSIDER, allocate_build_home


class LauncherHomeTests(unittest.TestCase):
    def test_existing_outsider_symlink_is_not_reused_or_followed(self):
        with tempfile.TemporaryDirectory() as directory:
            parent = Path(directory)
            target = parent / "protected"
            target.mkdir(mode=0o755)
            (target / "marker").write_bytes(b"unchanged")
            previous = parent / "outsider"
            previous.symlink_to(target, target_is_directory=True)
            before = target.stat()
            with patch("lake_locked.os.chown") as chown:
                home = allocate_build_home(parent)
            self.assertNotEqual(home, previous)
            self.assertTrue(previous.is_symlink())
            self.assertTrue(home.is_dir())
            self.assertFalse(home.is_symlink())
            self.assertEqual(stat.S_IMODE(home.stat().st_mode), 0o700)
            chown.assert_called_once_with(home, OUTSIDER, OUTSIDER, follow_symlinks=False)
            self.assertEqual((target.stat().st_uid, target.stat().st_gid, target.stat().st_mode),
                             (before.st_uid, before.st_gid, before.st_mode))
            self.assertEqual((target / "marker").read_bytes(), b"unchanged")

    def test_each_build_gets_a_distinct_home_even_if_previous_is_replaced(self):
        with tempfile.TemporaryDirectory() as directory:
            parent = Path(directory)
            target = parent / "protected"
            target.mkdir()
            with patch("lake_locked.os.chown") as chown:
                first = allocate_build_home(parent)
                first.rmdir()
                first.symlink_to(target, target_is_directory=True)
                second = allocate_build_home(parent)
            self.assertNotEqual(first, second)
            self.assertTrue(first.is_symlink())
            self.assertTrue(second.is_dir())
            self.assertFalse(second.is_symlink())
            self.assertEqual([call.args[0] for call in chown.call_args_list], [first, second])
            self.assertTrue(all(call.kwargs == {"follow_symlinks": False} for call in chown.call_args_list))


if __name__ == "__main__":
    unittest.main()
