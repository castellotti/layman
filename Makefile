.PHONY: build dev test typecheck docker-build docker-run docker-stop docker-logs clean start stop update e2e-network styx-godot-build silica-build silica-native

# ── Container engine ──────────────────────────────────────────────────────────
# Layman runs from a container image; either Docker or Podman drives it. Both
# expose the same `build` and `compose` verbs, so a single detected variable
# stands in for whichever one is installed. Docker wins when its daemon is
# actually reachable — a lingering docker CLI with no running daemon (common on
# Podman-primary hosts) falls back to Podman rather than failing at build time.
# Docker is the last-resort default so error messages name a real engine.
# `:=` evaluates the detection once; a command-line override (e.g.
# `make docker-run CONTAINER_ENGINE=podman`) skips it entirely.
CONTAINER_ENGINE := $(shell \
	if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then echo docker; \
	elif command -v podman >/dev/null 2>&1; then echo podman; \
	elif command -v docker >/dev/null 2>&1; then echo docker; \
	else echo docker; fi)
COMPOSE := $(CONTAINER_ENGINE) compose

# ── glove (optional extension) ────────────────────────────────────────────────
# glove's compose overlays, added only when glove's own folders already exist
# (never creating ~/.glove); the rule and its reasons are in scripts/glove-compose.sh.
GLOVE_COMPOSE := $(shell scripts/glove-compose.sh)
GLOVE_NOTE := $(shell scripts/glove-compose.sh --note)

# ── Silica (optional extension) ───────────────────────────────────────────────
# The Silica service beside a containerized Layman, from an image you build from your Silica
# checkout (`make silica-build`); Layman ships none. Its overlay is added only once the store has
# been generated and the image exists; the rule is in scripts/silica-compose.sh, and the token
# Layman and Silica share is made there (`--token`, in <data dir>/silica.token) only by a target
# that starts the overlay.
SILICA_DIR ?= ../silica
SILICA_IMAGE ?= silica:local
export SILICA_IMAGE
# Recursive (`=`), so `make silica-build docker-run` sees the image silica-build just made.
SILICA_COMPOSE = $(shell CONTAINER_ENGINE=$(CONTAINER_ENGINE) scripts/silica-compose.sh)
SILICA_NOTE = $(shell CONTAINER_ENGINE=$(CONTAINER_ENGINE) scripts/silica-compose.sh --note)
# A target that starts the overlay first makes the token (failing the target if it cannot), then
# hands it to compose.
SILICA_TOKEN = $(if $(SILICA_COMPOSE),scripts/silica-compose.sh --token >/dev/null)
SILICA_ENV = $(if $(SILICA_COMPOSE),LAYMAN_SILICA_TOKEN="$$(scripts/silica-compose.sh --token)")

# ── Local development ─────────────────────────────────────────────────────────

install:
	pnpm install

build:
	pnpm build

dev:
	pnpm --parallel -r dev

test:
	pnpm -r test

typecheck:
	pnpm -r typecheck

# Browser checks of the glove network views against a throwaway Layman on :8890 with a fake glove
# home (never the live :8880 or ~/.glove). See e2e/network/README.md.
e2e-network:
	CONTAINER_ENGINE=$(CONTAINER_ENGINE) scripts/netobs-e2e.sh all

# ── Styx: the Matrix (Godot) tab ──────────────────────────────────────────────
# The tab runs a web export of styx-godot that you make; Layman never ships it. This exports its
# "Web (Layman)" preset into Layman's data folder (the default build folder, which a containerized
# Layman can see). Godot must have imported the project once and have the export templates for its
# version: styx-godot's README describes both. Layman's data dir resolves as the server does.
STYX_GODOT ?= ../../jigsaw/styx-godot
GODOT ?= $(or $(wildcard $(HOME)/Applications/Godot_v4.3.app/Contents/MacOS/Godot),$(shell command -v godot 2>/dev/null))
LAYMAN_DATA ?= $(or $(LAYMAN_DATA_DIR),$(if $(XDG_DATA_HOME),$(XDG_DATA_HOME)/layman,$(HOME)/.local/share/layman))
STYX_GODOT_OUT ?= $(LAYMAN_DATA)/styx/godot

styx-godot-build: ## Export styx-godot's "Web (Layman)" preset into Layman's data folder
	@test -x "$(GODOT)" || { echo "Godot not found at $(GODOT); set GODOT=…"; exit 1; }
	@test -f "$(STYX_GODOT)/Godot_Project/export_presets.cfg" || { echo "styx-godot not found at $(STYX_GODOT); set STYX_GODOT=…"; exit 1; }
	@grep -q 'name="Web (Layman)"' "$(STYX_GODOT)/Godot_Project/export_presets.cfg" || { echo "styx-godot has no 'Web (Layman)' preset: update it"; exit 1; }
	mkdir -p "$(STYX_GODOT_OUT)"
	"$(GODOT)" --headless --path "$(STYX_GODOT)/Godot_Project" --export-release "Web (Layman)" "$(abspath $(STYX_GODOT_OUT))/index.html"
	@test -f "$(STYX_GODOT_OUT)/index.wasm" -a -f "$(STYX_GODOT_OUT)/index.pck" || { echo "The export produced no index.wasm/index.pck: check the export templates for this Godot version"; exit 1; }

