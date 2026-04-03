#!/bin/bash
#
# hermes-claude-code installer
#
# Usage:
#   ./install.sh              — Install both MCP server + Hermes plugin
#   ./install.sh mcp          — Install MCP server only
#   ./install.sh plugin       — Install Hermes plugin only
#

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HERMES_HOME="${HERMES_HOME:-$HOME/.hermes}"
HERMES_PLUGINS_DIR="$HERMES_HOME/plugins"

GREEN='\033[0;32m'
BLUE='\033[0;34m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

info() { echo -e "${BLUE}[info]${NC} $1"; }
ok() { echo -e "${GREEN}[ok]${NC} $1"; }
warn() { echo -e "${YELLOW}[warn]${NC} $1"; }

# Check prerequisites
check_prereqs() {
  if ! command -v claude &>/dev/null; then
    warn "Claude Code CLI ('claude') not found in PATH"
    warn "Install it from: https://claude.ai/download"
    warn "The plugin will still install but won't work until claude is available"
  else
    ok "Claude Code CLI found: $(which claude)"
  fi

  if ! command -v node &>/dev/null; then
    warn "Node.js not found — MCP server requires Node.js 18+"
  fi
}

# Install MCP server (npm install)
install_mcp() {
  info "Installing MCP server dependencies..."
  cd "$SCRIPT_DIR"
  npm install --production
  ok "MCP server ready at: $SCRIPT_DIR/server.mjs"

  echo ""
  info "To register with Hermes, add to ~/.hermes/config.yaml:"
  echo ""
  echo "  mcp_servers:"
  echo "    claude-code:"
  echo "      command: node"
  echo "      args: [$SCRIPT_DIR/server.mjs]"
  echo "      timeout: 660"
  echo ""
  info "To register with Claude Code, add to ~/.claude/mcp.json or settings:"
  echo ""
  echo '  "claude-code": {'
  echo '    "command": "node",'
  echo "    \"args\": [\"$SCRIPT_DIR/server.mjs\"]"
  echo '  }'
}

# Install Hermes plugin (symlink)
install_plugin() {
  info "Installing Hermes plugin..."
  mkdir -p "$HERMES_PLUGINS_DIR"

  PLUGIN_DEST="$HERMES_PLUGINS_DIR/claude-code"

  if [ -e "$PLUGIN_DEST" ]; then
    if [ -L "$PLUGIN_DEST" ]; then
      info "Updating existing symlink..."
      rm "$PLUGIN_DEST"
    else
      warn "$PLUGIN_DEST already exists and is not a symlink. Skipping."
      warn "Remove it manually and re-run to install."
      return 1
    fi
  fi

  ln -s "$SCRIPT_DIR/hermes-plugin" "$PLUGIN_DEST"
  ok "Hermes plugin installed: $PLUGIN_DEST -> $SCRIPT_DIR/hermes-plugin"
  echo ""
  info "Restart Hermes to load the plugin. Tools available:"
  echo "  - claude_code_delegate  (autonomous coding)"
  echo "  - claude_code_research  (read-only exploration)"
  echo "  - claude_code_batch     (parallel tasks)"
}

# Main
echo "=========================================="
echo "  hermes-claude-code installer"
echo "=========================================="
echo ""

check_prereqs
echo ""

MODE="${1:-all}"

case "$MODE" in
  mcp)
    install_mcp
    ;;
  plugin)
    install_plugin
    ;;
  all|*)
    install_mcp
    echo ""
    install_plugin
    ;;
esac

echo ""
ok "Installation complete!"
