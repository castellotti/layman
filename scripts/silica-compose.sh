#!/usr/bin/env bash
# The Silica compose overlay to add, as `-f` arguments on stdout; with --note, a one-line
# description instead; with --token, the token Layman and Silica share (created once, mode 0600).
# The one source of this rule for the Makefile and scripts/build.sh.
#
# Opt-in, like glove's overlays: the overlay is added only when Layman has written its
# deployment file (the store was generated) for a store inside its silica folder, and the Silica
# image was built (`make silica-build`). Nothing changes for someone who did neither.
#
# Ownership: Layman's container writes the silica folder (as root under rootful Docker, as you
# under rootless engines and Docker Desktop), and the overlay runs Silica as the same user, so
# this script writes nothing in it. The token lives beside it, in Layman's data dir, which the
# Makefile creates as you.
set -euo pipefail

engine="${CONTAINER_ENGINE:-docker}"
image="${SILICA_IMAGE:-silica:local}"
# The folder docker-compose.yml mounts as Layman's data dir: the overlay mounts from the same one.
data="$HOME/.local/share/layman"
dir="$data/silica"
config="$dir/silica.config.yaml"
token="$data/silica.token"

if [ "${1:-}" = "--token" ]; then
  if [ ! -s "$token" ]; then
    if ! (umask 077 && openssl rand -hex 24 > "$token.tmp" && mv "$token.tmp" "$token"); then
      echo "silica: could not create $token (is $data yours and writable?)" >&2
      exit 1
    fi
  fi
  chmod 600 "$token"
  cat "$token"
  exit 0
fi

files=""
if [ ! -f "$config" ]; then
  note="silica: no deployment file yet (generate the store in Settings → Extensions → Silica); not started"
elif grep -q 'path: "/' "$config"; then
  note="silica: the store is outside $dir; the container sees only that folder (run Silica natively: make silica-native)"
elif ! "$engine" image inspect "$image" >/dev/null 2>&1; then
  note="silica: no $image image (make silica-build); not started"
else
  files="-f docker-compose.silica.yml"
  note="silica: starting $image beside Layman (store read-only to it)"
fi

if [ "${1:-}" = "--note" ]; then echo "$note"; else echo "$files"; fi
