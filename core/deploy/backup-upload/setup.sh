#!/usr/bin/env bash
# Optional role bundle. Install from a verified release tree; never enables/runs the timer or a backup.
set -euo pipefail
die() { echo "backup-upload-setup: $*" >&2; exit 1; }
[ "$(id -u)" -eq 0 ] || die "run as root"
for tool in python3 rclone systemctl useradd; do
  command -v "$tool" >/dev/null || die "missing dependency: $tool"
done
id nullsink-backup >/dev/null 2>&1 || die "application backup role is not installed"
[ -s /etc/nullsink-backup.env ] || die "backup environment is missing"
recipient="$(awk -F= '$1 == "BACKUP_AGE_RECIPIENT" { print $2 }' /etc/nullsink-backup.env | tail -n 1)"
[ -n "$recipient" ] || die "configure age encryption before enabling export"
source_dir="$(cd "$(dirname "$0")" && pwd)"

getent group nullsink-backup-export >/dev/null || groupadd --system nullsink-backup-export
if ! id nullsink-backup-upload >/dev/null 2>&1; then
  useradd --system --user-group --home-dir /var/lib/nullsink-backup-upload \
    --shell /usr/sbin/nologin nullsink-backup-upload
fi
# Fail rather than adopt an existing account with unrelated supplementary capabilities.
for group in $(id -nG nullsink-backup-upload); do
  case "$group" in
    nullsink-backup-upload|nullsink-backup-export) ;;
    *) die "upload account has unexpected group membership" ;;
  esac
done
install -d -o root -g root -m 0755 /opt/nullsink-backup-upload
install -o root -g root -m 0644 "$source_dir/upload.py" /opt/nullsink-backup-upload/upload.py
install -o root -g root -m 0644 "$source_dir/../backup-collector/verify-store.py" /opt/nullsink-backup-upload/verify-store.py
install -o root -g root -m 0644 "$source_dir/nullsink-backup-upload.service" /etc/systemd/system/
install -o root -g root -m 0644 "$source_dir/nullsink-backup-upload.timer" /etc/systemd/system/
install -d -o root -g nullsink-backup-upload -m 0750 /etc/nullsink-backup-upload
if [ ! -e /etc/nullsink-backup-upload.env ]; then
  install -o root -g root -m 0600 "$source_dir/upload.env.example" /etc/nullsink-backup-upload.env
fi

# Match the existing restricted collector's publication group, without granting DB read capabilities.
install -d -o root -g root -m 0755 /etc/systemd/system/backup.service.d
cat > /etc/systemd/system/backup.service.d/upload.conf <<'EOF'
[Service]
SupplementaryGroups=nullsink-backup-export
Environment=BACKUP_EXPORT_GROUP=nullsink-backup-export
EOF
install -d -o nullsink-backup -g nullsink-backup-export -m 0750 /var/lib/nullsink-backup
find /var/lib/nullsink-backup -maxdepth 1 -type f \
  \( -name 'backup-*.tar.age' -o -name 'report-*.json' \) \
  -exec chgrp nullsink-backup-export {} + -exec chmod 0640 {} +
systemctl daemon-reload
echo "backup-upload-setup: installed, timer state unchanged; complete config and manual verification before enabling"
