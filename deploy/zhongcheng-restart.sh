#!/bin/sh
set -eu

# Called via sudo with no arguments. Only this unit and its own drop-in are managed.
[ "$#" -eq 0 ]
unit=zhongcheng-used-cars.service
base=/srv/zhongcheng-ci
original=/var/www/zhongcheng-used-cars/.next/standalone
drop_in=/etc/systemd/system/$unit.d/70-zhongcheng-release.conf
template="$base/activation.conf"
target=$(/usr/bin/readlink -- "$base/site/current")

if [ -e "$drop_in" ]; then
    /usr/bin/cmp -s "$template" "$drop_in"
fi

case "$target" in
    "$original")
        if [ -f "$drop_in" ]; then
            /usr/bin/rm -- "$drop_in"
            /usr/bin/systemctl daemon-reload
        fi
        ;;
    "$base/site/releases/"*)
        if [ ! -f "$drop_in" ]; then
            /usr/bin/install -m 0644 -o root -g root "$template" "$drop_in"
            /usr/bin/systemctl daemon-reload
        fi
        ;;
    *) exit 1 ;;
esac

exec /usr/bin/systemctl restart "$unit"
