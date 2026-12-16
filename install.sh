#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_DIR="${HOME}/.local/bin"
APP_DIR="$REPO_DIR"
NEED_STAGE=0

if [[ ! -e "$REPO_DIR/.git" ]]; then
  DATA_DIR="${XDG_DATA_HOME:-${HOME}/.local/share}"
  APP_DIR="$DATA_DIR/agy-cost/app"
  # Older CLI installs linked the data root directly to a development checkout.
  if [[ -L "$DATA_DIR/agy-cost" ]]; then
    APP_DIR="$DATA_DIR/agy-cost-runtime/app"
  fi
  NEED_STAGE=1
fi

mkdir -p "$BIN_DIR"
chmod +x "$REPO_DIR/cli.mjs" "$REPO_DIR/check.mjs" "$REPO_DIR/interactive.mjs" "$REPO_DIR/install-plugin.mjs" "$REPO_DIR/check.sh" "$REPO_DIR/install.sh"

if [[ "${1:-}" != "--no-plugin" ]]; then
  if [[ "$NEED_STAGE" -eq 1 ]]; then
    node --no-warnings=ExperimentalWarning "$REPO_DIR/install-plugin.mjs" --stage-app "$APP_DIR"
  else
    node --no-warnings=ExperimentalWarning "$REPO_DIR/install-plugin.mjs"
  fi
elif [[ "$NEED_STAGE" -eq 1 ]]; then
  node --no-warnings=ExperimentalWarning "$REPO_DIR/install-plugin.mjs" --stage-app "$APP_DIR" --stage-only
fi

chmod +x "$APP_DIR/cli.mjs" "$APP_DIR/check.mjs" "$APP_DIR/interactive.mjs" "$APP_DIR/install-plugin.mjs" "$APP_DIR/check.sh" "$APP_DIR/install.sh" 2>/dev/null || true
ln -sfn "$APP_DIR/cli.mjs" "$BIN_DIR/agy-cost"

echo "已安装命令链接: $BIN_DIR/agy-cost -> $APP_DIR/cli.mjs"

if ! command -v agy-cost >/dev/null 2>&1; then
  echo "提示: 请确认 $BIN_DIR 已加入 PATH（例如 export PATH=\"\$HOME/.local/bin:\$PATH\"）。"
fi
echo ""
echo "下一步（推荐 · 零黑框界面配对）:"
echo "  1. 打开或重启 Antigravity，在左侧栏点击「费用对账」"
echo "  2. 登录同一账号的 agy 1.5.22+，在「同步到爱之家」粘贴个人密钥。可运行 agy usage --json 核对官方额度。"
echo ""
echo "可选命令行:"
echo "  agy-cost --cycle                                         # 本轮周刷新用量"
echo "  agy-cost --setup-upload --server https://ai.ximulong.cn  # 命令行配对"
echo "  agy-cost --install-schedule                              # 注册系统级定时任务（合租/纯 CLI 选配）"
echo "  agy-cost --update                                        # 从 GitHub 一键升级并同步插件"
