"""Single writer for fixed-entry observations and owned recovery operations.

The shell acquires the existing watcher lock and execs this coordinator with the
same PID. This coordinator never directly changes a connector: the pre-existing,
guarded restart script is the sole worker.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import signal
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

if __package__:
    from .wrd_deadline import Deadline, run_owned_probe
    from .wrd_watch_runtime import WatchRuntime
    from .wrd_entry_health import ASSET_LAYERS, probe_layers, probe_result, _NoRedirectHandler
else:
    from wrd_deadline import Deadline, run_owned_probe
    from wrd_watch_runtime import WatchRuntime
    from wrd_entry_health import ASSET_LAYERS, probe_layers, probe_result, _NoRedirectHandler


WATCHER_SCHEMA_VERSION = 3
DEFAULT_LOG_MAX_BYTES = 10 * 1024 * 1024
DEFAULT_LOG_BACKUP_COUNT = 3


def _parse_bounded_int_env(name, default, *, minimum=0):
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    return value if value >= minimum else default


def append_bounded_log_line(
    log_path: Path,
    line: str,
    *,
    max_bytes: int = DEFAULT_LOG_MAX_BYTES,
    backup_count: int = DEFAULT_LOG_BACKUP_COUNT,
) -> None:
    """Append one JSONL record while keeping the watch log bounded."""
    log_path.parent.mkdir(parents=True, exist_ok=True)
    payload = f"{line}\n"
    payload_bytes = len(payload.encode("utf-8"))
    if max_bytes > 0:
        try:
            if log_path.exists():
                current_size = log_path.stat().st_size
                if current_size > 0 and current_size + payload_bytes > max_bytes:
                    if backup_count > 0:
                        for index in range(backup_count - 1, 0, -1):
                            src = log_path.with_name(f"{log_path.name}.{index}")
                            dst = log_path.with_name(f"{log_path.name}.{index + 1}")
                            if src.exists():
                                os.replace(src, dst)
                        os.replace(log_path, log_path.with_name(f"{log_path.name}.1"))
                    else:
                        log_path.unlink(missing_ok=True)
        except OSError:
            pass
    with log_path.open("a", encoding="utf-8") as stream:
        stream.write(payload)
_SOURCE_FILES = (
    Path(__file__),
    Path(__file__).with_name("wrd_watch_runtime.py"),
    Path(__file__).with_name("wrd_entry_health.py"),
)


def watcher_source_fingerprint():
    """Return a bounded identity for the code loaded by this watcher process.

    The watcher is long lived and is commonly upgraded without restarting the
    local Signal/Host services. Persisting a digest of the loaded source makes
    that deployment boundary explicit in state and per-tick evidence without
    invoking git or recording filesystem paths.
    """
    digest = hashlib.sha256()
    for source in _SOURCE_FILES:
        try:
            data = source.read_bytes()
        except OSError:
            data = b"<unreadable>"
        digest.update(len(data).to_bytes(8, "big"))
        digest.update(data)
    return digest.hexdigest()[:24]


WATCHER_SOURCE_FINGERPRINT = watcher_source_fingerprint()


def atomic_state(path, state):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp." + str(os.getpid()))
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w") as stream:
            json.dump(state, stream, separators=(",", ":"), allow_nan=False)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def load_state(path):
    unknown = {"version": 1, "clockEpoch": "unknown", "recoveries": [0, 0]}
    try:
        if Path(path).stat().st_size > 65536:
            raise ValueError("state too large")
        state = json.loads(Path(path).read_text())
        if not isinstance(state, dict):
            raise ValueError("invalid state")
    except (OSError, ValueError):
        # Missing history is not proof this is the first installation. Keep
        # budget uncertainty across restart for a complete observation window.
        return unknown
    if "version" not in state:
        state = {**state, "version": 1, "recoveries": state.get("restarts", []), "clockEpoch": "legacy"}
    return state


class OwnedWatchLock:
    """Adopt the shell's lock after exec, retaining the exact same owner PID."""
    def __init__(self, directory, *, pid, start_identity, metadata_paths=None):
        self.directory = Path(directory)
        self.paths = {name: Path((metadata_paths or {}).get(name, self.directory/name)) for name in ("pid", "start", "signature")}
        self.expected = self._read()
        if (not start_identity or self.expected["pid"].strip() != str(pid)
                or self.expected["start"].strip() != start_identity):
            raise ValueError("watcher lock owner identity mismatch")

    def _read(self):
        values = {}
        for name, path in self.paths.items():
            metadata = path.lstat()
            if not stat.S_ISREG(metadata.st_mode) or metadata.st_size > 8192:
                raise ValueError("invalid watcher lock metadata")
            values[name] = path.read_text()
        return values

    def release(self):
        try:
            if self._read() != self.expected:
                return False
            for path in self.paths.values():
                path.unlink()
            self.directory.rmdir()  # Never remove foreign files recursively.
            return True
        except (OSError, ValueError):
            return False