# ── Silica ────────────────────────────────────────────────────────────────────
# --max-output is MAX_OUTPUT in packages/server/src/knowledge/render.ts (and docker-compose.silica.yml).
SILICA_NATIVE = silica mcp --http --max-output 2000000 --config $(LAYMAN_DATA)/silica/silica.config.yaml

silica-build: ## Build Silica's image from your checkout ($(SILICA_DIR)), for the overlay
	@test -f "$(SILICA_DIR)/Dockerfile" || { echo "No Silica checkout at $(SILICA_DIR) (no Dockerfile): clone https://github.com/castellotti/silica there or set SILICA_DIR=…"; exit 1; }
	$(CONTAINER_ENGINE) build -t $(SILICA_IMAGE) "$(SILICA_DIR)"

silica-native: ## Print the command that runs Silica on this machine, for a native Layman
	@test -f "$(LAYMAN_DATA)/silica/silica.config.yaml" || { echo "No $(LAYMAN_DATA)/silica/silica.config.yaml yet: generate the store in Settings → Extensions → Silica first."; exit 1; }
	@if grep -q 'tokens:' "$(LAYMAN_DATA)/silica/silica.config.yaml"; then \
	  echo "# The file names a token (Layman ran with the container overlay); a native Layman rewrites it without one when it starts. Until then:"; \
	  echo 'LAYMAN_SILICA_TOKEN="$$(cat $(LAYMAN_DATA)/silica.token)" $(SILICA_NATIVE)'; \
	else \
	  echo "$(SILICA_NATIVE)"; \
	fi

clean:
	rm -rf packages/server/dist web-dist node_modules packages/*/node_modules

# ── Quick start (pre-built ghcr.io image) ─────────────────────────────────────

start:
	@mkdir -p "$${HOME}/.local/share/layman"
	$(COMPOSE) -f docker-compose.ghcr.yml pull
	@echo "$(GLOVE_NOTE)"
	@echo "$(SILICA_NOTE)"
	@$(SILICA_TOKEN)
	LAYMAN_HOST_NAME="$${LAYMAN_HOST_NAME:-$$(hostname)}" $(SILICA_ENV) \
	$(COMPOSE) -f docker-compose.ghcr.yml $(GLOVE_COMPOSE) $(SILICA_COMPOSE) up -d --remove-orphans
	@echo ""
	@echo "Layman running at http://localhost:8880"

stop:
	$(COMPOSE) -f docker-compose.ghcr.yml down --remove-orphans
	@echo "Layman stopped."

update:
	@mkdir -p "$${HOME}/.local/share/layman"
	$(COMPOSE) -f docker-compose.ghcr.yml pull
	@echo "$(GLOVE_NOTE)"
	@echo "$(SILICA_NOTE)"
	@$(SILICA_TOKEN)
	LAYMAN_HOST_NAME="$${LAYMAN_HOST_NAME:-$$(hostname)}" $(SILICA_ENV) \
	$(COMPOSE) -f docker-compose.ghcr.yml $(GLOVE_COMPOSE) $(SILICA_COMPOSE) up -d --remove-orphans
	@echo "Layman updated and restarted."

# ── Container image (build from source) ───────────────────────────────────────
# Works with either Docker or Podman via $(CONTAINER_ENGINE) / $(COMPOSE).

docker-build:
	$(CONTAINER_ENGINE) build -t layman .

# Start Layman pointed at the current working directory's .claude folder.
# Override the project dir: make docker-run LAYMAN_PROJECT_DIR=/path/to/project
docker-run: docker-build
	@mkdir -p "$${HOME}/.local/share/layman"
	@echo "$(GLOVE_NOTE)"
	@echo "$(SILICA_NOTE)"
	@$(SILICA_TOKEN)
	LAYMAN_PROJECT_DIR=$(or $(LAYMAN_PROJECT_DIR),$(CURDIR)) \
	LAYMAN_HOST_NAME="$${LAYMAN_HOST_NAME:-$$(hostname)}" $(SILICA_ENV) \
	$(COMPOSE) -f docker-compose.yml $(GLOVE_COMPOSE) $(SILICA_COMPOSE) up -d --remove-orphans
	@echo ""
	@echo "Layman running at http://localhost:8880"
	@echo "Hooks installed in $${LAYMAN_PROJECT_DIR:-.}/.claude/settings.local.json"
	@echo "Run 'make docker-logs' to follow logs, 'make docker-stop' to stop."

docker-stop:
	$(COMPOSE) down --remove-orphans
	@echo "Layman stopped."

docker-logs:
	$(COMPOSE) logs -f

docker-status:
	@$(CONTAINER_ENGINE) ps --filter "name=^layman$$" --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
