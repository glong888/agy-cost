#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_DIR="${HOME}/.local/bin"
APP_DIR="$REPO_DIR"
NEED_STAGE=0

if [[ ! -d "$REPO_DIR/.git" ]]; then
  APP_DIR="${XDG_DATA_HOME:-${HOME}/.local/share}/agy-cost/app"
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
echo "  2. 在顶部「同步到爱之家」卡片粘贴网站生成的 aiw_sq_... 密钥即可每 5 分钟自动同步（验证通过后自动清理旧定时任务）"
echo ""
echo "可选命令行:"
echo "  agy-cost --cycle                                         # 本轮周刷新用量"
echo "  agy-cost --setup-upload --server https://ai.ximulong.cn  # 命令行配对"
echo "  agy-cost --install-schedule                              # 注册系统级定时任务（合租/纯 CLI 选配）"
echo "  agy-cost --update                                        # 从 GitHub 一键升级并同步插件"
