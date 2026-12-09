#!/usr/bin/env sh
set -eu

if [ -e /dev/fuse ]; then
  chmod 0666 /dev/fuse
fi

mkdir -p /var/lib/layerfs /workspace /scratch /out /opt/skill-state /opt/skill-out
chmod 0700 /var/lib/layerfs
chmod 0755 /workspace /scratch /out
chown -R sandbox:sandbox /var/lib/layerfs /workspace /scratch /out /opt/skill-state /opt/skill-out

exec "$@"
