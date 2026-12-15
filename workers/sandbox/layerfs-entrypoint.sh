#!/usr/bin/env sh
set -eu

if [ -e /dev/fuse ]; then
  chmod 0666 /dev/fuse || true
fi

workspace_mounted=0
if [ -r /proc/mounts ]; then
  if [ ! -L /etc/mtab ] || [ ! -r /etc/mtab ]; then
    ln -snf /proc/mounts /etc/mtab || true
  fi
  while read -r _ mount_point fs_type _; do
    case "$mount_point:$fs_type" in
      /workspace:fuse*) workspace_mounted=1; break ;;
    esac
  done < /proc/mounts
fi

ensure_dir() {
  dir="$1"
  mode="$2"
  if [ "$dir" = "/workspace" ] && [ "$workspace_mounted" = 1 ]; then
    return 0
  fi
  [ -d "$dir" ] || mkdir -p "$dir"
  chmod "$mode" "$dir" || true
  if [ "$(stat -c '%U:%G' "$dir" 2>/dev/null || printf '')" != "sandbox:sandbox" ]; then
    chown sandbox:sandbox "$dir" || true
  fi
}

ensure_dir /var/lib/layerfs 0700
ensure_dir /workspace 0755
ensure_dir /scratch 0755
ensure_dir /out 0755
ensure_dir /opt/skill-state 0755
ensure_dir /opt/skill-out 0755

exec "$@"
