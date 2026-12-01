#!/usr/bin/env python3
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess

from pnp_worker.contracts import COMMAND_PROFILE, CONTROL_SOURCES, DEFAULT_LIMITS, SOURCE_PINS, canonical, sha256, validate_source_files, verify_source_files

ROOT = Path(__file__).resolve().parent
ENV = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": "/nonexistent", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1", **{key: os.environ[key] for key in ("DOCKER_HOST", "XDG_RUNTIME_DIR") if key in os.environ}}


def run(args, cwd=None):
    return subprocess.run(args, cwd=cwd, env=ENV, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True).stdout.decode().strip()


def plain_git(source, destination, revision, remote_url):
    if not re.fullmatch(r"https://github.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", remote_url):
        raise ValueError("The pinned dependency must have a credential-free public GitHub URL.")
    run(["git", "-c", "core.hooksPath=/dev/null", "clone", "--no-hardlinks", "--no-checkout", "--local", str(source), str(destination)])
    (destination / ".git/config").write_text("[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tlogallrefupdates = false\n[remote \"origin\"]\n\turl = " + remote_url + "\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n")
    shutil.rmtree(destination / ".git/hooks", ignore_errors=True)
    run(["git", "-C", str(destination), "-c", "core.hooksPath=/dev/null", "checkout", "--detach", revision])
    if run(["git", "-C", str(destination), "rev-parse", "HEAD"]) != revision:
        raise ValueError("The trusted checkout differs from the pinned revision.")


def normalize_public_build_cache(path):
    mode = path.lstat().st_mode
    if stat.S_ISDIR(mode):
        public_access = 0o555
    elif stat.S_ISREG(mode):
        public_access = 0o444
    else:
        return
    # The compiler reads public artifacts as UID 65532. Retain file execute bits.
    permissions = (mode | public_access) & 0o755
    if stat.S_IMODE(mode) != permissions:
        path.chmod(permissions)
    if stat.S_ISDIR(mode):
        for child in path.iterdir():
            if child.name != ".git":
                normalize_public_build_cache(child)


def copy_cache(source, target):
    if not source.is_dir():
        raise ValueError(f"Missing prewarmed cache: {source}")
    shutil.copytree(source, target, symlinks=False, ignore=shutil.ignore_patterns("check.lock", "*.lock", "packages", "Outside"))
    build = target / "build"
    if build.is_dir():
        # The checker needs to traverse the copied .lake root to reach build/.
        target.chmod(stat.S_IMODE(target.stat().st_mode) | 0o011)
        normalize_public_build_cache(build)


def prepare(args):
    source = Path(args.checkout).resolve()
    toolchain = Path(args.toolchain).resolve()
    target = Path(args.output).resolve()
    pins = json.loads((ROOT / "source-pins.json").read_text())
    if target.exists():
        raise ValueError("Choose a new empty build-context path.")
    if not re.fullmatch(r"[A-Za-z0-9._:/-]+@sha256:[0-9a-f]{64}", args.base_image):
        raise ValueError("The audited Linux build image must be pinned by an immutable repository digest.")
    for item in pins["files"]:
        if sha256((source / item["path"]).read_bytes()) != item["sha256"]:
            raise ValueError(f"Trusted source hash mismatch: {item['path']}")
    if run(["git", "-C", str(source), "rev-parse", "HEAD"]) != pins["revision"]:
        raise ValueError("The source checkout must be the audited immutable revision.")
    run(["git", "-C", str(source), "diff", "--quiet", "--no-ext-diff", "HEAD", "--"])
    if "4.36.0" not in run([str(toolchain / "bin/lean"), "--version"]):
        raise ValueError("The installed Lean toolchain does not match 4.36.0.")
    target.mkdir(parents=True, mode=0o700)
    repo = target / "repo"
    plain_git(source, repo, pins["revision"], pins["repository"])
    (repo / "lean/.lake").mkdir()
    packages = repo / "lean/.lake/packages"
    packages.mkdir()
    dependencies = json.loads((source / "lean/lake-manifest.json").read_text())["packages"]
    for dependency in dependencies:
        if dependency["type"] != "git":
            raise ValueError("Only the committed Git dependency profile is supported.")
        name = dependency["name"]
        if not re.fullmatch(r"[A-Za-z0-9_-]+", name):
            raise ValueError("Invalid dependency package name.")
        original = source / "lean/.lake/packages" / name
        plain_git(original, packages / name, dependency["rev"], dependency["url"])
        copy_cache(original / ".lake", packages / name / ".lake")
    shutil.copytree(toolchain, target / "toolchain", symlinks=False)
    for name in ("runtime.py", "lake_locked.py", "check.sh", "prewarm.py", "Dockerfile"):
        shutil.copyfile(ROOT / "image" / name, target / name)
    (target / "pnp_worker").mkdir()
    for name in ("__init__.py", "contracts.py"):
        shutil.copyfile(ROOT / "pnp_worker" / name, target / "pnp_worker" / name)
    (target / "base-image.txt").write_text(args.base_image + "\n")
    print(canonical({"context": str(target), "base_image": args.base_image, "revision": pins["revision"], "next": "Build this context offline with the pinned base image, then run provision.py register."}))


