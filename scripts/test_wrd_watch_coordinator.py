import tempfile
import subprocess
import unittest
import json
from unittest.mock import patch
from pathlib import Path

from scripts.wrd_watch_coordinator import (
    WATCHER_SCHEMA_VERSION,
    WATCHER_SOURCE_FINGERPRINT,
    WatchCoordinator,
    RecoveryWorker,
    notify_status,
    load_state,
    OwnedWatchLock,
    append_bounded_log_line,
    watcher_source_fingerprint,
)
from scripts.wrd_watch_runtime import WatchRuntime


class FakeWorker:
    pid = 123
    start_identity = "fixture-start"
    def __init__(self):
        self.finished, self.group_empty = False, False
    def completion(self):
        return {"terminated": self.finished and self.group_empty, "outcome": "failed"}


class CoordinatorTest(unittest.TestCase):
    def test_loaded_source_identity_is_bounded_and_stable(self):
        fingerprint = watcher_source_fingerprint()
        self.assertEqual(fingerprint, WATCHER_SOURCE_FINGERPRINT)
        self.assertRegex(fingerprint, r"^[0-9a-f]{24}$")
        self.assertEqual(WATCHER_SCHEMA_VERSION, 3)

    def test_coordinator_persists_loaded_source_identity(self):
        with tempfile.TemporaryDirectory() as d:
            runtime = WatchRuntime(clock_epoch="a")
            runtime.state.update({
                "watcherSchemaVersion": WATCHER_SCHEMA_VERSION,
                "watcherSourceFingerprint": WATCHER_SOURCE_FINGERPRINT,
            })
            coordinator = WatchCoordinator(
                runtime=runtime,
                state_path=Path(d) / "state",
                sample=lambda: {"origin": True, "formal": True},
                preflight=lambda: False,
                start_worker=lambda: self.fail("must not launch"),
                now=lambda: 0,
            )
            state = json.loads((Path(d) / "state").read_text())
            self.assertEqual(state["watcherSchemaVersion"], WATCHER_SCHEMA_VERSION)
            self.assertEqual(state["watcherSourceFingerprint"], WATCHER_SOURCE_FINGERPRINT)

    def test_missing_and_corrupt_history_keep_full_conservative_window(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d)/"s"
            for contents in (None, 'malformed'):
                if contents is not None:
                    path.write_text(contents)
                r = WatchRuntime(state=load_state(path), clock_epoch="boot-a")
                r.tick(0, {"origin": True, "formal": False})
                self.assertEqual(r.snapshot()["quarantinedCount"], 2)
                self.assertEqual(r.tick(180, {"origin": True, "formal": False})["action"], "none")
                r = WatchRuntime(state=r.snapshot(), clock_epoch="boot-a")
                self.assertEqual(r.tick(3599, {"origin": True, "formal": False})["action"], "none")
                self.assertEqual(r.tick(3600, {"origin": True, "formal": False})["action"], "restart")

    def test_inherited_lock_requires_exact_pid_and_start_and_preserves_changed_owner(self):
        with tempfile.TemporaryDirectory() as d:
            directory = Path(d)/"watch.lock"
            directory.mkdir()
            for name, value in {"pid": "123", "start": "start-a", "signature": "bash fixture"}.items():
                (directory/name).write_text(value)
            with self.assertRaises(ValueError):
                OwnedWatchLock(directory, pid=456, start_identity="start-a")
            lock = OwnedWatchLock(directory, pid=123, start_identity="start-a")
            (directory/"signature").write_text("foreign")
            self.assertFalse(lock.release())
            self.assertTrue(directory.exists())
            (directory/"signature").write_text("bash fixture")
            self.assertTrue(lock.release())
            self.assertFalse(directory.exists())

    def test_worker_parent_exit_does_not_prove_children_finished(self):
        class Process:
            def poll(self):
                return 0
        worker = RecoveryWorker.__new__(RecoveryWorker)
        worker.process, worker.pid = Process(), 123
        with patch('scripts.wrd_watch_coordinator.os.killpg', return_value=None):
            self.assertFalse(worker.completion()["terminated"])
        with patch('scripts.wrd_watch_coordinator.os.killpg', side_effect=PermissionError):
            self.assertFalse(worker.completion()["terminated"])
        with patch('scripts.wrd_watch_coordinator.os.killpg', side_effect=ProcessLookupError):
            self.assertTrue(worker.completion()["terminated"])

    def test_samples_continue_while_worker_or_children_remain_and_skip_missed_ticks(self):
        with tempfile.TemporaryDirectory() as d:
            clock, samples, workers = [0.0], [], []
            def sample():
                samples.append(clock[0])
                return {"origin": True, "formal": False}
            def start():
                worker = FakeWorker()
                workers.append(worker)
                return worker
            c = WatchCoordinator(runtime=WatchRuntime(clock_epoch="a"), state_path=Path(d)/"state.json",
                sample=sample, preflight=lambda: True, start_worker=start, now=lambda: clock[0], interval_s=60)
            c.step()
            clock[0] = 180
            c.step()
            self.assertEqual(len(workers), 1)
            self.assertEqual(c.runtime.snapshot()["lastTick"]["skippedTicks"], 2)
            clock[0] = 240
            c.step()
            workers[0].finished = True  # Parent exited but mutating child still exists.
            clock[0] = 500
            c.step()
            self.assertEqual(len(workers), 1)
            self.assertEqual(len(samples), 4)
            workers[0].group_empty = True
            c.step()
            self.assertEqual(c.runtime.snapshot()["cooldownUntil"], 800)
            self.assertEqual(c.runtime.snapshot()["operation"]["state"], "terminal")
            self.assertTrue((Path(d)/"state.json").is_file())

    def test_missing_worker_handle_after_restart_stays_unknown(self):
        with tempfile.TemporaryDirectory() as d:
            r = WatchRuntime(clock_epoch="a")
            r.tick(0, {"origin": True, "formal": False})
            r.tick(180, {"origin": True, "formal": False})
            r.begin_recovery("orphan", worker_pid=123, worker_start="old")
            c = WatchCoordinator(runtime=WatchRuntime(state=r.snapshot(), clock_epoch="a"), state_path=Path(d)/"s",
                sample=lambda: {"origin": True, "formal": False}, preflight=lambda: True,
                start_worker=lambda: self.fail("must not start second worker"), now=lambda: 5000)
            c.step()
            self.assertEqual(c.runtime.snapshot()["operation"]["state"], "unknown")

    def test_failed_preflight_consumes_no_recovery_budget(self):
        with tempfile.TemporaryDirectory() as d:
            r = WatchRuntime(clock_epoch="a")
            r.tick(0, {"origin": True, "formal": False})
            c = WatchCoordinator(runtime=r, state_path=Path(d)/"s", sample=lambda: {"origin": True, "formal": False},
                preflight=lambda: False, start_worker=lambda: self.fail("unsafe launch"), now=lambda: 180)
            c.step()
            self.assertEqual(c.runtime.snapshot()["recoveries"], [])

    def test_shutdown_cannot_launch_a_new_worker(self):
        with tempfile.TemporaryDirectory() as d:
            r = WatchRuntime(clock_epoch="a")
            r.tick(0, {"origin": True, "formal": False})
            c = WatchCoordinator(runtime=r, state_path=Path(d)/"s", sample=lambda: {"origin": True, "formal": False},
                preflight=lambda: self.fail("shutdown preflight"), start_worker=lambda: self.fail("shutdown launch"), now=lambda: 180)
            c.step(allow_recovery=False)
            self.assertEqual(c.runtime.snapshot()["recoveries"], [])

    def test_notification_timeout_reaps_only_owned_helper(self):
        class Notification:
            returncode = None
            killed = False
            def wait(self, timeout):
                if not self.killed:
                    raise subprocess.TimeoutExpired("fixture", timeout)
                self.returncode = -9
            def kill(self):
                self.killed = True
        process = Notification()
        self.assertEqual(notify_status("budget-exhausted", popen=lambda *a, **kw: process), "timeout")
        self.assertTrue(process.killed)

    def test_append_bounded_log_line_rotates_and_caps_backups(self):
        with tempfile.TemporaryDirectory() as d:
            log_path = Path(d) / "wrd-fixed-watch.log"
            append_bounded_log_line(log_path, "a" * 20, max_bytes=30, backup_count=2)
            self.assertTrue(log_path.exists())
            self.assertFalse(log_path.with_name("wrd-fixed-watch.log.1").exists())

            # 21 + 21 > 30 -> rotates "a" to .1 before writing "b"
            append_bounded_log_line(log_path, "b" * 20, max_bytes=30, backup_count=2)
            self.assertEqual(log_path.read_text().strip(), "b" * 20)
            self.assertEqual(log_path.with_name("wrd-fixed-watch.log.1").read_text().strip(), "a" * 20)

            # Rotate three more times -> .1 has "d", .2 has "c", .3 must not exist
            append_bounded_log_line(log_path, "c" * 20, max_bytes=30, backup_count=2)
            append_bounded_log_line(log_path, "d" * 35, max_bytes=30, backup_count=2)
            append_bounded_log_line(log_path, "e" * 35, max_bytes=30, backup_count=2)
            self.assertEqual(log_path.read_text().strip(), "e" * 35)
            self.assertEqual(log_path.with_name("wrd-fixed-watch.log.1").read_text().strip(), "d" * 35)
            self.assertEqual(log_path.with_name("wrd-fixed-watch.log.2").read_text().strip(), "c" * 20)
            self.assertFalse(log_path.with_name("wrd-fixed-watch.log.3").exists())

    def test_append_bounded_log_line_zero_backups_truncates_without_backup(self):
        with tempfile.TemporaryDirectory() as d:
            log_path = Path(d) / "wrd-fixed-watch.log"
            append_bounded_log_line(log_path, "x" * 40, max_bytes=20, backup_count=0)
            append_bounded_log_line(log_path, "y" * 10, max_bytes=20, backup_count=0)
            self.assertEqual(log_path.read_text().strip(), "y" * 10)
            self.assertFalse(log_path.with_name("wrd-fixed-watch.log.1").exists())


if __name__ == "__main__":
    unittest.main()
