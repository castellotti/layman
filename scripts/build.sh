#!/usr/bin/env bash
# Rebuild the Layman container image and restart it, then follow its logs.
# Works with either Docker or Podman. Detection mirrors the Makefile: prefer
# Docker when its daemon is actually reachable, fall back to Podman when only a
# daemon-less docker CLI is present (common on Podman-primary hosts), else use
# a docker CLI if one exists so the failure names a real engine. Override with
# CONTAINER_ENGINE=podman.
set -euo pipefail

if [ -z "${CONTAINER_ENGINE:-}" ]; then
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    CONTAINER_ENGINE=docker
  elif command -v podman >/dev/null 2>&1; then
    CONTAINER_ENGINE=podman
  elif command -v docker >/dev/null 2>&1; then
    CONTAINER_ENGINE=docker
  else
    echo "Neither docker nor podman found on PATH." >&2
    exit 1
  fi
fi

cd "$(dirname "${BASH_SOURCE[0]}")/.."

# glove (optional extension): its overlays, only when glove's own folders exist.
# Unquoted on purpose: the `-f` arguments split into words (none contain spaces).
# shellcheck disable=SC2207
# Silica (optional extension): its overlay, only once the store is generated and the image built.
export CONTAINER_ENGINE
COMPOSE_FILES=(-f docker-compose.yml $(scripts/glove-compose.sh) $(scripts/silica-compose.sh))
scripts/glove-compose.sh --note
scripts/silica-compose.sh --note
if [[ " ${COMPOSE_FILES[*]} " == *" docker-compose.silica.yml "* ]]; then
  LAYMAN_SILICA_TOKEN="$(scripts/silica-compose.sh --token)"
  SILICA_USER="$(scripts/silica-compose.sh --user)"
  export LAYMAN_SILICA_TOKEN SILICA_USER
fi

# Both engines accept the same compose/rm/logs verbs.
"$CONTAINER_ENGINE" stop layman layman-silica 2>/dev/null || true
"$CONTAINER_ENGINE" rm layman layman-silica 2>/dev/null || true
"$CONTAINER_ENGINE" compose "${COMPOSE_FILES[@]}" build
LAYMAN_HOST_NAME="${LAYMAN_HOST_NAME:-$(hostname)}" \
  "$CONTAINER_ENGINE" compose "${COMPOSE_FILES[@]}" up -d
"$CONTAINER_ENGINE" logs -f layman
