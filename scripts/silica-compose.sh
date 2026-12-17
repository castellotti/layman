#!/usr/bin/env bash
# The Silica compose overlay to add, as `-f` arguments on stdout; with --note, a one-line
# description instead; with --token, the token Layman and Silica share (created once, mode
# 0600) and the folders Silica writes, made by you before a container could make them as root;
# with --user, the uid:gid Silica runs as so that its state files are yours: your own under
# Docker, and 0:0 under rootless Podman, whose container root is your host user (your uid there
# maps to a subordinate one, which could not write the folder).
# The one source of this rule for the Makefile and scripts/build.sh.
#
# Opt-in, like glove's overlays: the overlay is added only when Layman has written its
# deployment file (the store was generated) for the default store folder, and the Silica image
# was built (`make silica-build`). Nothing changes for someone who did neither.
set -euo pipefail

engine="${CONTAINER_ENGINE:-docker}"
image="${SILICA_IMAGE:-silica:local}"
# The folder docker-compose.yml mounts as Layman's data dir: the overlay mounts from the same one.
dir="$HOME/.local/share/layman/silica"
config="$dir/silica.config.yaml"

if [ "${1:-}" = "--token" ]; then
  mkdir -p "$dir/state"
  if [ ! -s "$dir/token" ]; then
    (umask 077 && openssl rand -hex 24 > "$dir/token")
  fi
  chmod 600 "$dir/token"
  cat "$dir/token"
  exit 0
fi

if [ "${1:-}" = "--user" ]; then
  if [ "$engine" = podman ]; then echo "0:0"; else echo "$(id -u):$(id -g)"; fi
  exit 0
fi

files=""
if [ ! -f "$config" ]; then
  note="silica: no deployment file yet (generate the store in Settings → Extensions → Silica); not started"
elif ! grep -q 'path: "store"' "$config"; then
  note="silica: the store is outside $dir; the container runs only with the default store folder (run Silica natively: make silica-native)"
elif ! "$engine" image inspect "$image" >/dev/null 2>&1; then
  note="silica: no $image image (make silica-build); not started"
else
  files="-f docker-compose.silica.yml"
  note="silica: starting $image beside Layman (store read-only to it)"
fi

if [ "${1:-}" = "--note" ]; then echo "$note"; else echo "$files"; fi
