#!/usr/bin/env bash
set -euo pipefail
umask 0027

# Runs as the dedicated deployment account. The root-owned restart helper is
# the only privileged command. Database, environment, and upload paths are untouched.
root_input="${1:?deployment root is required}"
release_sha="${2:?release SHA is required}"
archive_digest="${3:?archive digest is required}"
archive_name="${4:?archive name is required}"
local_port="${5:?local application port is required}"
delivery="${6:?release delivery ID is required}"
unit=zhongcheng-used-cars.service
legacy=/var/www/zhongcheng-used-cars/.next/standalone
restart_helper="${ZC_RESTART_HELPER:-/usr/local/sbin/zhongcheng-restart}"
node_binary="${ZC_NODE_BINARY:-/usr/bin/node}"
marker="${ZC_ENABLE_MARKER:-/srv/zhongcheng-ci/.auto-deploy-enabled}"

[[ "$release_sha" =~ ^[0-9a-f]{40}$ && "$archive_digest" =~ ^[0-9a-f]{64}$ ]] || { echo 'Invalid release identity' >&2; exit 1; }
[[ "$delivery" =~ ^[0-9]+-[0-9]+$ && "$archive_name" == "zhongcheng-release-$release_sha-$delivery.tar.gz" ]] || { echo 'Invalid archive name or delivery ID' >&2; exit 1; }
[[ "$root_input" == /* && "$local_port" =~ ^[0-9]{1,5}$ ]] || { echo 'Invalid deployment root or port' >&2; exit 1; }
[[ "$restart_helper" == /* && "$node_binary" == /* ]] || { echo 'Invalid local helper paths' >&2; exit 1; }
(( local_port >= 1 && local_port <= 65535 )) || { echo 'Invalid application port' >&2; exit 1; }

root="$(realpath -e -- "$root_input")"
[[ "$root" == "$root_input" && "$root" != / ]] || { echo 'Deployment root must be a canonical directory' >&2; exit 1; }
[[ -f "$marker" && -d "$root/releases" && -d "$root/incoming" && -L "$root/current" ]] || { echo 'Server has not been prepared for automatic deployment' >&2; exit 1; }

exec 9>"$root/.deploy.lock"
flock -n 9 || { echo 'Another deployment is already running' >&2; exit 1; }

previous="$(realpath -e -- "$root/current")"
[[ ( "$previous" == "$root/releases/"* || "$previous" == "$legacy" ) && -f "$previous/server.js" ]] || { echo 'Current release is not a prepared version directory' >&2; exit 1; }
[[ "$(uname -s)" == Linux && "$(uname -m)" == x86_64 && "$("$node_binary" -p 'process.versions.node.split(".")[0]')" == 24 ]] || { echo 'Release requires Linux x86_64 and Node.js 24' >&2; exit 1; }

[[ "$(systemctl show -p User "$unit")" == 'User=zhongcheng' ]] || { echo 'Unexpected service account' >&2; exit 1; }
working_directory="$(systemctl show -p WorkingDirectory "$unit")"
if [[ "$previous" == "$legacy" ]]; then
  [[ "$working_directory" == "WorkingDirectory=$legacy" ]] || { echo 'Unexpected original service directory' >&2; exit 1; }
else
  [[ "$working_directory" == "WorkingDirectory=$root/current" ]] || { echo 'Service does not run from the current symlink' >&2; exit 1; }
fi
unit_exec="$(systemctl show -p ExecStart "$unit")"
[[ "$unit_exec" == *'argv[]=/usr/bin/node server.js'* ]] || { echo 'Unexpected systemd start command' >&2; exit 1; }
systemctl is-active --quiet "$unit" || { echo 'Existing website service is not active' >&2; exit 1; }

release_group="$(id -gn)"
[[ "$(stat -c %G "$root/releases")" == "$release_group" ]] || { echo 'Unexpected release group' >&2; exit 1; }
[[ "$(stat -c %a "$root/releases")" == 2750 ]] || { echo 'Release directory must have mode 2750' >&2; exit 1; }
[[ -x "$restart_helper" ]] || { echo 'Root-owned restart helper is unavailable' >&2; exit 1; }
sudo -n -l "$restart_helper" >/dev/null || { echo 'Deployment account cannot run the fixed restart helper' >&2; exit 1; }
command -v curl >/dev/null

archive="$root/incoming/$archive_name"
[[ -f "$archive" && ! -L "$archive" ]] || { echo 'Uploaded release archive is missing' >&2; exit 1; }
printf '%s  %s\n' "$archive_digest" "$archive" | sha256sum -c - >/dev/null

release="$root/releases/$release_sha-$delivery"
staging=
cleanup() {
  rm -f -- "$archive" "$root/.current-next-$$" "$root/.current-rollback-$$"
  if [[ -n "$staging" && -d "$staging" ]]; then rm -rf -- "$staging"; fi
}
trap cleanup EXIT
if [[ -e "$release" ]]; then
  [[ -d "$release" && ! -L "$release" && -f "$release/.archive-sha256" && "$(cat "$release/.archive-sha256")" == "$archive_digest" ]] || { echo 'Existing release does not match artifact' >&2; exit 1; }
else
  staging="$root/releases/.staging-$release_sha-$delivery-$$"
  mkdir -m 2750 -- "$staging"
  [[ "$(stat -c %G "$staging")" == "$release_group" ]] || { echo 'Staging directory has the wrong group' >&2; exit 1; }
  tar -xzf "$archive" -C "$staging" --no-same-owner --no-same-permissions
  [[ -f "$staging/server.js" && -d "$staging/.next/static" && -d "$staging/public" ]] || { echo 'Incomplete standalone release' >&2; exit 1; }
  chmod g+s "$staging/.next"
  install -d -m 2770 "$staging/.next/cache"
  [[ "$(stat -c %G "$staging/.next/cache")" == "$release_group" ]] || { echo 'Cache directory has the wrong group' >&2; exit 1; }
  printf '%s\n' "$archive_digest" > "$staging/.archive-sha256"
  printf '%s\n' "$release_sha" > "$staging/.release-sha"
  mv -- "$staging" "$release"
fi

health() {
  local expected="$1" response attempt
  for attempt in {1..12}; do
    if response="$(curl -fsS --max-time 5 "http://127.0.0.1:$local_port/api/health" 2>/dev/null)" && \
      EXPECTED_RELEASE="$expected" "$node_binary" -e '
        let body = "";
        process.stdin.on("data", (chunk) => body += chunk);
        process.stdin.on("end", () => {
          const health = JSON.parse(body);
          if (health.ok !== true || health.release !== process.env.EXPECTED_RELEASE) process.exit(1);
        });
      ' <<< "$response"; then
      return 0
    fi
    sleep 3
  done
  return 1
}

old_sha="$(cat "$previous/.release-sha" 2>/dev/null || true)"
next_link="$root/.current-next-$$"
ln -s -- "$release" "$next_link"

rollback() {
  trap '' HUP INT TERM
  printf 'Release %s failed; restoring %s\n' "$release_sha" "$previous" >&2
  local rollback_link="$root/.current-rollback-$$"
  if ln -s -- "$previous" "$rollback_link" &&
     mv -Tf -- "$rollback_link" "$root/current" &&
     sudo -n "$restart_helper"; then
    if [[ "$old_sha" =~ ^[0-9a-f]{40}$ ]]; then
      if health "$old_sha"; then
        printf 'Previous release restored and healthy: %s\n' "$old_sha" >&2
        return 0
      fi
    elif curl -fsS --retry 5 --retry-connrefused --retry-delay 2 --max-time 5 -o /dev/null "http://127.0.0.1:$local_port/"; then
      printf 'Original service restored and reachable.\n' >&2
      return 0
    fi
  fi
  printf 'Rollback could not be verified. Inspect systemd logs and the current symlink.\n' >&2
  return 1
}

trap 'rollback; exit 1' HUP INT TERM
mv -Tf -- "$next_link" "$root/current"
if sudo -n "$restart_helper" && health "$release_sha"; then
  trap - HUP INT TERM
  date -u '+%FT%TZ'
  echo "Deployment healthy: $release_sha"
  exit 0
fi
rollback
exit 1