def register(args):
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", args.image):
        raise ValueError("Register the built image by its immutable Docker image id.")
    inspected = json.loads(run(["docker", "image", "inspect", args.image]))[0]
    if inspected["Id"] != args.image or inspected["Os"] != "linux":
        raise ValueError("The installed Linux image identity does not match.")
    output = run(["docker", "run", "--rm", "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--user=65532:65532", "--memory=512m", "--memory-swap=512m", "--pids-limit=64", "--cpus=1", "--entrypoint=/usr/bin/python3", args.image, "/opt/pnp/runtime.py", "probe"])
    measured = json.loads(output)
    source = json.loads((ROOT / "source-pins.json").read_text())
    expected = {SOURCE_PINS[item["path"]]: item["sha256"] for item in source["files"] if item["path"] in SOURCE_PINS}
    expected.update(base_sha=source["revision"], mathlib_sha=source["mathlib_revision"], command_profile=COMMAND_PROFILE)
    if measured["pins"] != expected or not measured["prewarmed"]:
        raise ValueError("Measured image sources differ from the audited profile.")
    source_files = validate_source_files({item["path"]: item["sha256"] for item in source["files"] if item["path"] in CONTROL_SOURCES})
    verify_source_files(measured.get("source_verification"), source_files)
    scaffold = {"runtime_sha256": sha256((ROOT / "image/runtime.py").read_bytes()), "launcher_sha256": sha256((ROOT / "image/lake_locked.py").read_bytes()), "contracts_sha256": sha256((ROOT / "pnp_worker/contracts.py").read_bytes())}
    if any(measured[key] != value for key, value in scaffold.items()):
        raise ValueError("Measured image scaffold differs from this implementation.")
    profile = {"schema": "spawn.pnp.worker-profile.v1", "pins": {**expected, "image_sha256": args.image[7:]}, "source_files": source_files, "limits": DEFAULT_LIMITS, **scaffold}
    with open(args.output, "x", encoding="utf-8") as handle:
        handle.write(json.dumps(profile, indent=2) + "\n")
    print(canonical({"profile": str(Path(args.output).resolve()), "qualified": False, "next": "Provision rootless resource limits and perform a real isolated qualification before serving production dispatch."}))


def main():
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="command", required=True)
    prep = commands.add_parser("prepare")
    prep.add_argument("--checkout", required=True)
    prep.add_argument("--toolchain", required=True)
    prep.add_argument("--base-image", required=True)
    prep.add_argument("--output", required=True)
    reg = commands.add_parser("register")
    reg.add_argument("--image", required=True)
    reg.add_argument("--output", required=True)
    args = parser.parse_args()
    (prepare if args.command == "prepare" else register)(args)


if __name__ == "__main__":
    main()
