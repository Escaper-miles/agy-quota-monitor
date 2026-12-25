#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET_DIR="${HOME}/.gemini/config/plugins/quota-monitor"

echo "Installing Quota Monitor to: ${TARGET_DIR}"

mkdir -p \
  "${TARGET_DIR}/assets" \
  "${TARGET_DIR}/skills/quota-monitor" \
  "${TARGET_DIR}/sidecars/quota-panel/public"

cp "${REPO_ROOT}/plugin.json" "${TARGET_DIR}/plugin.json"
cp "${REPO_ROOT}/README.md" "${TARGET_DIR}/README.md"
cp "${REPO_ROOT}/assets/logo.svg" "${TARGET_DIR}/assets/logo.svg"
cp "${REPO_ROOT}/skills/quota-monitor/SKILL.md" "${TARGET_DIR}/skills/quota-monitor/SKILL.md"
cp "${REPO_ROOT}/sidecars/quota-panel/sidecar.json" "${TARGET_DIR}/sidecars/quota-panel/sidecar.json"
cp "${REPO_ROOT}/sidecars/quota-panel/server.mjs" "${TARGET_DIR}/sidecars/quota-panel/server.mjs"
cp "${REPO_ROOT}/sidecars/quota-panel/public/"* "${TARGET_DIR}/sidecars/quota-panel/public/"

echo ""
echo "Installed successfully!"
echo "Next steps:"
echo "  1. Restart Antigravity and enable 'Quota Monitor' under Plugins -> Installed."
echo "  2. Open '额度监控' from the right-hand Auxiliary Pane '+' menu."
