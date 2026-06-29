#!/usr/bin/env bash
#
# install.sh: Install the Solana Bundle Forensics skill into a Solana AI Kit
#              (or any Agent Skills) setup.
#
# What it does:
#   1. Resolves a destination ($SOLANA_AI_KIT_DIR, or ./agent-skills-solana-ai).
#   2. Copies the skill/ directory (incl. the runnable scripts/) into it.
#   3. Idempotently appends a route line to the skills registry (SKILLS.md).
#   4. Prints a ready-to-paste MCP tool-definition snippet for inspect_mint_security.
#
# Safe to run multiple times: the registry append is guarded so it never
# duplicates, and existing files are overwritten in place (not appended to).
#
# Usage:
#   bash install.sh                 # install into ./agent-skills-solana-ai
#   SOLANA_AI_KIT_DIR=~/my-kit bash install.sh
#   bash install.sh --dry-run       # print what would happen, change nothing

set -euo pipefail

# ----------------------------------------------------------------------------
# Config
# ----------------------------------------------------------------------------
SKILL_NAME="solana-bundle-forensics"
SKILL_DIRNAME="solana-bundle-forensics-skill"

# Directory this script lives in (POSIX-safe resolution).
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" >/dev/null 2>&1 && pwd)"
SRC_SKILL_DIR="${SCRIPT_DIR}/skill"

DRY_RUN=0
[ "${1:-}" = "--dry-run" ] && DRY_RUN=1

# Destination: env override, else a sibling ./agent-skills-solana-ai
DEST_ROOT="${SOLANA_AI_KIT_DIR:-$(pwd)/agent-skills-solana-ai}"
DEST_SKILL_DIR="${DEST_ROOT}/${SKILL_DIRNAME}"
REGISTRY_FILE="${DEST_ROOT}/SKILLS.md"
ROUTE_MARKER="<!-- skill:${SKILL_NAME} -->"
ROUTE_LINE="- [${SKILL_NAME}](./${SKILL_DIRNAME}/skill/SKILL.md), Detect bundled/sniped Solana token launches via entity-resolution forensics. ${ROUTE_MARKER}"

# ----------------------------------------------------------------------------
# Helpers
# ----------------------------------------------------------------------------
log()  { printf '\033[0;36m[forensics-install]\033[0m %s\n' "$*"; }
ok()   { printf '\033[0;32m[ok]\033[0m %s\n' "$*"; }
warn() { printf '\033[0;33m[warn]\033[0m %s\n' "$*"; }
die()  { printf '\033[0;31m[error]\033[0m %s\n' "$*" >&2; exit 1; }

run() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '   would run: %s\n' "$*"
  else
    eval "$@"
  fi
}

# ----------------------------------------------------------------------------
# Preflight
# ----------------------------------------------------------------------------
log "Installing '${SKILL_NAME}'"
[ -d "$SRC_SKILL_DIR" ] || die "source skill/ directory not found at: ${SRC_SKILL_DIR}"
[ -f "${SRC_SKILL_DIR}/SKILL.md" ] || die "SKILL.md missing in ${SRC_SKILL_DIR}"

log "Source      : ${SRC_SKILL_DIR}"
log "Destination : ${DEST_SKILL_DIR}"
log "Registry    : ${REGISTRY_FILE}"
[ "$DRY_RUN" -eq 1 ] && warn "DRY RUN, no changes will be written."

# ----------------------------------------------------------------------------
# 1 + 2. Create destination and copy the skill
# ----------------------------------------------------------------------------
run "mkdir -p \"${DEST_SKILL_DIR}\""
# copy the whole skill/ tree (markdown + scripts/), preserving structure
run "cp -R \"${SRC_SKILL_DIR}\" \"${DEST_SKILL_DIR}/\""
# prune build artifacts that must never ship in the install (node_modules, etc.)
run "rm -rf \"${DEST_SKILL_DIR}/skill/scripts/node_modules\" \"${DEST_SKILL_DIR}/skill/scripts/dist\""
# copy README alongside if present
[ -f "${SCRIPT_DIR}/README.md" ] && run "cp \"${SCRIPT_DIR}/README.md\" \"${DEST_SKILL_DIR}/README.md\""
ok "Skill files copied."

# ----------------------------------------------------------------------------
# 3. Idempotent registry append
# ----------------------------------------------------------------------------
if [ "$DRY_RUN" -eq 1 ]; then
  printf '   would ensure registry route exists in: %s\n' "$REGISTRY_FILE"
else
  if [ ! -f "$REGISTRY_FILE" ]; then
    {
      printf '# Solana AI Kit, Installed Skills\n\n'
      printf 'Routing index for agent skills. Each entry points to a SKILL.md router.\n\n'
    } > "$REGISTRY_FILE"
    log "Created registry ${REGISTRY_FILE}"
  fi

  if grep -qF "$ROUTE_MARKER" "$REGISTRY_FILE"; then
    ok "Registry already contains the route (idempotent, not duplicated)."
  else
    printf '%s\n' "$ROUTE_LINE" >> "$REGISTRY_FILE"
    ok "Appended route to registry."
  fi
fi

# ----------------------------------------------------------------------------
# 4. MCP tool-definition snippet
# ----------------------------------------------------------------------------
cat <<EOF

------------------------------------------------------------------------------
Installed '${SKILL_NAME}'.

Quick start:
  cd "${DEST_SKILL_DIR}/skill/scripts"
  npm install
  export SOLANA_RPC_URL="https://<your-archival-rpc>"   # Helius/QuickNode free tier
  npm run inspect -- <MINT_ADDRESS>          # single mint -> JSON verdict
  npm run demo                               # find live fresh launches and inspect them

Expose it to coding agents via MCP, add this tool to your MCP server config so
the agent can call it as 'inspect_mint_security':

  {
    "name": "inspect_mint_security",
    "description": "Forensic analysis of a Solana token launch. Returns a ForensicVerdict JSON (CLEAN_LAUNCH / SUSPICIOUS_LAUNCH / MALICIOUS_BUNDLED) with risk score and reasoning.",
    "command": "npx",
    "args": ["tsx", "${DEST_SKILL_DIR}/skill/scripts/inspect_mint.ts"],
    "inputSchema": {
      "type": "object",
      "properties": {
        "mint": { "type": "string", "description": "SPL token mint address to inspect" }
      },
      "required": ["mint"]
    }
  }

(The script reads the mint from argv and emits the verdict as JSON on stdout.
Wrap it however your MCP runtime prefers, e.g. pass {mint} as the final arg.)
------------------------------------------------------------------------------
EOF

ok "Done."
