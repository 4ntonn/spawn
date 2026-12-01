import json
import os
from pathlib import Path
import re
import stat
import subprocess
import time
from datetime import datetime

from .contracts import DEFAULT_LIMITS, PIN_FIELDS, WorkerError, canonical, digest, empty_result, sha256, utc_now, validate_pins, validate_source_files, verify_source_files


def bounded_file(path, limit):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    descriptor = os.open(path, flags)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise WorkerError("invalid_artifact", "The worker artifact is not a bounded plain file.")
        with os.fdopen(descriptor, "rb", closefd=False) as handle:
            value = handle.read(limit + 1)
        if len(value) > limit:
            raise WorkerError("invalid_artifact", "The worker artifact exceeded its byte bound.")
        return value
    finally:
        os.close(descriptor)


def run_command(argv, timeout=30):
    result = subprocess.run(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout, env={"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": str(Path.home()), **{key: os.environ[key] for key in ("DOCKER_HOST", "XDG_RUNTIME_DIR") if key in os.environ}}, check=False)
    if len(result.stdout) + len(result.stderr) > 4 * 1024 * 1024:
        raise WorkerError("runtime_output_limit", "Container runtime response exceeded its bound.", 503)
    return result


class DockerRunner:
    execution = "isolated-official"

    def __init__(self, profile_path, state_dir):
        self.profile = json.loads(bounded_file(profile_path, 262144))
        self.profile_sha256 = digest(self.profile)
        if self.profile.get("schema") != "spawn.pnp.worker-profile.v1":
            raise WorkerError("invalid_configuration", "A pinned worker profile is required.")
        self.pins = self.profile["pins"]
        validate_pins(self.pins)
        if set(self.pins) != set(PIN_FIELDS):
            raise WorkerError("invalid_configuration", "Worker profile pins have unknown fields.")
        self.source_files = validate_source_files(self.profile.get("source_files"))
        self.image = "sha256:" + self.pins["image_sha256"]
        self.limits = {**DEFAULT_LIMITS, **self.profile.get("limits", {})}
        if (set(self.limits) != set(DEFAULT_LIMITS) or any(type(value) is not int or value <= 0 for value in self.limits.values())
                or self.limits["cpu_count"] != 2 or not 1073741824 <= self.limits["memory_bytes"] <= DEFAULT_LIMITS["memory_bytes"]
                or not self.limits["memory_bytes"] < self.limits["memory_swap_bytes"] <= self.limits["memory_bytes"] + 12884901888
                or not 64 <= self.limits["pids"] <= 512 or self.limits["max_wall_seconds"] != 2700
                or not 1 <= self.limits["queue_seconds"] <= 2700 or not 65536 <= self.limits["output_bytes"] <= 33554432
                or self.limits["candidate_bytes"] != 524288):
            raise WorkerError("invalid_configuration", "Worker limits do not fit the fixed official execution profile.")
        self.state_dir = Path(state_dir).resolve()
        self.image_verification = None
        self.source_verification = []
        self.provisioned = False
        self.reason = "Container image has not been verified."
        self.checked_at = utc_now()

    def verify(self):
        self.provisioned = False
        self.checked_at = utc_now()
        self.image_verification = None
        self.source_verification = []
        try:
            info = run_command(["docker", "info", "--format", "{{json .}}"])
            if info.returncode:
                raise WorkerError("runtime_unavailable", "Rootless Docker is unavailable.")
            info = json.loads(info.stdout)
            if not any("rootless" in option for option in info.get("SecurityOptions", [])) or info.get("OSType") != "linux" or info.get("CgroupVersion") != "2" or info.get("CgroupDriver") != "systemd":
                raise WorkerError("sandbox_unavailable", "Linux rootless Docker with delegated systemd cgroup v2 limits is required.")
            if not all(info.get(key) is True for key in ("MemoryLimit", "SwapLimit", "PidsLimit", "CpuCfsQuota", "CPUSet")) or not any("seccomp" in option for option in info.get("SecurityOptions", [])):
                raise WorkerError("sandbox_limits_unavailable", "The rootless runtime must enforce memory, swap, PID, CPU quota, affinity and seccomp restrictions.")
            if int(info.get("MemTotal", 0)) < self.limits["memory_bytes"] + 1610612736:
                raise WorkerError("memory_unavailable", "The checker memory limit must leave 1.5 GiB for its host.")
            meminfo = dict(re.findall(r"^(\w+):\s+(\d+) kB$", Path("/proc/meminfo").read_text(), re.MULTILINE))
            if int(meminfo.get("SwapTotal", 0)) * 1024 < self.limits["memory_swap_bytes"] - self.limits["memory_bytes"]:
                raise WorkerError("swap_unavailable", "The configured checker swap budget is not provisioned on this host.")
            if len(os.sched_getaffinity(0)) < 2:
                raise WorkerError("cpu_unavailable", "Two allowed CPUs are required.")
            inspected = run_command(["docker", "image", "inspect", self.image])
            if inspected.returncode:
                raise WorkerError("image_unavailable", "The exact pinned image is not installed; runtime pulls are disabled.")
            image = json.loads(inspected.stdout)[0]
            if image["Id"] != self.image or image["Os"] != "linux":
                raise WorkerError("image_mismatch", "The installed image does not match the pinned Linux image.")
            probe = run_command([
                "docker", "run", "--rm", "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL",
                "--security-opt=no-new-privileges", "--user=65532:65532", "--memory=512m", "--memory-swap=512m", "--pids-limit=64", "--cpus=1",
                "--entrypoint=/usr/bin/python3", self.image, "/opt/pnp/runtime.py", "probe",
            ], timeout=60)
            if probe.returncode:
                raise WorkerError("image_probe_failed", "The installed image failed its source and toolchain probe.")
            measured = json.loads(probe.stdout)
            measured_pins = {**measured["pins"], "image_sha256": self.pins["image_sha256"]}
            if measured_pins != self.pins or measured.get("prewarmed") is not True:
                raise WorkerError("source_mismatch", "The image source, verifier, dependencies or prewarmed cache do not match the configured profile.")
            if measured.get("runtime_sha256") != self.profile.get("runtime_sha256") or measured.get("launcher_sha256") != self.profile.get("launcher_sha256") or measured.get("contracts_sha256") != self.profile.get("contracts_sha256"):
                raise WorkerError("runtime_mismatch", "The image isolation scaffold does not match its provisioned hashes.")
            verify_source_files(measured.get("source_verification"), self.source_files)
            self.source_verification = measured["source_verification"]
            self.image_verification = {"id": self.image, "rootless": True, "profile_sha256": self.profile_sha256}
            self.provisioned = True
            self.reason = "Installed rootless image and pinned sources verified."
        except (WorkerError, OSError, ValueError, KeyError, subprocess.TimeoutExpired) as error:
            self.reason = str(error)[:4096]
        return self.provisioned

    def validate_manifest(self, manifest):
        if any(manifest[field] != self.pins[field] for field in PIN_FIELDS):
            raise WorkerError("pins_unavailable", "The request pins differ from the provisioned worker profile.", 409)

    def name(self, check_id):
        return f"spawn-pnp-{check_id}"

    def inspect(self, check_id):
        result = run_command(["docker", "container", "inspect", self.name(check_id)], timeout=15)
        if result.returncode:
            if b"No such" in result.stderr:
                return None
            raise WorkerError("runtime_unknown", "The container runtime could not recover the original check.", 503)
        item = json.loads(result.stdout)[0]
        if item.get("Image") != self.image or item.get("Config", {}).get("Labels", {}).get("spawn.pnp.check_id") != check_id:
            raise WorkerError("container_conflict", "The original check container has a different identity.", 503)
        host = item.get("HostConfig", {})
        if (host.get("NetworkMode") != "none" or host.get("ReadonlyRootfs") is not True or host.get("Privileged") is not False
                or host.get("Memory") != self.limits["memory_bytes"] or host.get("MemorySwap") != self.limits["memory_swap_bytes"]
                or host.get("PidsLimit") != self.limits["pids"] or host.get("NanoCpus") != 2000000000
                or "ALL" not in host.get("CapDrop", []) or not any("no-new-privileges" in value for value in host.get("SecurityOpt", []))):
            raise WorkerError("container_conflict", "The original check container does not have the fixed isolation profile.", 503)
        return item

    def stop(self, check_id):
        result = run_command(["docker", "kill", "--signal=KILL", self.name(check_id)], timeout=15)
        if result.returncode and b"not running" not in result.stderr and b"No such" not in result.stderr:
            raise WorkerError("cancel_unknown", "The runtime has not confirmed cancellation of the original check.", 503)

    def paths(self, check_id):
        root = self.state_dir / "jobs" / check_id
        return root, root / "input", root / "output"

    def launch(self, job):
        root, inputs, outputs = self.paths(job["check_id"])
        inputs.mkdir(parents=True, mode=0o700, exist_ok=True)
        outputs.mkdir(mode=0o700, exist_ok=True)
        request = json.loads(job["request_json"])
        payload = {"request": request, "limits": self.limits, "deadline_at": job["deadline_at"]}
        input_file = inputs / "job.json"
        if input_file.exists():
            if bounded_file(input_file, 4 * 1024 * 1024) != canonical(payload).encode():
                raise WorkerError("staging_conflict", "The durable check input differs from its original staging file.", 409)
        else:
            with open(input_file, "x", encoding="utf-8") as handle:
                handle.write(canonical(payload))
                handle.flush()
                os.fsync(handle.fileno())
            input_file.chmod(0o400)
        cpus = ",".join(str(cpu) for cpu in sorted(os.sched_getaffinity(0))[:2])
        command = [
            "docker", "create", "--pull=never", "--name", self.name(job["check_id"]), "--label", f"spawn.pnp.check_id={job['check_id']}",
            "--restart=no", "--network=none", "--read-only", "--cap-drop=ALL",
            "--cap-add=SETUID", "--cap-add=SETGID", "--cap-add=SETPCAP", "--cap-add=KILL", "--cap-add=CHOWN", "--cap-add=FOWNER", "--cap-add=DAC_OVERRIDE",
            "--security-opt=no-new-privileges", "--user=0:0", "--cpus=2", f"--cpuset-cpus={cpus}",
            f"--memory={self.limits['memory_bytes']}", f"--memory-swap={self.limits['memory_swap_bytes']}", f"--pids-limit={self.limits['pids']}",
            "--ulimit=nofile=1024:1024", "--ulimit=core=0:0", "--ipc=private", "--shm-size=67108864", "--log-driver=none",
            "--tmpfs=/work:rw,exec,nosuid,nodev,size=4294967296,nr_inodes=131072,mode=0755",
            "--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=536870912,nr_inodes=32768,mode=1777",
            "--mount", f"type=bind,src={inputs},dst=/input,readonly",
            "--mount", f"type=bind,src={outputs},dst=/output",
            "--entrypoint=/usr/bin/python3", self.image, "/opt/pnp/runtime.py", "check",
        ]
        created = run_command(command, timeout=60)
        if created.returncode:
            raise WorkerError("create_unknown", "Container creation did not acknowledge success; recover this original job.", 503)
        started = run_command(["docker", "start", self.name(job["check_id"])], timeout=30)
        if started.returncode:
            raise WorkerError("start_unknown", "Container start did not acknowledge success; recover this original job.", 503)

    def collect(self, job, container, cancelled=False, timed_out=False):
        _, _, outputs = self.paths(job["check_id"])
        result = empty_result("The isolated checker ended without a trusted result record.")
        try:
            record = json.loads(bounded_file(outputs / "result.json", 2 * 1024 * 1024))
            if record.get("schema") != "spawn.pnp.isolated-result.v1" or record.get("intent_sha256") != job["intent_sha256"]:
                raise WorkerError("invalid_result", "The isolated result belongs to another immutable intent.")
            for field in ("verdict", "reason", "exit_code", "signal", "timed_out", "output_limit_exceeded", "inputs_unchanged", "official_manifest", "command", "wall_seconds"):
                result[field] = record[field]
            for stream in ("stdout", "stderr"):
                data = bounded_file(outputs / f"{stream}.bin", self.limits["output_bytes"])
                if sha256(data) != record[f"{stream}_sha256"]:
                    raise WorkerError("log_hash_mismatch", "The retained checker output differs from the trusted result record.")
                result[f"{stream}_bytes"] = data
        except (OSError, ValueError, KeyError, WorkerError) as error:
            result = empty_result(str(error)[:4096])
            for stream in ("stdout", "stderr"):
                path = outputs / f"{stream}.bin"
                if stream == "stderr" and not path.exists():
                    path = outputs / "official-stderr.bin"
                try:
                    result[f"{stream}_bytes"] = bounded_file(path, self.limits["output_bytes"])
                except (OSError, WorkerError):
                    pass
        code = container.get("State", {}).get("ExitCode")
        if code not in (0, 1, 3):
            result.update(verdict="fault", reason=f"The isolated container exited without a usable official verdict (exit {code}).", exit_code=code, signal=code - 128 if isinstance(code, int) and 128 < code < 192 else None)
        elif result["verdict"] == "accepted" and code != 0:
            result.update(verdict="fault", reason="The accepted result was not accompanied by a successful isolated runtime exit.", exit_code=code)
        elif result["verdict"] == "rejected" and code != 1:
            result.update(verdict="fault", reason="The rejected result was not accompanied by a rejection exit from the isolated runtime.", exit_code=code)
        if cancelled:
            result.update(verdict="cancelled", reason="Cancellation of the original check was confirmed by the container runtime.")
        elif timed_out:
            result.update(verdict="fault", timed_out=True, reason="The original check exceeded its persisted execution deadline.")
        if result["verdict"] not in ("accepted", "rejected", "refused", "fault", "cancelled"):
            return empty_result("The isolated result used an unsupported verdict.")
        for stream in ("stdout", "stderr"):
            with open(outputs / f"receipt.{stream}.bin", "wb") as handle:
                handle.write(result[f"{stream}_bytes"])
                handle.flush()
                os.fsync(handle.fileno())
        directory = os.open(outputs, os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
        return result

    def run(self, job, is_cancelled, recover=False):
        container = self.inspect(job["check_id"])
        if container is None:
            if recover:
                return empty_result("The original job was marked started but its container is missing. It was not restarted.")
            if is_cancelled():
                return empty_result("The original job was cancelled before container creation.", "cancelled")
            try:
                self.launch(job)
            except (OSError, WorkerError, subprocess.TimeoutExpired):
                container = self.inspect(job["check_id"])
                if container is None:
                    return empty_result("Container creation or start had an unknown outcome; the original container is absent. No retry was launched.")
            container = self.inspect(job["check_id"])
        deadline = datetime.fromisoformat(job["deadline_at"].replace("Z", "+00:00")).timestamp()
        cancelled = False
        timed_out = False
        while container and container["State"].get("Status") == "running":
            cancelled = is_cancelled()
            timed_out = time.time() >= deadline
            if cancelled or timed_out:
                self.stop(job["check_id"])
            else:
                time.sleep(1)
            container = self.inspect(job["check_id"])
        if container is None:
            return empty_result("The original container disappeared during recovery. No replacement was launched.")
        if container["State"].get("Status") not in ("exited", "dead"):
            return empty_result("Container startup or transition was not confirmed. The original container must be removed before this operation can finish.")
        return self.collect(job, container, cancelled or is_cancelled(), timed_out)

    def cleanup(self, check_id):
        if self.inspect(check_id) is None:
            return
        failure = None
        try:
            result = run_command(["docker", "rm", "--force", self.name(check_id)], timeout=30)
            if result.returncode:
                failure = "The runtime did not acknowledge removal of the original container."
        except (OSError, subprocess.TimeoutExpired):
            failure = "Removal of the original container had an unknown outcome."
        if self.inspect(check_id) is not None:
            raise WorkerError("cleanup_unknown", failure or "The original container still exists after removal.", 503)


class FixtureRunner:
    execution = "fixture"
    provisioned = False
    profile_sha256 = "0" * 64
    pins = None
    image_verification = None
    source_verification = []
    limits = DEFAULT_LIMITS
    reason = "Explicit fixture transport; no official proof execution or qualification."

    def __init__(self, delay=0):
        self.checked_at = utc_now()
        self.delay = delay
        self.calls = 0

    def verify(self):
        return False

    def validate_manifest(self, manifest):
        return None

    def run(self, job, is_cancelled, recover=False):
        if recover:
            return empty_result("Interrupted fixture was not restarted.", execution="fixture")
        self.calls += 1
        until = time.monotonic() + self.delay
        while time.monotonic() < until:
            if is_cancelled():
                return empty_result("Fixture cancellation observed.", "cancelled", "fixture")
            time.sleep(0.01)
        return empty_result("Explicit fixture completed without running the official checker.", execution="fixture")
