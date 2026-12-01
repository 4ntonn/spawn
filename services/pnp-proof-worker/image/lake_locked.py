#!/usr/bin/python3
import json
import os
from pathlib import Path
import sys
import tempfile
import time

from runtime import OUTSIDER, TOOLCHAIN, kill_compilers, run_bounded


def allocate_build_home(parent="/tmp"):
    # A previous compiler owns its HOME and may replace it with a symlink.
    # Start every build in a newly created private directory instead.
    home = Path(tempfile.mkdtemp(prefix="pnp-outsider-", dir=parent))
    os.chown(home, OUTSIDER, OUTSIDER, follow_symlinks=False)
    return home


def main():
    if os.getuid() != 0:
        raise SystemExit(3)
    args = sys.argv[1:]
    if not args or args[0] != "build":
        os.execve(str(TOOLCHAIN / "lake"), [str(TOOLCHAIN / "lake"), *args], os.environ.copy())
    control = Path(os.environ["PNP_CONTROL"])
    logs = Path(os.environ["PNP_BUILD_LOGS"])
    limit = int(os.environ["PNP_OUTPUT_LIMIT"])
    used = sum(path.stat().st_size for path in logs.rglob("*") if path.is_file())
    if used >= limit:
        (control / "output-limit").touch()
        raise SystemExit(125)
    directory = Path(tempfile.mkdtemp(prefix="build-", dir=logs))
    home = allocate_build_home()
    child_env = {
        "HOME": str(home), "LANG": "C.UTF-8", "PATH": f"{TOOLCHAIN}:/usr/bin:/bin",
        "LAKE_ARTIFACT_CACHE": "false", "LEAN_NUM_THREADS": "3",
        "GIT_CONFIG_GLOBAL": os.environ["PNP_GITCONFIG"], "GIT_CONFIG_NOSYSTEM": "1",
    }
    command = [
        "/usr/bin/setpriv", "--reuid=65532", "--regid=65532", "--clear-groups", "--no-new-privs",
        "--inh-caps=-all", "--ambient-caps=-all", "--bounding-set=-all", str(TOOLCHAIN / "lake"), *args,
    ]
    try:
        result = run_bounded(command, Path.cwd(), child_env, time.time() + 1800, limit - used, {name: directory / name for name in ("stdout", "stderr")})
    finally:
        kill_compilers()
    for stream in ("stdout", "stderr"):
        (directory / stream).write_bytes(result[stream])
    (directory / "command.json").write_text(json.dumps({"argv": ["lake", *args], "exit_code": result["code"], "timed_out": result["timed_out"], "output_limit_exceeded": result["exceeded"]}, separators=(",", ":")))
    if result["exceeded"]:
        (control / "output-limit").touch()
    sys.stdout.buffer.write(result["stdout"])
    sys.stderr.buffer.write(result["stderr"])
    sys.stdout.buffer.flush()
    sys.stderr.buffer.flush()
    raise SystemExit(125 if result["exceeded"] else 124 if result["timed_out"] else result["code"] if result["code"] >= 0 else 128 - result["code"])


if __name__ == "__main__":
    main()
