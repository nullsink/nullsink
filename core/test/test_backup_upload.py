"""Exercise the actual upload coordinator with a private fake rclone store; no external requests."""
import contextlib
import fcntl
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import pty
import select
import shutil
import signal
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
from unittest.mock import patch
from datetime import datetime, timezone

ROOT = Path(__file__).resolve().parents[1]
REAL_RCLONE = shutil.which("rclone")
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("backup_upload", ROOT / "deploy/backup-upload/upload.py")
assert spec and spec.loader
upload = importlib.util.module_from_spec(spec)
spec.loader.exec_module(upload)

FAKE_RCLONE = r'''#!/usr/bin/env python3
import json,os,pathlib,sys,time
args=sys.argv[1:]
root=pathlib.Path(os.environ['FAKE_REMOTE'])
with (root/'calls.jsonl').open('a') as f:f.write(json.dumps(args)+'\n')
if os.environ.get('FAKE_FAIL'):
 print('SECRET_RAW_PROVIDER_ERROR',file=sys.stderr);sys.exit(9)
if os.environ.get('FAKE_HANG'):time.sleep(30)
assert args[0]=='copy'
assert '--immutable' in args and '--checksum' in args
src,dst=args[1:3]
name=args[args.index('--include')+1].lstrip('/')
assert args[args.index('--max-depth')+1]=='1'
remote_source=src.startswith('b2:')
if not remote_source and os.environ.get('FAKE_FAIL_REPORT') and name.startswith('report-'):
 print('SECRET_REPORT_PROVIDER_ERROR',file=sys.stderr);sys.exit(9)
source=root/name if remote_source else pathlib.Path(src)/name
target=pathlib.Path(dst)/name if remote_source else root/name
data=source.read_bytes()
if target.exists() and target.read_bytes()!=data:sys.exit(5)
if remote_source and os.environ.get('FAKE_CORRUPT'):
 data=bytes([data[0]^1])+data[1:]
target.write_bytes(data)
'''


class UploadTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="nullsink-upload-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.source, self.state, self.remote, self.bin = (self.root / p for p in ("source", "state", "remote", "bin"))
        for p in (self.source, self.state, self.remote, self.bin):
            p.mkdir()
        fake = self.bin / "rclone"
        fake.write_text(FAKE_RCLONE)
        fake.chmod(0o755)
        self.config = self.root / "rclone.conf"
        self.config.write_text("[b2]\ntype = b2\naccount = TEST\nkey = SECRET_CREDENTIAL\n")
        self.config.chmod(0o600)
        self.env = {
            "PATH": str(self.bin) + os.pathsep + os.environ.get("PATH", ""),
            "BACKUP_DIR": str(self.source), "BACKUP_UPLOAD_STATE": str(self.state),
            "BACKUP_RCLONE_CONFIG": str(self.config), "BACKUP_REMOTE": "b2:bucket/production",
            "BACKUP_HEARTBEAT_URL": "https://hc-ping.com/11111111-1111-1111-1111-111111111111",
            "BACKUP_MAX_AGE_MINUTES": "270", "BACKUP_UPLOAD_DEADLINE_SECONDS": "540",
            "FAKE_REMOTE": str(self.remote),
        }
        self.pings = []

    def pair(self, seconds_ago=60):
        now = int(time.time()) - seconds_ago
        stamp = datetime.fromtimestamp(now, timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        artifact = self.source / ("backup-" + stamp + ".tar.age")
        report = self.source / ("report-" + stamp + ".json")
        artifact.write_bytes(b"age-encryption.org/v1\nSYNTHETIC_CIPHERTEXT_NOT_A_DATABASE")
        report.write_text(json.dumps({
            "schema_version": 1,
            "snapshot": {"created_at": datetime.fromtimestamp(now, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                         "artifact": artifact.name, "validation": "restore-dry-run-ok"},
            "finance": {"revenue_by_day_asset": [], "liability": {"outstanding_micros": "0"}},
            "operations": {"open_orders": {"count": 0, "credit_micros": "0", "payment_seen": 0},
                           "undelivered_credits": {"count": 0, "micros": "0", "oldest_age_seconds": None}},
        }))
        return artifact, report

    def invoke(self, **overrides):
        stdout, stderr = io.StringIO(), io.StringIO()
        def ping(url, failure=False):
            self.pings.append(failure)
            if overrides.get("FAIL_HEARTBEAT"):
                raise upload.UploadError("heartbeat not acknowledged")
        with patch.dict(os.environ, self.env | overrides, clear=True), patch.object(upload, "ping", ping):
            with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                status = upload.main()
        output = stdout.getvalue() + stderr.getvalue()
        self.assertNotIn("SECRET_", output)
        return status, output

    def marker(self):
        return self.state / "last-success.json"

    def test_verified_pair_is_idempotent_and_preserves_remote_history(self):
        artifact, report = self.pair()
        retained = self.remote / "backup-historical.tar.age"
        retained.write_bytes(b"old copy")
        self.assertEqual(self.invoke()[0], 0)
        first_calls = (self.remote / "calls.jsonl").read_text().splitlines()
        self.assertEqual(len(first_calls), 4)
        self.assertEqual(self.invoke()[0], 0)
        self.assertEqual(self.pings, [False, False])
        for path in (artifact, report):
            self.assertEqual((self.remote / path.name).read_bytes(), path.read_bytes())
        self.assertEqual(retained.read_bytes(), b"old copy")
        marker = json.loads(self.marker().read_text())
        self.assertEqual(marker["sha256"][artifact.name], hashlib.sha256(artifact.read_bytes()).hexdigest())
        self.assertEqual(self.marker().stat().st_mode & 0o777, 0o600)
        self.assertNotIn("outstanding_micros", self.marker().read_text())
        self.assertEqual(list(self.state.glob("pair-*")), [])

    def test_missing_newest_report_does_not_fall_back_to_older_pair(self):
        self.pair(7200)
        _, report = self.pair(60)
        report.unlink()
        status, output = self.invoke()
        self.assertEqual(status, 1)
        self.assertIn("no matching report", output)
        self.assertFalse(self.marker().exists())
        self.assertEqual(self.pings, [True])
        self.assertFalse((self.remote / "calls.jsonl").exists())

    def test_stale_and_future_sources_fail_even_with_new_file_mtime(self):
        for seconds in (271 * 60, -600):
            with self.subTest(seconds=seconds):
                for p in self.source.iterdir(): p.unlink()
                self.pair(seconds)
                self.assertEqual(self.invoke()[0], 1)
                self.assertFalse(self.marker().exists())

    def test_symlink_plaintext_and_invalid_report_are_not_uploaded(self):
        artifact, report = self.pair()
        artifact.unlink()
        artifact.symlink_to(self.config)
        self.assertEqual(self.invoke()[0], 1)
        artifact.unlink()
        artifact.write_bytes(b"PLAINTEXT_DATABASE")
        self.assertEqual(self.invoke()[0], 1)
        artifact.write_bytes(b"age-encryption.org/v1\nsynthetic")
        data = json.loads(report.read_text())
        data["finance"]["SECRET_CUSTOMER_LINK"] = "private"
        report.write_text(json.dumps(data))
        self.assertEqual(self.invoke()[0], 1)
        self.assertFalse((self.remote / "calls.jsonl").exists())

    def test_report_identity_cannot_name_another_snapshot(self):
        _, report = self.pair()
        data = json.loads(report.read_text())
        data["snapshot"]["artifact"] = "backup-other.tar.age"
        report.write_text(json.dumps(data))
        self.assertEqual(self.invoke()[0], 1)
        self.assertFalse(self.marker().exists())

    def test_remote_conflict_never_overwrites_a_recovery_point(self):
        artifact, _ = self.pair()
        remote = self.remote / artifact.name
        remote.write_bytes(b"different existing copy")
        self.assertEqual(self.invoke()[0], 1)
        self.assertEqual(remote.read_bytes(), b"different existing copy")
        self.assertFalse(self.marker().exists())

    def test_partial_upload_retries_complete_pair_before_success(self):
        artifact, report = self.pair()
        self.assertEqual(self.invoke(FAKE_FAIL_REPORT="1")[0], 1)
        self.assertTrue((self.remote / artifact.name).exists())
        self.assertFalse((self.remote / report.name).exists())
        self.assertFalse(self.marker().exists())
        self.assertEqual(self.invoke()[0], 0)
        self.assertEqual(self.pings, [True, False])
        self.assertEqual((self.remote / report.name).read_bytes(), report.read_bytes())

    def test_failed_transfer_or_corrupt_readback_never_updates_success(self):
        self.pair()
        self.marker().write_text("previous-success")
        for option in ("FAKE_FAIL", "FAKE_CORRUPT"):
            with self.subTest(option=option):
                self.assertEqual(self.invoke(**{option: "1"})[0], 1)
                self.assertEqual(self.marker().read_text(), "previous-success")
        self.assertEqual(self.pings, [True, True])

    def test_hung_transport_is_bounded_and_does_not_signal_success(self):
        self.pair()
        before = time.monotonic()
        self.assertEqual(self.invoke(FAKE_HANG="1", BACKUP_UPLOAD_DEADLINE_SECONDS="1")[0], 1)
        self.assertLess(time.monotonic() - before, 4)
        self.assertFalse(self.marker().exists())
        self.assertEqual(self.pings, [True])

    def test_snapshot_that_ages_out_during_transfer_is_not_success(self):
        self.pair(269 * 60)
        now = time.time()
        with patch.object(upload.time, "time", side_effect=[now, now + 120]):
            self.assertEqual(self.invoke()[0], 1)
        self.assertFalse(self.marker().exists())
        self.assertEqual(self.pings, [True])

    def test_killed_upload_scratch_is_reclaimed_only_after_acquiring_lock(self):
        self.pair()
        self.marker().write_text("previous-success")
        unrelated = self.state / "operator-note"
        unrelated.write_text("preserve")
        process = subprocess.Popen(
            [sys.executable, upload.__file__], env=self.env | {"FAKE_HANG": "1"},
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
        )
        try:
            deadline = time.monotonic() + 5
            while not (self.remote / "calls.jsonl").exists() and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertTrue((self.remote / "calls.jsonl").exists(), "upload never reached transport")
            os.killpg(process.pid, signal.SIGTERM)
            self.assertEqual(process.wait(timeout=5), -signal.SIGTERM)
        finally:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait(timeout=5)
        abandoned = list(self.state.glob("pair-*"))
        self.assertEqual(len(abandoned), 1)
        self.assertEqual(self.marker().read_text(), "previous-success")
        with (self.state / "upload.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(self.invoke()[0], 1)
            self.assertTrue(abandoned[0].exists())
        self.assertEqual(self.invoke(FAKE_FAIL="1")[0], 1)
        self.assertEqual(list(self.state.glob("pair-*")), [])
        self.assertEqual(self.marker().read_text(), "previous-success")
        self.assertEqual(self.invoke()[0], 0)
        self.assertEqual(list(self.state.glob("pair-*")), [])
        self.assertEqual(unrelated.read_text(), "preserve")
        self.assertEqual(self.pings, [True, True, False])
        self.assertIn("snapshot", json.loads(self.marker().read_text()))

    def test_abandoned_staging_cleanup_rejects_links_and_unexpected_files(self):
        self.pair()
        self.marker().write_text("previous-success")
        reserved = self.state / "pair-invalid"
        reserved.symlink_to(self.source, target_is_directory=True)
        self.assertEqual(self.invoke()[0], 1)
        self.assertEqual(len(list(self.source.iterdir())), 2)
        self.assertTrue(reserved.is_symlink())
        reserved.unlink()
        reserved.write_text("unexpected-file")
        self.assertEqual(self.invoke()[0], 1)
        self.assertEqual(reserved.read_text(), "unexpected-file")
        self.assertEqual(self.marker().read_text(), "previous-success")
        self.assertFalse((self.remote / "calls.jsonl").exists())

    def test_heartbeat_failure_keeps_old_success(self):
        self.pair()
        self.marker().write_text("previous-success")
        self.assertEqual(self.invoke(FAIL_HEARTBEAT="1")[0], 1)
        self.assertEqual(self.marker().read_text(), "previous-success")

    def test_missing_heartbeat_local_remote_or_public_config_fail_closed(self):
        self.pair()
        self.assertEqual(self.invoke(BACKUP_HEARTBEAT_URL="")[0], 1)
        self.assertEqual(self.invoke(BACKUP_REMOTE=str(self.remote))[0], 1)
        self.config.chmod(0o644)
        self.assertEqual(self.invoke()[0], 1)
        self.assertFalse(self.marker().exists())

    def test_http_200_unknown_check_is_not_a_success_and_ping_has_no_payload(self):
        response = unittest.mock.MagicMock()
        response.__enter__.return_value = response
        response.status = 200
        response.read.return_value = b"not found"
        opener = unittest.mock.MagicMock()
        opener.open.return_value = response
        with patch.object(upload.urllib.request, "build_opener", return_value=opener):
            with self.assertRaises(upload.UploadError): upload.ping(self.env["BACKUP_HEARTBEAT_URL"])
            request = opener.open.call_args.args[0]
            self.assertEqual(request.data, b"")
            self.assertEqual(request.method, "POST")

    @unittest.skipUnless(REAL_RCLONE, "real rclone command contract requires rclone on PATH")
    def test_real_rclone_refuses_replacement_and_copies_only_selected_file(self):
        config = self.root / "local-rclone.conf"
        config.write_text("[disk]\ntype = local\n")
        artifact, _ = self.pair()
        (self.source / "unexpected-secret").write_text("must not copy")
        old = self.remote / "historical-copy"
        old.write_text("preserve")
        target = "disk:" + str(self.remote / artifact.name)
        for _ in range(2):
            upload.remote_copy(REAL_RCLONE, config, str(artifact), target, time.monotonic() + 10, "upload")
        original = (self.remote / artifact.name).read_bytes()
        readback = self.root / "readback"
        readback.mkdir()
        upload.remote_copy(REAL_RCLONE, config, target, str(readback / artifact.name), time.monotonic() + 10, "readback")
        self.assertEqual((readback / artifact.name).read_bytes(), original)
        artifact.write_bytes(b"differing bytes")
        with self.assertRaises(upload.UploadError):
            upload.remote_copy(REAL_RCLONE, config, str(artifact), target, time.monotonic() + 10, "upload")
        self.assertEqual((self.remote / artifact.name).read_bytes(), original)
        self.assertEqual(old.read_text(), "preserve")
        self.assertFalse((self.remote / "unexpected-secret").exists())

    @unittest.skipUnless(shutil.which("age") and shutil.which("age-keygen") and shutil.which("sqlite3"),
                         "real local recovery helper requires age, age-keygen and sqlite3")
    def test_local_helper_decrypts_synthetic_pair_without_echoing_identity(self):
        keys = subprocess.run(["age-keygen"], capture_output=True, text=True, check=True)
        identity = next(line for line in keys.stdout.splitlines() if line.startswith("AGE-SECRET-KEY-"))
        recipient = keys.stderr.strip().split()[-1]
        db = self.root / "balances.db"
        with sqlite3.connect(db) as connection:
            connection.execute("CREATE TABLE tokens (hash TEXT PRIMARY KEY, balance INTEGER)")
        archive = self.root / "backup.tar"
        with tarfile.open(archive, "w") as tar:
            tar.add(db, arcname="balances.db")
        encrypted = self.root / "backup-test.tar.age"
        subprocess.run(["age", "-r", recipient, "-o", str(encrypted), str(archive)], check=True)
        pid, fd = pty.fork()
        if pid == 0:
            os.execv("/bin/bash", ["bash", str(ROOT / "deploy/backup-upload/verify-local.sh"), str(encrypted)])
        output = b""
        sent = False
        deadline = time.monotonic() + 10
        try:
            while time.monotonic() < deadline:
                if not select.select([fd], [], [], 0.1)[0]: continue
                try: chunk = os.read(fd, 8192)
                except OSError: break
                if not chunk: break
                output += chunk
                if not sent and b"press Enter:" in output:
                    # Allow the shell read builtin to enter its non-echoing input mode.
                    time.sleep(0.05)
                    os.write(fd, identity.encode() + b"\n")
                    sent = True
            done, status = os.waitpid(pid, os.WNOHANG)
            while not done and time.monotonic() < deadline:
                time.sleep(0.01)
                done, status = os.waitpid(pid, os.WNOHANG)
            if not done:
                os.kill(pid, 9)
                os.waitpid(pid, 0)
                self.fail("local recovery helper did not finish")
            self.assertEqual(os.waitstatus_to_exitcode(status), 0, output.decode(errors="replace").replace(identity, "REDACTED"))
            self.assertTrue(sent)
            self.assertNotIn(identity.encode(), output)
            self.assertIn(b"database-pair integrity passed", output)
        finally:
            os.close(fd)


if __name__ == "__main__":
    unittest.main()
