#!/usr/bin/env bash
set -euo pipefail
umask 027

# Prepare a stopped deployment path while the existing site continues to run.
public_key="${1:?pass the deploy public key as one argument}"
expected_fingerprint="${2:?pass the trusted server ED25519 fingerprint}"
base=/srv/zhongcheng-ci
root="$base/site"
legacy=/var/www/zhongcheng-used-cars/.next/standalone
runtime=zhongcheng
account=zhongcheng_deploy
account_home=/var/lib/zhongcheng-ci-ssh
unit=zhongcheng-used-cars.service
unit_dir="/etc/systemd/system/$unit.d"
helper=/usr/local/sbin/zhongcheng-restart
sudoers=/etc/sudoers.d/zhongcheng-ci

fail() { printf '%s\n' "$*" >&2; exit 1; }
[[ $EUID == 0 ]] || fail 'Run in the existing server administrator session with sudo.'
[[ "$public_key" =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+$ ]] || fail 'Invalid deploy public key.'
fingerprint="$(ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub | awk '{print $2}')"
[[ "$fingerprint" == "$expected_fingerprint" ]] || fail 'Server fingerprint differs from the trusted host key.'

[[ "$(uname -m)" == x86_64 && "$(/usr/bin/node -p 'process.versions.node.split(".")[0]')" == 24 ]] || fail 'Unexpected server architecture or Node version.'
[[ "$(systemctl show -p User --value "$unit")" == "$runtime" ]] || fail 'Unexpected service user.'
[[ "$(systemctl show -p WorkingDirectory --value "$unit")" == "$legacy" ]] || fail 'Unexpected current working directory.'
[[ "$(systemctl show -p ExecStart --value "$unit")" == *'argv[]=/usr/bin/node server.js'* ]] || fail 'Unexpected service command.'
[[ "$(systemctl show -p EnvironmentFiles --value "$unit")" == '/etc/zhongcheng-used-cars.env (ignore_errors=no)' ]] || fail 'Unexpected environment-file location.'
[[ "$(systemctl show -p ProtectSystem --value "$unit")" == strict ]] || fail 'Unexpected service filesystem restrictions.'
read -r -a writable <<< "$(systemctl show -p ReadWritePaths --value "$unit")"
[[ "${#writable[@]}" == 2 && "${writable[0]}" == /var/lib/zhongcheng/uploads ]] || fail 'Unexpected service write paths.'
case "${writable[1]}" in
    /var/www/zhongcheng-used-cars|/var/www/zhongcheng-used-cars/|"$legacy/.next/cache") ;;
    *) fail 'Unexpected application write path.' ;;
esac
systemctl is-active --quiet "$unit" || fail 'Original service is inactive.'
[[ -f "$legacy/server.js" && "$(realpath -e "$legacy")" == "$legacy" ]] || fail 'Original app directory must exist and be canonical.'
curl -fsS --max-time 10 -o /dev/null http://127.0.0.1:3000/

source_helper="$(dirname -- "$0")/zhongcheng-restart.sh"
[[ -f "$source_helper" ]] || fail 'The verified restart helper must be beside this script.'
for path in "$base" "$account_home" "$helper" "$sudoers" "$unit_dir/70-zhongcheng-release.conf"; do
    [[ ! -e "$path" && ! -L "$path" ]] || fail "Path already exists: $path"
done
if getent passwd "$account" >/dev/null || getent group "$account" >/dev/null; then
    fail 'Deployment user or group already exists.'
fi
visudo -c >/dev/null

useradd --user-group --home-dir "$account_home" --no-create-home --shell /bin/bash "$account"
install -d -m 0755 -o root -g root "$account_home" "$account_home/.ssh"
printf 'restrict %s\n' "$public_key" > "$account_home/.ssh/authorized_keys"
chmod 0644 "$account_home/.ssh/authorized_keys"

install -d -m 0755 -o root -g root "$base"
[[ -d "$unit_dir" ]] || install -d -m 0755 -o root -g root "$unit_dir"
install -d -m 2750 -o "$account" -g "$account" "$root" "$root/releases"
install -d -m 0700 -o "$account" -g "$account" "$root/incoming"
runuser -u "$account" -- ln -s -- "$legacy" "$root/current"

# Keep the template outside systemd's search path until the approved deployment.
cat > "$base/activation.conf" <<'EOF'
[Service]
WorkingDirectory=/srv/zhongcheng-ci/site/current
SupplementaryGroups=zhongcheng_deploy
ReadWritePaths=
ReadWritePaths=/var/lib/zhongcheng/uploads /srv/zhongcheng-ci/site/current/.next/cache
EOF
chmod 0644 "$base/activation.conf"
install -m 0755 -o root -g root "$source_helper" "$helper"
printf '%s ALL=(root) NOPASSWD: %s ""\n' "$account" "$helper" > "$base/sudoers-check"
visudo -cf "$base/sudoers-check" >/dev/null
install -m 0440 -o root -g root "$base/sudoers-check" "$sudoers"
rm -- "$base/sudoers-check"
visudo -c >/dev/null

if runuser -u "$account" -- test -r /etc/zhongcheng-used-cars.env ||
   runuser -u "$account" -- test -w /var/lib/zhongcheng/uploads ||
   runuser -u "$account" -- test -w "$legacy"; then
    fail 'Deployment user unexpectedly has access to protected production files.'
fi
runuser -u "$account" -- sudo -n -l "$helper" >/dev/null
if runuser -u "$account" -- sudo -n -l "$helper" unexpected >/dev/null 2>&1; then
    fail 'The restart command must not accept arguments.'
fi
install -m 0644 -o root -g root /dev/null "$base/.auto-deploy-enabled"
systemctl is-active --quiet "$unit"
printf 'PREPARED: %s. The existing service was not restarted.\n' "$root"
