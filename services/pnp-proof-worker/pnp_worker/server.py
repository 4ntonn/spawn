import argparse
import fcntl
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import signal
import threading
import time
from urllib.parse import unquote, urlsplit

from .contracts import MAX_REQUEST_BYTES, WorkerError, canonical, empty_result, make_receipt, utc_now, validate_request
from .runner import DockerRunner, FixtureRunner, bounded_file
from .store import Store, snapshot


def json_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise WorkerError("duplicate_key", "Duplicate JSON fields are not accepted.")
        result[key] = value
    return result


def decode_json(data):
    try:
        return json.loads(data.decode("utf-8", errors="strict"), object_pairs_hook=json_object, parse_constant=lambda value: (_ for _ in ()).throw(ValueError(value)))
    except (ValueError, UnicodeError) as error:
        raise WorkerError("invalid_json", "A valid UTF-8 JSON request is required.") from error


class Engine:
    def __init__(self, store, runner, fixture=False):
        self.store = store
        self.runner = runner
        self.fixture = fixture
        self.wake = threading.Event()
        self.stopping = threading.Event()
        self.thread = None
        self.recovery_ids = {job["check_id"] for job in store.pending() if job["started_at"]}
        self.runner.verify()

    def capabilities(self):
        qualification = self.store.qualification(self.runner.profile_sha256)
        qualified = qualification is not None and self.runner.execution == "isolated-official"
        return {
            "schema": "spawn.pnp.worker-capabilities.v1",
            "ready": self.runner.provisioned and qualified,
            "provisioned": self.runner.provisioned, "qualified": qualified,
            "execution": self.runner.execution,
            "reason": self.runner.reason if qualified or not self.runner.provisioned else "Image and source pins verified; a real isolated official acceptance must qualify this profile before dispatch.",
            "checked_at": self.runner.checked_at, "pins": self.runner.pins,
            "source_verification": self.runner.source_verification,
            "image_verification": self.runner.image_verification,
            "qualification": qualification, "limits": self.runner.limits,
        }

    def dispatch(self, request, qualification=False):
        validate_request(request)
        previous = self.store.get(operation_id=request["operation_id"])
        if previous:
            return snapshot(self.store.create(request, self.runner.limits["queue_seconds"]))
        self.runner.validate_manifest(request["manifest"])
        if not self.fixture and not (self.capabilities()["ready"] or qualification and self.runner.provisioned):
            raise WorkerError("worker_not_ready", self.capabilities()["reason"], 503)
        job = self.store.create(request, self.runner.limits["queue_seconds"])
        self.wake.set()
        return snapshot(job)

    def read(self, check_id=None, operation_id=None):
        job = self.store.get(check_id, operation_id)
        if not job:
            raise WorkerError("not_found", "No original check is recorded for that identifier.", 404)
        return snapshot(job)

    def cancel(self, check_id, original=None):
        if original is None:
            self.read(check_id)
            self.store.request_cancel(check_id)
        else:
            validate_request(original)
            job = self.store.cancel_original(check_id, original)
            if job["state"] == "cancel_requested" and job["started_at"] is None:
                self.finish(job, empty_result("The original operation was cancelled before execution admission.", "cancelled", self.runner.execution))
        self.wake.set()
        return self.read(check_id)

    def finish(self, job, result):
        current = self.store.get(job["check_id"])
        receipt = make_receipt(current, result, self.runner.limits)
        self.store.prepare(job["check_id"], receipt)
        self.finalize(job["check_id"])

    def finalize(self, check_id):
        current = self.store.get(check_id)
        cleanup = getattr(self.runner, "cleanup", None)
        if cleanup and current["started_at"]:
            cleanup(check_id)
        self.store.finish(check_id, json.loads(current["prepared_json"]))

    def step(self):
        pending = self.store.pending()
        if not pending:
            return False
        job = pending[0]
        if job["prepared_json"]:
            try:
                self.finalize(job["check_id"])
                return True
            except Exception:
                self.runner.reason = "The original result is durable, but container removal is not confirmed. Further execution remains blocked."
                self.runner.provisioned = False
                return False
        if not job["started_at"]:
            if job["state"] == "cancel_requested":
                self.finish(job, empty_result("The original operation was cancelled while queued.", "cancelled", self.runner.execution))
                return True
            if job["deadline_at"] < utc_now():
                result = empty_result("The original operation expired in the bounded queue before execution.", execution=self.runner.execution)
                result["timed_out"] = True
                self.finish(job, result)
                return True
            if not self.fixture and not self.runner.provisioned:
                return False
            job = self.store.start(job["check_id"], self.runner.limits["max_wall_seconds"])
            if job["state"] != "running":
                return True
        try:
            result = self.runner.run(job, lambda: self.store.get(job["check_id"])["state"] == "cancel_requested", recover=job["check_id"] in self.recovery_ids)
            self.finish(job, result)
            self.recovery_ids.discard(job["check_id"])
        except Exception:
            self.recovery_ids.add(job["check_id"])
            self.runner.reason = "Original execution is awaiting container recovery and confirmed termination. No replacement will be launched."
            self.runner.provisioned = False
            return False
        return True

    def start(self):
        def loop():
            while not self.stopping.is_set():
                if not self.step():
                    self.wake.wait(1)
                    self.wake.clear()
        self.thread = threading.Thread(target=loop, name="pnp-proof-queue", daemon=True)
        self.thread.start()

    def close(self):
        self.stopping.set()
        self.wake.set()


