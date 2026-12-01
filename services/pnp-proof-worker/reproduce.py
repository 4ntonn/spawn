#!/usr/bin/env python3
"""Local reproduction of an existing public proof; no upstream writer or live lease."""
import argparse
import fcntl
import json
from pathlib import Path
import subprocess
import time

from pnp_worker.contracts import (
    PIN_FIELDS, SOURCE_PINS, COMMAND_PROFILE, canonical, digest, intent_digest,
    sha256, validate_request,
)
from pnp_worker.runner import DockerRunner
from pnp_worker.server import Engine
from pnp_worker.store import Store

ROOT = Path(__file__).resolve().parent
FILE = "lean/PEqualNP/Outside/L_gct_126.lean"
BLOB = "9bfcd84732773c3c963d8e749fdc50ce3a609621"
MODULE = "PEqualNP.Outside.L_gct_126"
STATEMENT = "∀ (R : Type) [CommRing R] (x y z : R), 24 * x * y * z = (x + y + z) ^ 3 - (x + y - z) ^ 3 - (x - y + z) ^ 3 + (x - y - z) ^ 3"
INVALID = "import Mathlib\nimport PEqualNP.Defs\n\ntheorem PEqualNP.Outside.L_gct_126 : True := by trivial\n"


def requests(checkout, profile):
    pins = json.loads((ROOT / "source-pins.json").read_text())
    head = subprocess.check_output(["git", "-C", str(checkout), "rev-parse", "HEAD"], text=True).strip()
    if head != pins["revision"]:
        raise ValueError("Wrong historical source checkout")
    good = (checkout / FILE).read_bytes()
    # Git object identity and exact bytes, including the final newline.
    import hashlib
    if hashlib.sha1(b"blob " + str(len(good)).encode() + b"\0" + good).hexdigest() != BLOB:
        raise ValueError("Known public proof bytes changed")
    expected = {SOURCE_PINS[item["path"]]: item["sha256"] for item in pins["files"] if item["path"] in SOURCE_PINS}
    expected.update(base_sha=pins["revision"], mathlib_sha=pins["mathlib_revision"], command_profile=COMMAND_PROFILE)
    if any(profile["pins"].get(k) != v for k, v in expected.items()):
        raise ValueError("Profile does not bind the pinned checker")
    result = []
    for label, source in (("known_public_proof", good.decode("utf-8")), ("wrong_statement", INVALID)):
        manifest = {**{k: profile["pins"][k] for k in PIN_FIELDS},
                    "schema": "spawn.pnp.proof-manifest.v1",
                    "scope": digest({"fixture": "local-pnp-reproduction-v1", "profile": profile["pins"]}),
                    "attempt_id": "local-reproduction-" + label, "gap_id": "L-gct-126",
                    "file": FILE, "module": MODULE, "statement": STATEMENT,
                    "statement_sha256": sha256(STATEMENT), "imports": ["Mathlib", "PEqualNP.Defs"]}
        request = {"schema": "spawn.pnp.worker-check.v1", "operation_id": "pending",
                   "manifest": manifest, "manifest_sha256": digest(manifest),
                   "candidate_source": source, "candidate_sha256": sha256(source)}
        request["operation_id"] = "pnp-check:" + intent_digest(request)
        result.append((label, validate_request(request)))
    return result


def run(args):
    state = Path(args.state_dir).resolve()
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    if state.stat().st_mode & 0o077:
        raise ValueError("Use a private dedicated state directory")
    profile = json.loads(Path(args.profile).read_text())
    cases = requests(Path(args.checkout).resolve(), profile)
    with (state / "service.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        store = Store(state / "checks.sqlite3")
        # Never reuse a serving/qualified journal or execute unrelated pending jobs.
        expected = {request["operation_id"]: canonical(request) for _, request in cases}
        with store.connection() as db:
            if db.execute("SELECT 1 FROM qualifications LIMIT 1").fetchone() is not None:
                raise ValueError("Use a separate unqualified reproduction journal")
            for row in db.execute("SELECT operation_id, request_json FROM checks"):
                if expected.get(row["operation_id"]) != row["request_json"]:
                    raise ValueError("Reproduction journal contains unrelated originals")
        runner = DockerRunner(args.profile, state)
        engine = Engine(store, runner, fixture=False)
        summaries = []
        for label, request in cases:
            # Qualification-only dispatch is permitted on a provisioned image.
            # Do not call Store.qualify or expose HTTP.
            item = engine.dispatch(request, qualification=True)
            end = time.monotonic() + runner.limits["max_wall_seconds"] + runner.limits["queue_seconds"] + 60
            while item["state"] not in ("completed", "cancelled"):
                if time.monotonic() >= end or not engine.step():
                    raise RuntimeError("Original still unresolved; preserve state and recover the same operation")
                item = engine.read(item["check_id"])
            receipt = item["receipt"]
            original = engine.read(operation_id=request["operation_id"])
            if original != item or receipt["candidate_sha256"] != request["candidate_sha256"] or receipt["manifest_sha256"] != request["manifest_sha256"]:
                raise ValueError("Original receipt binding changed")
            unsigned = {k: v for k, v in receipt.items() if k != "receipt_sha256"}
            if digest(unsigned) != receipt["receipt_sha256"]:
                raise ValueError("Receipt digest mismatch")
            if receipt["execution"] != "isolated-official" or receipt["verdict"] != ("accepted" if label == "known_public_proof" else "rejected"):
                raise RuntimeError("No expected official verdict: " + receipt["verdict"])
            for stream in ("stdout", "stderr"):
                data = (state / "jobs" / item["check_id"] / "output" / ("receipt." + stream + ".bin")).read_bytes()
                if len(data) != receipt[stream]["bytes"] or sha256(data) != receipt[stream]["sha256"] or receipt[stream]["truncated"]:
                    raise ValueError("Retained checker output changed")
            summaries.append({"fixture": label, "request": request, "receipt": receipt})
        # Dedicated local reproduction cannot qualify a production host.
        if store.qualification(runner.profile_sha256) is not None:
            raise ValueError("Use a separate unqualified reproduction journal")
        print(canonical({"schema": "spawn.pnp.local-reproduction.v1", "results": summaries, "serving_authority": False,
                         "upstream_submission": False, "production_qualification": False}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--checkout", required=True)
    parser.add_argument("--profile", required=True)
    parser.add_argument("--state-dir", required=True)
    run(parser.parse_args())
