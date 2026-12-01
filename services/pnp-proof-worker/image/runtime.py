#!/usr/bin/python3
import json
import os
from pathlib import Path
import selectors
import shutil
import signal
import subprocess
import sys
import time
from datetime import datetime, timezone

sys.path.insert(0, "/opt/pnp")
from pnp_worker.contracts import COMMAND_PROFILE, CONTROL_SOURCES, PIN_FIELDS, SOURCE_PINS, canonical, intent_digest, official_verdict, sha256, validate_request

BASE = Path("/opt/pnp/repo")
TOOLCHAIN = Path("/opt/pnp/toolchain/bin")
WORK = Path("/work")
OUTPUT = Path("/output")
OUTSIDER = 65532


def clean_env():
    return {
        "HOME": "/work/home", "LANG": "C.UTF-8", "PATH": f"{TOOLCHAIN}:/usr/bin:/bin",
        "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1", "LAKE_ARTIFACT_CACHE": "false",
        "PYTHONDONTWRITEBYTECODE": "1",
    }


def git(repo, args):
    result = subprocess.run(["git", "-c", f"safe.directory={repo}", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-C", str(repo), *args], env=clean_env(), stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30, check=True)
    return result.stdout.decode().strip()


def file_hash(path):
    with open(path, "rb") as handle:
        import hashlib
        result = hashlib.file_digest(handle, "sha256")
    return result.hexdigest()


def probe():
    pins = {field: file_hash(BASE / path) for path, field in SOURCE_PINS.items()}
    pins["base_sha"] = git(BASE, ["rev-parse", "HEAD"])
    pins["command_profile"] = COMMAND_PROFILE
    manifest = json.loads((BASE / "lean/lake-manifest.json").read_text())
    packages = BASE / "lean/.lake/packages"
    for package in manifest["packages"]:
        if package["type"] == "git" and git(packages / package["name"], ["rev-parse", "HEAD"]) != package["rev"]:
            raise ValueError("A prewarmed dependency differs from its committed revision.")
        if package["type"] == "git":
            git(packages / package["name"], ["diff", "--quiet", "--no-ext-diff", "HEAD", "--"])
    pins["mathlib_sha"] = git(packages / "mathlib", ["rev-parse", "HEAD"])
    git(BASE, ["diff", "--quiet", "--no-ext-diff", "HEAD", "--"])
    if (BASE / "lean/lakefile.lean").exists():
        raise ValueError("Uncommitted alternate Lake configuration exists.")
    toolchain = (BASE / "lean/lean-toolchain").read_text().strip()
    if toolchain != "leanprover/lean4:v4.36.0":
        raise ValueError("Unsupported Lean toolchain.")
    version = subprocess.run([str(TOOLCHAIN / "lean"), "--version"], env=clean_env(), stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15, check=True).stdout.decode()
    if "4.36.0" not in version:
        raise ValueError("Installed Lean does not match the pinned toolchain.")
    prewarmed = (packages / "mathlib/.lake/build/lib/lean/Mathlib.olean").is_file() and (BASE / "lean/.lake/build/bin/checklemma").is_file()
    for suffix in ("lib/lean", "ir"):
        outside = BASE / f"lean/.lake/build/{suffix}/PEqualNP/Outside"
        if outside.exists() and any(outside.rglob("*")):
            raise ValueError("Outside modules must never be prebuilt in the trusted image.")
    files = [*CONTROL_SOURCES, "lean/.lake/build/bin/checklemma"]
    verification = [{"path": path, "sha256": file_hash(BASE / path)} for path in files]
    verification += [{"path": f"toolchain/bin/{name}", "sha256": file_hash(TOOLCHAIN / name)} for name in ("lean", "lake")]
    return {
        "pins": pins, "source_verification": verification, "prewarmed": prewarmed,
        "runtime_sha256": file_hash(Path(__file__)), "launcher_sha256": file_hash(Path("/opt/pnp/lake_locked.py")),
        "contracts_sha256": file_hash(Path("/opt/pnp/pnp_worker/contracts.py")),
    }


def kill_compilers():
    deadline = time.monotonic() + 5
    while True:
        active = False
        for entry in Path("/proc").iterdir():
            if not entry.name.isdigit():
                continue
            try:
                fields = dict(line.split(":", 1) for line in (entry / "status").read_text().splitlines() if ":" in line)
                if int(fields["Uid"].split()[0]) == OUTSIDER and not fields["State"].strip().startswith("Z"):
                    active = True
                    os.kill(int(entry.name), signal.SIGKILL)
            except (OSError, KeyError, ValueError):
                pass
        if not active:
            return
        if time.monotonic() >= deadline:
            raise RuntimeError("Compiler descendants did not stop before verification.")
        time.sleep(0.01)


def run_bounded(argv, cwd, env, deadline, limit, retained=None):
    process = subprocess.Popen(argv, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    streams = {"stdout": bytearray(), "stderr": bytearray()}
    files = {name: open(path, "wb", buffering=0) for name, path in (retained or {}).items()}
    selector = selectors.DefaultSelector()
    for name, stream in (("stdout", process.stdout), ("stderr", process.stderr)):
        os.set_blocking(stream.fileno(), False)
        selector.register(stream, selectors.EVENT_READ, name)
    timed_out = exceeded = False
    termination_at = None
    while selector.get_map() or process.poll() is None:
        now = time.time()
        if now >= deadline or exceeded:
            timed_out = timed_out or now >= deadline
            if termination_at is None:
                termination_at = now
                try:
                    os.killpg(process.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
            elif now - termination_at >= 2:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                kill_compilers()
        for key, _ in selector.select(0.1):
            chunk = os.read(key.fd, 65536)
            if not chunk:
                selector.unregister(key.fileobj)
                key.fileobj.close()
                continue
            used = sum(len(value) for value in streams.values())
            remaining = max(0, limit - used)
            streams[key.data].extend(chunk[:remaining])
            if key.data in files:
                files[key.data].write(chunk[:remaining])
            if len(chunk) > remaining:
                exceeded = True
        if termination_at and now - termination_at > 10:
            for key in list(selector.get_map().values()):
                selector.unregister(key.fileobj)
                key.fileobj.close()
            kill_compilers()
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
    selector.close()
    for handle in files.values():
        handle.close()
    code = process.wait(timeout=5)
    return {"code": code, "stdout": bytes(streams["stdout"]), "stderr": bytes(streams["stderr"]), "timed_out": timed_out, "exceeded": exceeded}


def lock_tree(root):
    for path in [root, *root.rglob("*")]:
        if path.is_symlink():
            continue
        mode = path.stat().st_mode
        path.chmod(0o755 if path.is_dir() or mode & 0o111 else 0o644)


def check(input_path=Path("/input/job.json")):
    job = json.loads(input_path.read_text())
    request = validate_request(job["request"])
    manifest = request["manifest"]
    limit = job["limits"]["output_bytes"]
    deadline = datetime.fromisoformat(job["deadline_at"].replace("Z", "+00:00")).timestamp()
    record = {
        "schema": "spawn.pnp.isolated-result.v1", "intent_sha256": intent_digest(request),
        "verdict": "fault", "reason": "The isolated checker did not finish.", "exit_code": None, "signal": None,
        "timed_out": False, "output_limit_exceeded": False, "inputs_unchanged": False,
        "official_manifest": None, "command": [], "wall_seconds": job["limits"]["max_wall_seconds"],
    }
    stdout = bytearray()
    stderr = bytearray()
    try:
        measured = probe()
        if not measured["prewarmed"] or any(measured["pins"][key] != manifest[key] for key in PIN_FIELDS if key != "image_sha256"):
            raise ValueError("The runtime sources or toolchain differ from the pinned request.")
        for path in (WORK / "home", WORK / "control", WORK / "private", WORK / "queue", OUTPUT / "builds"):
            path.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(OUTPUT, 0o700)
        tree = WORK / "base"
        shutil.copytree(BASE, tree, symlinks=True, ignore=lambda source, names: ["packages"] if Path(source) == BASE / "lean/.lake" else [])
        (tree / "lean/.lake/packages").symlink_to(BASE / "lean/.lake/packages", target_is_directory=True)
        control = WORK / "control"
        proof = control / "proof.lean"
        proof.write_text(request["candidate_source"], encoding="utf-8")
        statement = control / "statement.txt"
        statement.write_text(manifest["statement"], encoding="utf-8")
        imports = control / "imports.json"
        imports.write_text(canonical(manifest["imports"]))
        guard = tree / ".github/scripts/outside-guard.mjs"
        env = clean_env()
        for command in (
            ["node", str(guard), "imports", str(proof), str(imports), manifest["file"], "check"],
            ["node", str(guard), "closure", str(tree), str(imports), manifest["file"], str(control), "check"],
        ):
            checked = run_bounded(command, tree, env, min(deadline, time.time() + 60), max(1, limit - len(stderr)))
            stderr.extend(checked["stdout"] + checked["stderr"])
            if checked["timed_out"] or checked["exceeded"]:
                record.update(timed_out=checked["timed_out"], output_limit_exceeded=checked["exceeded"])
                raise ValueError("The official guard exceeded its execution or output bound.")
            if checked["code"]:
                lines = checked["stdout"].decode(errors="replace").splitlines()
                record.update(exit_code=checked["code"], verdict="refused" if checked["code"] == 1 and lines and lines[-1].startswith("REFUSED:") else "fault", reason=lines[-1][:4096] if lines else "The official guard did not complete.")
                return record, bytes(stdout), bytes(stderr)
        outside = (control / "outside-imports.txt").read_text().splitlines()
        base_imports = (control / "base-imports.txt").read_text().splitlines()
        checker_seconds = min(1200 + 240 * len(outside), 2700)
        source_outside = tree / "lean/PEqualNP/Outside"
        aside = WORK / "saved-outside"
        if source_outside.is_symlink():
            raise ValueError("The pinned outside source directory is not a plain directory.")
        if source_outside.exists():
            source_outside.rename(aside)
        prepared = None
        try:
            env.update(PEQUALNP_REAL_LAKE=str(TOOLCHAIN / "lake"), PEQUALNP_HOME=str(WORK / "queue"))
            command = [str(tree / "tools/bin/lake"), "build", "checklemma", "+Mathlib", "+PEqualNP.Defs", *["+" + module for module in base_imports]]
            prepared = run_bounded(command, tree / "lean", env, deadline, max(1, limit - len(stderr)))
        finally:
            if source_outside.exists() or source_outside.is_symlink():
                raise ValueError("An outside directory appeared during trusted base preparation.")
            if aside.exists():
                aside.rename(source_outside)
        stderr.extend(prepared["stdout"] + prepared["stderr"])
        if prepared["code"] or prepared["timed_out"] or prepared["exceeded"]:
            record.update(exit_code=prepared["code"], timed_out=prepared["timed_out"], output_limit_exceeded=prepared["exceeded"])
            raise ValueError("Trusted base preparation failed before any candidate was compiled.")
        for suffix in ("lib/lean", "ir"):
            artifact = tree / f"lean/.lake/build/{suffix}/PEqualNP/Outside"
            if artifact.exists() and any(artifact.rglob("*")):
                raise ValueError("Trusted preparation produced an outside artifact.")
        source_outside.mkdir(parents=True, exist_ok=True)
        candidate = tree / manifest["file"]
        if candidate.is_symlink():
            raise ValueError("The assigned source path is a symbolic link.")
        candidate.write_text(request["candidate_source"], encoding="utf-8")
        (control / "gitconfig").write_text("[safe]\n\tdirectory = *\n")
        lock_tree(tree)
        for path in control.iterdir():
            path.chmod(0o444)
        control.chmod(0o755)
        for suffix in ("lib/lean", "ir"):
            artifact = tree / f"lean/.lake/build/{suffix}/PEqualNP/Outside"
            artifact.mkdir(parents=True, exist_ok=True)
            artifact.chmod(0o755)
            os.chown(artifact, OUTSIDER, OUTSIDER)
        protected = [candidate, statement, imports, tree / "lean/.lake/build/bin/checklemma", *[tree / path for path in CONTROL_SOURCES], *[tree / "lean" / (module.replace(".", "/") + ".lean") for module in outside]]
        before = {str(path): file_hash(path) for path in protected}
        env.update(PEQUALNP_REAL_LAKE="/opt/pnp/lake_locked.py", PNP_TC_BIN=str(TOOLCHAIN), PNP_GITCONFIG=str(control / "gitconfig"), PNP_BUILD_LOGS=str(OUTPUT / "builds"), PNP_CONTROL=str(control), PNP_OUTPUT_LIMIT=str(limit), TMPDIR=str(WORK / "private"))
        command = ["node", str(tree / "tools/check-lean.mjs"), str(candidate), str(statement), "check"]
        record["command"] = ["timeout", "-k", "30", str(checker_seconds), *command]
        checked = run_bounded(record["command"], tree, env, min(deadline, time.time() + checker_seconds + 30), max(1, limit - len(stderr)), {"stdout": OUTPUT / "stdout.bin", "stderr": OUTPUT / "official-stderr.bin"})
        kill_compilers()
        stdout.extend(checked["stdout"])
        stderr.extend(checked["stderr"])
        for build in sorted((OUTPUT / "builds").iterdir()):
            for name in ("command.json", "stdout", "stderr"):
                log = build / name
                if log.is_file() and not log.is_symlink():
                    remaining = max(0, limit - len(stderr) - len(stdout))
                    with open(log, "rb") as handle:
                        data = handle.read(remaining + 1)
                    stderr.extend(data[:remaining])
                    if len(data) > remaining:
                        (control / "output-limit").touch()
        unchanged = all(file_hash(Path(path)) == value for path, value in before.items())
        log_exceeded = (control / "output-limit").exists()
        timed_out = checked["timed_out"] or checked["code"] == 124
        record.update(exit_code=checked["code"] if checked["code"] >= 0 else None, signal=-checked["code"] if checked["code"] < 0 else None, timed_out=timed_out, output_limit_exceeded=checked["exceeded"] or log_exceeded, inputs_unchanged=unchanged)
        if timed_out or record["output_limit_exceeded"] or checked["code"] == 137:
            record.update(verdict="fault", reason="The official check exceeded its time/output bound or was killed (exit 137 does not establish OOM).")
        else:
            verdict, reason, dependency_manifest = official_verdict(checked["code"], checked["stdout"], unchanged, manifest["module"], request["candidate_sha256"])
            record.update(verdict=verdict, reason=reason, official_manifest=dependency_manifest)
        if len(stderr) + len(stdout) > limit:
            record.update(verdict="fault", output_limit_exceeded=True, reason="The complete checker output exceeded its bound.")
            stderr = stderr[:max(0, limit - len(stdout))]
    except Exception as error:
        record.update(verdict="fault", reason=str(error)[:4096])
    finally:
        kill_compilers()
    return record, bytes(stdout), bytes(stderr)


def main():
    if sys.argv[1:] == ["probe"]:
        print(canonical(probe()))
        return
    if sys.argv[1:] != ["check"]:
        raise SystemExit(3)
    record, stdout, stderr = check()
    for name, data in (("stdout", stdout), ("stderr", stderr)):
        (OUTPUT / f"{name}.bin").write_bytes(data)
        record[f"{name}_sha256"] = sha256(data)
    temporary = OUTPUT / "result.pending"
    with open(temporary, "w", encoding="utf-8") as handle:
        handle.write(canonical(record))
        handle.flush()
        os.fsync(handle.fileno())
    temporary.replace(OUTPUT / "result.json")
    raise SystemExit(0 if record["verdict"] == "accepted" else 1 if record["verdict"] in ("rejected", "refused") else 3)


if __name__ == "__main__":
    main()