class ProofHttpServer(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 32

    def __init__(self, address, engine, token):
        self.engine = engine
        self.token = token
        self.slots = threading.BoundedSemaphore(32)
        super().__init__(address, ProofHandler)

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        super().process_request(request, client_address)

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()


class ProofHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def setup(self):
        self.request.settimeout(10)
        super().setup()

    def log_message(self, format_string, *args):
        return

    def reply(self, status, value):
        body = canonical(value).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)
        self.close_connection = True

    def handle_api(self, method):
        try:
            expected = "Bearer " + self.server.token
            actual = self.headers.get("Authorization", "")
            if len(actual) > 1024 or not hmac.compare_digest(actual.encode(), expected.encode()):
                raise WorkerError("unauthorized", "Valid worker service authentication is required.", 401)
            path = urlsplit(self.path)
            if path.query or path.fragment:
                raise WorkerError("invalid_path", "Worker endpoints do not accept query strings.")
            body = None
            if method == "POST":
                if self.headers.get("Transfer-Encoding") or len(self.headers.get_all("Content-Length", [])) != 1:
                    raise WorkerError("invalid_length", "Provide one bounded Content-Length header.")
                length = int(self.headers["Content-Length"])
                maximum = MAX_REQUEST_BYTES + len(b'{"original":}') if re.fullmatch(r"/v1/checks/[0-9a-f]{64}/cancel", path.path) else MAX_REQUEST_BYTES
                if length < 0 or length > maximum:
                    raise WorkerError("request_too_large", "The worker request exceeds its byte bound.", 413)
                if self.headers.get("Content-Type", "").split(";", 1)[0].strip().lower() != "application/json":
                    raise WorkerError("invalid_media_type", "Worker requests must use application/json.", 415)
                data = self.rfile.read(length)
                if len(data) != length:
                    raise WorkerError("incomplete_request", "The request body was incomplete.")
                body = decode_json(data)
            if method == "GET" and path.path == "/v1/capabilities":
                return self.reply(200, self.server.engine.capabilities())
            if method == "POST" and path.path == "/v1/checks":
                return self.reply(202, self.server.engine.dispatch(body))
            match = re.fullmatch(r"/v1/checks/([0-9a-f]{64})(/cancel)?", path.path)
            if match and method == "GET" and match[2] is None:
                return self.reply(200, self.server.engine.read(check_id=match[1]))
            if match and method == "POST" and match[2] == "/cancel":
                if body == {}:
                    return self.reply(200, self.server.engine.cancel(match[1]))
                if type(body) is not dict or set(body) != {"original"} or type(body["original"]) is not dict:
                    raise WorkerError("invalid_schema", "Cancellation takes an empty object or the exact original dispatch request.")
                return self.reply(200, self.server.engine.cancel(match[1], body["original"]))
            match = re.fullmatch(r"/v1/operations/([^/]+)", path.path)
            if match and method == "GET":
                operation = unquote(match[1], errors="strict")
                if len(operation) > 256:
                    raise WorkerError("invalid_operation", "Operation identifiers are bounded to 256 characters.")
                return self.reply(200, self.server.engine.read(operation_id=operation))
            raise WorkerError("not_found", "Unknown worker endpoint.", 404)
        except WorkerError as error:
            self.reply(error.status, {"error": {"code": error.code, "message": error.message}})
        except (ValueError, UnicodeError):
            self.reply(400, {"error": {"code": "invalid_request", "message": "The worker request contains an invalid value."}})
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            self.close_connection = True
        except Exception:
            self.reply(503, {"error": {"code": "worker_fault", "message": "The request outcome may be unknown; recover the original operation id."}})

    def do_GET(self):
        self.handle_api("GET")

    def do_POST(self):
        self.handle_api("POST")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("serve", "qualify"))
    parser.add_argument("--state-dir", required=True)
    parser.add_argument("--profile")
    parser.add_argument("--token-file")
    parser.add_argument("--request")
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8791)
    parser.add_argument("--fixture", action="store_true")
    args = parser.parse_args()
    state = Path(args.state_dir).resolve()
    state.mkdir(parents=True, mode=0o700, exist_ok=True)
    if state.stat().st_mode & 0o077:
        parser.error("state-dir must be private (mode 0700)")
    lock = open(state / "service.lock", "a")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        parser.error("another worker or qualifier owns this journal")
    if not args.fixture and not args.profile:
        parser.error("production requires --profile")
    if args.fixture and args.command == "qualify":
        parser.error("fixture execution cannot qualify a worker")
    runner = FixtureRunner() if args.fixture else DockerRunner(args.profile, state)
    store = Store(state / "checks.sqlite3")
    engine = Engine(store, runner, fixture=args.fixture)
    if args.command == "qualify":
        if not args.request:
            parser.error("qualify requires an exact --request file")
        request = decode_json(bounded_file(args.request, MAX_REQUEST_BYTES))
        item = engine.dispatch(request, qualification=True)
        while item["state"] not in ("completed", "cancelled"):
            engine.step()
            item = engine.read(item["check_id"])
            time.sleep(0.1)
        store.qualify(runner.profile_sha256, item["receipt"])
        print(canonical(engine.capabilities()))
        return
    if not args.token_file:
        parser.error("serve requires a private --token-file")
    token_path = Path(args.token_file)
    if token_path.stat().st_mode & 0o077:
        parser.error("token-file must be private (mode 0600)")
    token = bounded_file(token_path, 512).decode().strip()
    if len(token) < 32 or any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in token):
        parser.error("service token must contain at least 32 non-whitespace characters")
    server = ProofHttpServer((args.bind, args.port), engine, token)
    engine.start()
    def shutdown(signum, frame):
        engine.close()
        threading.Thread(target=server.shutdown, daemon=True).start()
    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    try:
        server.serve_forever()
    finally:
        engine.close()
        server.server_close()


if __name__ == "__main__":
    main()
