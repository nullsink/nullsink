#!/usr/bin/env bash
# Run on the operator's trusted machine. Read an age identity privately; never send it to production.
set +x
set -euo pipefail
umask 077
die() { echo "backup-verify: $*" >&2; exit 1; }
[ "$#" -eq 1 ] || die "usage: verify-local.sh /absolute/path/to/backup-TIMESTAMP.tar.age"
artifact="$1"
[ -f "$artifact" ] && [ ! -L "$artifact" ] || die "artifact must be a regular file"
case "$artifact" in /*.tar.age) ;; *) die "use an absolute encrypted-artifact path" ;; esac
for tool in age sqlite3; do command -v "$tool" >/dev/null || die "missing dependency: $tool"; done
restore="$(cd "$(dirname "$0")/.." && pwd)/restore.sh"
[ -f "$restore" ] || die "run this helper from the verified deploy tree"
[ -r /dev/tty ] || die "run interactively in your own terminal"
work="$(mktemp -d "${TMPDIR:-/tmp}/nullsink-verify.XXXXXXXX")"
trap 'unset identity; rm -rf -- "$work"' EXIT
trap 'exit 130' HUP INT TERM
printf 'Paste the age recovery identity from your password manager (hidden), then press Enter: ' > /dev/tty
IFS= read -r -s identity < /dev/tty
printf '\n' > /dev/tty
[[ "$identity" =~ ^AGE-SECRET-KEY-1[0-9A-Z]+$ ]] || die "expected a single age X25519 identity"
# The identity is passed over stdin, never an argument, log entry or temporary key file.
if ! printf '%s\n' "$identity" | age --decrypt --identity - --output "$work/backup.tar" "$artifact" 2> "$work/decrypt.log"; then
  unset identity
  die "decryption failed; no recovery verified"
fi
unset identity
if ! bash "$restore" "$work/backup.tar" > "$work/restore.log" 2>&1; then
  die "restore validation failed; no recovery verified"
fi
echo "backup-verify: decryption, archive validation and database-pair integrity passed"
echo "backup-verify: no live stores changed; service recovery/reconciliation and separate key custody remain to be verified"
