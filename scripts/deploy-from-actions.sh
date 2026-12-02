#!/usr/bin/env bash
set -euo pipefail

# Runs on a GitHub-hosted runner. The server never receives the SSH private key.
archive="${1:?release archive is required}"

: "${RELEASE_SHA:?}"
: "${DEPLOY_HOST:?}"
: "${DEPLOY_USER:?}"
: "${DEPLOY_SSH_KEY:?}"
: "${DEPLOY_KNOWN_HOSTS:?}"
: "${DEPLOY_SSH_PORT:?}"
: "${DEPLOY_ROOT:?}"
: "${DEPLOY_LOCAL_PORT:?}"

[[ "$RELEASE_SHA" =~ ^[0-9a-f]{40}$ ]] || { echo 'Invalid release SHA' >&2; exit 1; }
[[ "$DEPLOY_HOST" =~ ^[A-Za-z0-9.-]+$ ]] || { echo 'Invalid SSH host' >&2; exit 1; }
[[ "$DEPLOY_USER" =~ ^[a-z_][a-z0-9_-]*$ ]] || { echo 'Invalid SSH user' >&2; exit 1; }
[[ "$DEPLOY_SSH_PORT" =~ ^[0-9]{1,5}$ ]] && (( DEPLOY_SSH_PORT >= 1 && DEPLOY_SSH_PORT <= 65535 )) || { echo 'Invalid SSH port' >&2; exit 1; }
[[ "$DEPLOY_ROOT" =~ ^/[A-Za-z0-9_./-]+$ && "$DEPLOY_ROOT" != *'/../'* && "$DEPLOY_ROOT" != *'/./'* ]] || { echo 'Invalid deployment root' >&2; exit 1; }
[[ "$DEPLOY_LOCAL_PORT" =~ ^[0-9]{1,5}$ ]] && (( DEPLOY_LOCAL_PORT >= 1 && DEPLOY_LOCAL_PORT <= 65535 )) || { echo 'Invalid local application port' >&2; exit 1; }

key_dir="$(mktemp -d)"
trap 'rm -rf -- "$key_dir"' EXIT
chmod 700 "$key_dir"
printf '%s\n' "$DEPLOY_SSH_KEY" > "$key_dir/id_deploy"
printf '%s\n' "$DEPLOY_KNOWN_HOSTS" > "$key_dir/known_hosts"
chmod 600 "$key_dir/id_deploy" "$key_dir/known_hosts"

host_key_name="$DEPLOY_HOST"
if [ "$DEPLOY_SSH_PORT" != 22 ]; then
  host_key_name="[$DEPLOY_HOST]:$DEPLOY_SSH_PORT"
fi
ssh-keygen -F "$host_key_name" -f "$key_dir/known_hosts" >/dev/null || { echo 'Pinned SSH host key is missing' >&2; exit 1; }

ssh_options=(-i "$key_dir/id_deploy" -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$key_dir/known_hosts" -o BatchMode=yes -o ConnectTimeout=10)
remote="$DEPLOY_USER@$DEPLOY_HOST"

if [[ "$archive" == --check ]]; then
  ssh -p "$DEPLOY_SSH_PORT" "${ssh_options[@]}" "$remote" \
    "bash -s -- '$DEPLOY_ROOT' '$DEPLOY_USER' '$DEPLOY_LOCAL_PORT'" <<'EOF'
set -euo pipefail
root="$1"
account="$2"
port="$3"
helper=/usr/local/sbin/zhongcheng-restart
marker="$(dirname -- "$root")/.auto-deploy-enabled"
legacy=/var/www/zhongcheng-used-cars/.next/standalone

test "$(id -un)" = "$account"
test "$(realpath -e "$root")" = "$root"
test -r "$marker"
test ! -w "$marker"
test -w "$root/incoming"
test -w "$root/releases"
test -L "$root/current"
test -f "$root/current/server.js"
test ! -r /etc/zhongcheng-used-cars.env
test ! -w /var/lib/zhongcheng/uploads
test ! -w "$legacy"
test "$(stat -c '%U:%G:%a' "$helper")" = root:root:755
sudo -n -l "$helper" >/dev/null
if sudo -n -l "$helper" extra >/dev/null 2>&1 ||
   sudo -n -l /usr/bin/systemctl restart zhongcheng-used-cars.service >/dev/null 2>&1 ||
   sudo -n -l /bin/bash >/dev/null 2>&1; then
  echo 'Unexpected sudo authorization' >&2
  exit 1
fi
systemctl is-active --quiet zhongcheng-used-cars.service
curl -fsS --max-time 10 -o /dev/null -w 'Origin HTTP %{http_code}\n' "http://127.0.0.1:$port/"
echo 'Verified pinned SSH host key, deployment directory access and restricted restart authorization'
EOF

  probe="$(mktemp "$key_dir/ssh-check.XXXXXXXXXX")"
  printf 'GitHub Actions SSH preflight\n' > "$probe"
  probe_digest="$(sha256sum "$probe" | cut -d ' ' -f 1)"
  probe_path="$DEPLOY_ROOT/incoming/.${probe##*/}"
  cleanup_probe() {
    if [[ -n "$probe_path" ]]; then
      ssh -p "$DEPLOY_SSH_PORT" "${ssh_options[@]}" "$remote" \
        "rm -f -- '$probe_path'" || true
    fi
    rm -rf -- "$key_dir"
  }
  trap cleanup_probe EXIT
  scp -P "$DEPLOY_SSH_PORT" "${ssh_options[@]}" -- "$probe" "$remote:$probe_path"
  ssh -p "$DEPLOY_SSH_PORT" "${ssh_options[@]}" "$remote" \
    "bash -s -- '$probe_path' '$probe_digest'" <<'EOF'
set -euo pipefail
printf '%s  %s\n' "$2" "$1" | sha256sum -c - >/dev/null
rm -- "$1"
test ! -e "$1"
echo 'SFTP upload and remote SHA-256 verified; probe file removed'
EOF
  probe_path=
  exit 0
fi

test -f "$archive"
delivery="${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}"
[[ "$delivery" =~ ^[0-9]+-[0-9]+$ ]]
remote_archive="zhongcheng-release-$RELEASE_SHA-$delivery.tar.gz"
archive_digest="$(sha256sum "$archive" | cut -d ' ' -f 1)"

scp -P "$DEPLOY_SSH_PORT" "${ssh_options[@]}" -- "$archive" "$remote:$DEPLOY_ROOT/incoming/$remote_archive"
ssh -p "$DEPLOY_SSH_PORT" "${ssh_options[@]}" "$remote" \
  "bash -s -- '$DEPLOY_ROOT' '$RELEASE_SHA' '$archive_digest' '$remote_archive' '$DEPLOY_LOCAL_PORT' '$delivery'" \
  < scripts/deploy.sh