class WatchCoordinator:
    def __init__(self, *, runtime, state_path, sample, preflight, start_worker,
                 now=time.monotonic, interval_s=60):
        self.runtime, self.state_path = runtime, state_path
        self.sample, self.preflight, self.start_worker = sample, preflight, start_worker
        self.now, self.interval = now, interval_s
        self.worker = None
        self.next_tick = now()
        operation = self.runtime.state.get("operation")
        if operation and operation.get("state") != "terminal":
            # Reusing a PID is not ownership. Without an owned process handle
            # and child-group termination proof, preserve the durable fence.
            operation["state"] = "unknown"
        self.persist()

    def persist(self):
        atomic_state(self.state_path, self.runtime.snapshot())

    def step(self, *, allow_recovery=True):
        now = self.now()
        if self.worker is not None:
            completion = self.worker.completion()
            if (not completion["terminated"] and completion["outcome"] == "timeout"
                    and self.runtime.state["operation"]["state"] != "unknown"):
                self.runtime.state["operation"]["state"] = "unknown"
                self.persist()
            if completion["terminated"]:
                operation = self.runtime.state["operation"]
                self.runtime.complete_recovery(operation["id"], now, completion["outcome"], terminated=True)
                self.worker = None
                self.persist()
        if now < self.next_tick:
            return self.runtime.snapshot()
        scheduled = self.next_tick
        skipped = max(0, int((now - scheduled) // self.interval))
        self.next_tick = scheduled + (skipped + 1) * self.interval
        try:
            observation = self.sample()
        except Exception:
            observation = {"origin": None, "formal": None}
        finished = self.now()
        # Jump over missed deadlines; never run accumulated probes in parallel.
        further = max(0, int((finished - self.next_tick) // self.interval) + 1) if finished >= self.next_tick else 0
        self.next_tick += further * self.interval
        state = self.runtime.tick(finished, observation)
        self.runtime.state["lastTick"] = {"scheduledAt": scheduled, "startedAt": now,
                                         "finishedAt": finished, "skippedTicks": skipped + further}
        self.persist()
        if allow_recovery and state["action"] == "restart" and self.preflight():
            operation_id = uuid.uuid4().hex
            if self.runtime.begin_recovery(operation_id):
                # Persist intent BEFORE starting a side-effecting worker. A
                # crash in this tiny interval fails closed on the next boot.
                self.persist()
                try:
                    self.worker = self.start_worker()
                except OSError:
                    self.runtime.complete_recovery(operation_id, self.now(), "failed", terminated=True)
                else:
                    self.runtime.state["operation"].update(workerPid=self.worker.pid,
                                                         workerStart=self.worker.start_identity)
                self.persist()
        return self.runtime.snapshot()


class LayeredSampler:
    """Production sample adapter; no authentication or active Viewer probes."""
    def __init__(self, config, *, fetch=None, now=time.monotonic, manifest_loader=None,
                 passive_summary=None, proxy_mode='environment'):
        self.config, self.fetch, self.now = config, fetch, now
        self.manifest_loader, self.passive_summary = manifest_loader, passive_summary
        self.proxy_mode = proxy_mode
        self.next_assets = now()
        self.asset_offset = 0

    def __call__(self):
        started = self.now()
        deadline = Deadline(15, self.now)
        assets_due = started >= self.next_assets
        config = dict(self.config)
        offset = self.asset_offset
        if assets_due:
            # Keep both health checks first. Rotate the asset with first
            # access to the remaining budget on each scheduled sample.
            self.asset_offset = (offset + 1) % len(ASSET_LAYERS)
            # Fixed cadence: skip missed asset rounds, never enqueue catch-up work.
            self.next_assets += (int((started-self.next_assets)//300) + 1) * 300
            if self.manifest_loader:
                try:
                    config['manifest'] = self.manifest_loader()
                except Exception:
                    config['manifest'] = None
        if self.passive_summary:
            try:
                config['passive-runtime'] = self.passive_summary(deadline=deadline)
            except TypeError:
                # Keep fixture/embedding compatibility for the historical
                # zero-argument callback. Production uses the bounded callback
                # below and never falls back to an unbounded request.
                try:
                    config['passive-runtime'] = self.passive_summary()
                except Exception:
                    config['passive-runtime'] = None
            except Exception:
                config['passive-runtime'] = None
        return {'probes': probe_layers(config, deadline=deadline, fetch=self.fetch,
                                       now=self.now, include_assets=assets_due, asset_offset=offset,
                                       proxy_mode=self.proxy_mode)}


def read_local_passive_runtime(*, deadline, base_url='http://127.0.0.1:8080'):
    """Read the local Signal status as a bounded passive runtime source.

    This is a read-only loopback request. It never authenticates, opens a
    Viewer, sends input, or authorizes tunnel recovery. The response is
    reduced to fixed counters and media freshness fields before it reaches the
    durable watcher state.
    """
    target = str(base_url or '').rstrip('/') + '/api/status'
    timeout = min(1.5, max(0.05, deadline.remaining()))
    try:
        parsed = urllib.parse.urlsplit(target)
        if (parsed.scheme, parsed.hostname, parsed.port or 80) not in {
                ('http', '127.0.0.1', 8080), ('http', 'localhost', 8080)}:
            return probe_result('passive-runtime', stage='passive', reason='invalid-target',
                                proxy='direct', route='origin')
        request = urllib.request.Request(target, headers={
            'Accept': 'application/json', 'Cache-Control': 'no-store',
            'User-Agent': 'WRD-Passive-Runtime/1.0'})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirectHandler())
        with opener.open(request, timeout=timeout) as response:
            status = int(response.status if hasattr(response, 'status') else response.getcode())
            body = response.read(65537)
        if len(body) > 65536:
            return probe_result('passive-runtime', outcome='failed', stage='content',
                                reason='content-limit', status=status, timeout=timeout,
                                proxy='direct', route='origin', size=len(body))
        payload = json.loads(body)
        if status < 200 or status >= 300 or not isinstance(payload, dict):
            return probe_result('passive-runtime', outcome='failed', stage='content',
                                reason='unavailable', status=status, timeout=timeout,
                                proxy='direct', route='origin', size=len(body))
        runtime = {}
        for key in ('hostOnline', 'mediaFresh'):
            if type(payload.get(key)) is bool:
                runtime[key] = payload[key]
        for key in ('viewerCount', 'relayViewerCount'):
            value = payload.get(key)
            if type(value) is int and 0 <= value <= 999999999:
                runtime[key] = value
        media_state = payload.get('mediaState')
        if media_state in {'active', 'suspended', 'stale', 'unknown'}:
            runtime['mediaState'] = media_state
        age = payload.get('mediaStateAgeMs')
        if type(age) in (int, float) and 0 <= age <= 86400000:
            runtime['mediaStateAgeMs'] = age
        return probe_result('passive-runtime', outcome='ok', stage='passive', reason='ok',
                            status=status, timeout=timeout, proxy='direct', route='origin',
                            size=len(body), runtime=runtime)
    except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError, ValueError):
        return probe_result('passive-runtime', stage='passive', reason='unavailable',
                            timeout=timeout, proxy='direct', route='origin')


DEFAULT_ENTRY_PATHS = {'login-html': '/index.html', 'viewer-html': '/viewer.html'}


def read_manifest(path):
    # The deployed current manifest is read-only, bounded and never fetched from
    # a remote origin. Only its validated desktopJs hash path reaches a probe.
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as stream:
        metadata = os.fstat(stream.fileno())
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_size > 65536:
            raise ValueError('manifest limit')
        data = stream.read(65537)
    if len(data) > 65536:
        raise ValueError('manifest limit')
    value = json.loads(data)
    return value if isinstance(value, dict) else None


def process_start(pid):
    result = run_owned_probe(["/bin/ps", "-p", str(pid), "-o", "lstart="],
                             deadline=Deadline(1), allowed_executables={"/bin/ps"})
    if result["outcome"] != "ok":
        return None
    return result["stdout"].decode("ascii", errors="replace").strip()[:128] or None


class RecoveryWorker:
    def __init__(self, script):
        self.process = subprocess.Popen(["/bin/bash", str(script)], stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        self.pid = self.process.pid
        self.start_identity = process_start(self.pid)
        self.started_at = time.monotonic()

    def completion(self):
        code = self.process.poll()
        if code is None:
            return {"terminated": False, "outcome": "timeout" if time.monotonic() - self.started_at >= 60 else "unknown"}
        try:
            os.killpg(self.pid, 0)  # Observation only; never signal the connector.
            empty = False
        except ProcessLookupError:
            empty = True
        except PermissionError:
            empty = False
        return {"terminated": empty, "outcome": "ok" if code == 0 else "failed"}


def notify_status(status, *, popen=subprocess.Popen):
    """Existing local notification, with a finite wait and no content payload."""
    messages = {"budget-exhausted": "Recovery budget exhausted; inspect the service.",
                "recovery-in-flight": "Recovery in progress; observations continue.",
                "clock-untrusted": "Recovery history needs a full observation window.",
                "entry-degraded": "Entry assets degraded; tunnel recovery withheld.",
                "entry-unknown": "Entry asset evidence unavailable; tunnel recovery withheld.",
                "entry-slow": "Entry latency exceeded its observation budget; tunnel recovery withheld."}
    if status not in messages:
        return "ignored"
    try:
        process = popen(["/usr/bin/osascript", "-e", 'display notification "' + messages[status] + '" with title "WRD entry"'],
                        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except OSError:
        return "unavailable"
    try:
        process.wait(timeout=1)
        return "ok" if process.returncode == 0 else "failed"
    except subprocess.TimeoutExpired:
        process.kill()  # Only this owned notification helper, never a connector.
        try:
            process.wait(timeout=0.25)
        except subprocess.TimeoutExpired:
            return "unknown"
        return "timeout"


def boot_epoch():
    linux_id = Path("/proc/sys/kernel/random/boot_id")
    if linux_id.is_file():
        raw = linux_id.read_bytes()[:128]
    else:
        result = run_owned_probe(["/usr/sbin/sysctl", "-n", "kern.boottime"],
                                 deadline=Deadline(1), allowed_executables={"/usr/sbin/sysctl"})
        if result["outcome"] != "ok":
            return "unknown-" + uuid.uuid4().hex
        raw = result["stdout"]
    return hashlib.sha256(raw).hexdigest()[:24]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args(argv)
    lock_directory = Path(os.environ.get("WRD_FIXED_WATCH_LOCK", "/tmp/wrd-fixed-watch.lock"))
    owned_lock = OwnedWatchLock(lock_directory, pid=os.getpid(), start_identity=process_start(os.getpid()),
        metadata_paths={name: os.environ.get(f"WRD_FIXED_WATCH_{name.upper()}_FILE", str(lock_directory/name))
                        for name in ("pid", "start", "signature")})
    directory = Path(__file__).resolve().parent
    state_path = Path(os.environ.get("WRD_FIXED_WATCH_STATE", "/tmp/wrd-fixed-watch-state.json"))
    log_path = Path(os.environ.get("WRD_FIXED_WATCH_LOG", "/tmp/wrd-fixed-watch.log"))
    state = load_state(state_path)
    runtime = WatchRuntime(state=state, clock_epoch=boot_epoch(),
        fail_s=float(os.environ.get("WRD_FIXED_WATCH_FAIL_SEC", 180)),
        cooldown_s=float(os.environ.get("WRD_FIXED_WATCH_COOLDOWN_SEC", 300)),
        window_s=float(os.environ.get("WRD_FIXED_WATCH_WINDOW_SEC", 3600)),
        max_recoveries=int(os.environ.get("WRD_FIXED_WATCH_MAX_RESTARTS", 2)))
    # Record the exact code identity loaded by this process. This is metadata
    # only and is intentionally independent of the tunnel/service lifecycle.
    runtime.state.update({
        "watcherSchemaVersion": WATCHER_SCHEMA_VERSION,
        "watcherSourceFingerprint": WATCHER_SOURCE_FINGERPRINT,
    })
    restart = directory / "restart-fixed-domain-tunnel.sh"
    passive_url = os.environ.get('WRD_FIXED_PASSIVE_RUNTIME_URL', 'http://127.0.0.1:8080')
    sample = LayeredSampler(
        {'origin': os.environ.get('WRD_FIXED_ORIGIN_HEALTH_URL', 'http://127.0.0.1:8080/health'),
         'formal': os.environ.get('WRD_FIXED_FORMAL_HEALTH_URL', 'https://link.stockhub.wiki/health'),
         **DEFAULT_ENTRY_PATHS},
        manifest_loader=lambda: read_manifest(os.environ.get('WRD_FIXED_ASSET_MANIFEST',
            str(directory.parent / 'web-client' / 'dist' / 'asset-manifest.json'))),
        passive_summary=lambda *, deadline: read_local_passive_runtime(
            deadline=deadline, base_url=passive_url),
        # The recovery writer must not use a user's environment proxy as its
        # only formal-entry authority.  An explicit environment mode remains
        # available for diagnostics, but its formal failures are unknown in
        # WatchRuntime and cannot trigger a connector restart.
        proxy_mode=os.environ.get('WRD_FIXED_PROBE_PROXY_MODE', 'direct'))
    def preflight():
        return run_owned_probe(["/bin/bash", str(restart), "--preflight"], deadline=Deadline(5),
                               allowed_executables={"/bin/bash"})["outcome"] == "ok"
    coordinator = WatchCoordinator(runtime=runtime, state_path=state_path, sample=sample,
        preflight=preflight, start_worker=lambda: RecoveryWorker(restart),
        interval_s=max(60, float(os.environ.get("WRD_FIXED_WATCH_INTERVAL_SEC", 60))))
    stop = [False]
    def stopping(*_):
        stop[0] = True
    signal.signal(signal.SIGTERM, stopping)
    signal.signal(signal.SIGINT, stopping)
    last_notified = None
    while True:
        before_tick = runtime.state.get("lastTick")
        snapshot = coordinator.step(allow_recovery=not stop[0])
        if snapshot.get("lastTick") != before_tick:
            # Fixed fields only; never argv, credentials, request content or URL.
            record = {"at": time.time(), "status": snapshot.get("status"), "action": snapshot.get("action"),
                      "watcherSchemaVersion": snapshot.get("watcherSchemaVersion", WATCHER_SCHEMA_VERSION),
                      "watcherSourceFingerprint": snapshot.get("watcherSourceFingerprint", WATCHER_SOURCE_FINGERPRINT),
                      "tick": snapshot.get("lastTick"), "observations": snapshot.get("observations"),
                      "latency": snapshot.get("latency", {}), "slowLayers": snapshot.get("slowLayers", []),
                      "inFlight": bool(coordinator.worker), "probes": snapshot.get("probeLayers", []),
                      "restartActor": "watch-coordinator" if snapshot.get("operation") else None,
                      "decisionId": (snapshot.get("operation") or {}).get("id"),
                      "operationState": (snapshot.get("operation") or {}).get("state")}
            log_max_bytes = _parse_bounded_int_env(
                "WRD_FIXED_WATCH_LOG_MAX_BYTES", DEFAULT_LOG_MAX_BYTES, minimum=1,
            )
            log_backup_count = _parse_bounded_int_env(
                "WRD_FIXED_WATCH_LOG_BACKUP_COUNT", DEFAULT_LOG_BACKUP_COUNT, minimum=0,
            )
            append_bounded_log_line(
                log_path,
                json.dumps(record, separators=(",", ":")),
                max_bytes=log_max_bytes,
                backup_count=log_backup_count,
            )
            if snapshot.get("status") != last_notified:
                notify_status(snapshot.get("status"))
                last_notified = snapshot.get("status")
        # Keep the shell's lock until all owned worker-side mutations are done.
        if (stop[0] or args.once) and coordinator.worker is None:
            break
        if stop[0]:
            coordinator.next_tick = float("inf")
        time.sleep(min(0.25, max(0.01, coordinator.next_tick - time.monotonic())))
    owned_lock.release()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
