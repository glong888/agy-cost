#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

find_node() {
  local cand
  for cand in \
    "$(command -v node 2>/dev/null || true)" \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node" \
    "/usr/bin/node"; do
    if [[ -n "$cand" && -x "$cand" ]]; then
      if "$cand" -e "import('node:sqlite').then(m => process.exit(m.DatabaseSync ? 0 : 1)).catch(() => process.exit(1))" 2>/dev/null; then
        echo "$cand"
        return 0
      fi
    fi
  done
  return 1
}

NODE_BIN="$(find_node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "错误: 未找到支持 node:sqlite 的 Node.js (>= 22.13)。" >&2
  echo "请先安装 Node.js 22+ (https://nodejs.org/)，然后再运行本脚本。" >&2
  exit 1
fi

exec "$NODE_BIN" "$SCRIPT_DIR/check.mjs" "$@"
