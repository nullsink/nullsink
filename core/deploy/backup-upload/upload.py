#!/usr/bin/env python3
"""Copy and read back a finalized encrypted backup/report pair. Never read live databases."""
from __future__ import annotations

import configparser
import fcntl
import hashlib
import importlib.util
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import urllib.request
from urllib.parse import urlsplit


class UploadError(Exception):
    """Only fixed, non-sensitive operator diagnostics belong in this exception."""


def validator():
    # setup.sh installs this exact shared validator alongside the uploader; no duplicated schema.
    path = Path(__file__).with_name("verify-store.py")
    if not path.is_file():
        path = Path(__file__).parent.parent / "backup-collector" / "verify-store.py"
    spec = importlib.util.spec_from_file_location("backup_report", path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


sys.dont_write_bytecode = True
REPORT = validator()
ARTIFACT = re.compile(r"backup-([0-9]{8}T[0-9]{6}Z)\.tar\.age")
MAX_ARTIFACT_BYTES = 1024 * 1024 * 1024
MAX_REPORT_BYTES = 4 * 1024 * 1024


def positive_env(name: str, default: int, maximum: int) -> int:
    value = os.environ.get(name, str(default))
    if not value.isdecimal() or not 0 < int(value) <= maximum:
        raise UploadError("invalid numeric configuration")
    return int(value)


def heartbeat_url() -> str:
    value = os.environ.get("BACKUP_HEARTBEAT_URL", "")
    url = urlsplit(value)
    if (url.scheme != "https" or not url.hostname or url.username or url.password
            or url.query or url.fragment
            or re.fullmatch(r"/[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", url.path) is None):
        raise UploadError("configure an HTTPS Healthchecks UUID ping URL")
    return value


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def ping(url: str, failure: bool = False) -> None:
    # Empty body: no report, filename, financial total or backend diagnostic leaves the host here.
    request = urllib.request.Request(url + ("/fail" if failure else ""), data=b"", method="POST")
    try:
        with urllib.request.build_opener(NoRedirect).open(request, timeout=10) as response:
            # Healthchecks can return HTTP 200 for unknown/rate-limited UUIDs; require acknowledgement.
            if response.status != 200 or response.read(64).strip() != b"OK":
                raise UploadError("heartbeat not acknowledged")
    except Exception:
        raise UploadError("heartbeat not acknowledged") from None


def remaining(deadline: float) -> float:
    seconds = deadline - time.monotonic()
    if seconds <= 0:
        raise UploadError("job deadline exceeded")
    return seconds


def copy_regular(source: Path, target: Path, limit: int, deadline: float) -> str:
    # Do not follow a symlink into application state. Bound files and stage a stable local copy.
    fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as reader:
        info = os.fstat(reader.fileno())
        if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= limit:
            raise UploadError("source is not a bounded regular file")
        digest = hashlib.sha256()
        size = 0
        with target.open("xb") as writer:
            while chunk := reader.read(1024 * 1024):
                remaining(deadline)
                size += len(chunk)
                if size > limit:
                    raise UploadError("source exceeded size limit")
                writer.write(chunk)
                digest.update(chunk)
        if size != info.st_size:
            raise UploadError("source changed during staging")
        return digest.hexdigest()


def remote_copy(binary: str, config: Path, source: str, destination: str,
                deadline: float, operation: str) -> None:
    source_dir, name = source.rsplit("/", 1)
    destination_dir, destination_name = destination.rsplit("/", 1)
    if name != destination_name:
        raise UploadError("transfer names must agree")
    # copyto's single-file path does not enforce --immutable in tested rclone versions.
    # Force directory-copy semantics with one exact allowlisted filename and no recursion.
    args = [binary, "copy", source_dir, destination_dir, "--include", "/" + name,
            "--max-depth", "1", "--config", str(config),
            "--immutable", "--checksum", "--no-update-modtime", "--retries", "2",
            "--low-level-retries", "2", "--contimeout", "10s", "--timeout", "30s",
            "--stats", "0", "--log-level", "ERROR"]
    try:
        result = subprocess.run(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                timeout=min(120, remaining(deadline)), check=False)
    except subprocess.TimeoutExpired:
        raise UploadError(operation + " timed out") from None
    if result.returncode:
        # Raw rclone diagnostics can contain endpoint credentials or source/report details.
        raise UploadError(operation + " failed (exit " + str(result.returncode) + ")")


def fresh(stamp: str, max_age_seconds: int) -> int:
    age = time.time() - REPORT.stamp_epoch(stamp)
    if age < -300:
        raise UploadError("newest snapshot is in the future")
    if age > max_age_seconds:
        raise UploadError("newest snapshot is stale")
    return max(0, int(age))


def export(url: str) -> None:
    source = Path(os.environ.get("BACKUP_DIR", "/var/lib/nullsink-backup"))
    state = Path(os.environ.get("BACKUP_UPLOAD_STATE", "/var/lib/nullsink-backup-upload"))
    config = Path(os.environ.get("BACKUP_RCLONE_CONFIG", "/etc/nullsink-backup-upload/rclone.conf"))
    remote = os.environ.get("BACKUP_REMOTE", "")
    if re.fullmatch(r"[A-Za-z][A-Za-z0-9_-]*:[A-Za-z0-9][A-Za-z0-9._/-]*", remote) is None:
        raise UploadError("configure a named B2 remote, bucket and optional prefix")
    if any(p in {"", ".", ".."} for p in remote.split(":", 1)[1].split("/")):
        raise UploadError("invalid remote path")
    for path in (source, state, config):
        if not path.is_absolute() or path == Path("/") or path.is_symlink():
            raise UploadError("configuration paths must be absolute, non-root and not symlinks")
    if source == state or source in state.parents or state in source.parents:
        raise UploadError("source and upload state must be separate directories")
    if config.stat().st_mode & 0o007:
        raise UploadError("rclone configuration must not be accessible to other users")
    parsed = configparser.ConfigParser(interpolation=None)
    parsed.read(config)
    if parsed.get(remote.split(":", 1)[0], "type", fallback="") != "b2":
        raise UploadError("the named rclone remote must use the B2 backend")
    binary = shutil.which("rclone")
    if not binary:
        raise UploadError("rclone is not installed")
    # Leave room for an hourly check and notification grace inside the six-hour RPO target.
    max_age = positive_env("BACKUP_MAX_AGE_MINUTES", 270, 1440) * 60
    deadline = time.monotonic() + positive_env("BACKUP_UPLOAD_DEADLINE_SECONDS", 540, 540)
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (state / "upload.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise UploadError("another upload is running") from None
        # A killed process cannot run TemporaryDirectory cleanup. Reclaim only this tool's reserved
        # scratch directories while holding the lock, so interrupted runs cannot accumulate on disk.
        for abandoned in state.glob("pair-*"):
            if abandoned.is_symlink() or not abandoned.is_dir():
                raise UploadError("unexpected upload staging entry")
            shutil.rmtree(abandoned)
        candidates = [(match.group(1), path) for path in source.iterdir()
                      if (match := ARTIFACT.fullmatch(path.name))]
        if not candidates:
            raise UploadError("no finalized encrypted backup exists")
        stamp, artifact = max(candidates)
        fresh(stamp, max_age)
        report = source / ("report-" + stamp + ".json")
        if not report.exists():
            # Do not silently fall back to an older pair after a failed report publication.
            raise UploadError("newest artifact has no matching report")
        with tempfile.TemporaryDirectory(prefix="pair-", dir=state) as work:
            staged = Path(work)
            expected = {}
            for path, limit in ((artifact, MAX_ARTIFACT_BYTES), (report, MAX_REPORT_BYTES)):
                expected[path.name] = copy_regular(path, staged / path.name, limit, deadline)
            with (staged / artifact.name).open("rb") as reader:
                if reader.read(22) != b"age-encryption.org/v1\n":
                    raise UploadError("artifact does not have the expected age header")
            try:
                REPORT.validate_report(staged / report.name, stamp, artifact.name)
            except (REPORT.StoreError, ValueError, OSError):
                raise UploadError("report schema or snapshot identity is invalid") from None
            verified = staged / "readback"
            verified.mkdir(mode=0o700)
            for path in (artifact, report):
                destination = remote + "/" + path.name
                remote_copy(binary, config, str(staged / path.name), destination, deadline, "upload")
                remote_copy(binary, config, destination, str(verified / path.name), deadline, "readback")
                # Size and SHA-256 of bytes retrieved from storage, not only caller-supplied metadata.
                retrieved = verified / path.name
                if not retrieved.is_file() or retrieved.is_symlink() or retrieved.stat().st_size != (staged / path.name).stat().st_size:
                    raise UploadError("remote readback size mismatch")
                with retrieved.open("rb") as reader:
                    actual = hashlib.file_digest(reader, "sha256").hexdigest()
                if actual != expected[path.name]:
                    raise UploadError("remote readback checksum mismatch")
            age = fresh(stamp, max_age)
            remaining(deadline)
            ping(url)
            # Failure at any earlier stage leaves the old success time intact.
            REPORT.atomic_json(state / "last-success.json", {
                "schema_version": 1, "checked_at_epoch": int(time.time()),
                "snapshot": stamp, "age_seconds": age, "sha256": expected,
            })
            print("backup-upload: verified encrypted pair and heartbeat")


def main() -> int:
    os.umask(0o077)
    url = ""
    try:
        url = heartbeat_url()
        export(url)
    except Exception as exc:
        # Never print raw provider, config parser, filesystem or report exceptions.
        diagnostic = str(exc) if isinstance(exc, UploadError) else "local validation or I/O failed"
        print("backup-upload: ERROR " + diagnostic, file=sys.stderr)
        if url:
            try:
                ping(url, failure=True)
            except UploadError:
                print("backup-upload: failure heartbeat unavailable; dead-man check must detect silence", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
