#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_DIR="${HOME}/.local/bin"

mkdir -p "$BIN_DIR"
chmod +x "$REPO_DIR/cli.mjs" "$REPO_DIR/check.mjs" "$REPO_DIR/check.sh" "$REPO_DIR/install.sh"
ln -sfn "$REPO_DIR/cli.mjs" "$BIN_DIR/agy-cost"

echo "已安装命令链接: $BIN_DIR/agy-cost -> $REPO_DIR/cli.mjs"
if ! command -v agy-cost >/dev/null 2>&1; then
  echo "提示: 请确认 $BIN_DIR 已加入 PATH（例如 export PATH=\"\$HOME/.local/bin:\$PATH\"）。"
fi
echo "常用命令:"
echo "  agy-cost --help"
echo "  agy-cost --setup-upload --server <URL> --member <你的名字>"
echo "  agy-cost --update"
