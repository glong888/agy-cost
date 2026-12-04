# agy-cost

只读的 Antigravity CLI (`agy`) 与桌面端本地用量、等效花费统计及团队额度定时上报工具（核心数据库与计价模块复用自 [WhiteBr1ck/agy-powertools](https://github.com/WhiteBr1ck/agy-powertools)，MIT 协议）。

## 特性

- **与 Powertools 同口径对齐**：默认按公开 API 正式标准价 (`standard`)、`billedAt` 计费完成时间与分模型池 (`gemini` / `claude` / `argon`) 周期起点统计，直接扫描只读 SQLite 对话库（含 WAL 与子代理）。
- **团队额度定时上报**：定时将本机 `5h` / `周` / `今日` 花费（USD）与共享池剩余百分比快照上传至服务端，供网页端按费用比例分摊每位成员的实际套餐消耗（详见 [docs/upload-protocol.md](docs/upload-protocol.md)）。
- **配置与代码彻底隔离**：个人上报 URL、Bearer Token 与成员身份保存在用户本机配置目录（Linux/macOS `~/.config/agy-cost/sync.json`，Windows `%APPDATA%\agy-cost\sync.json`），绝不进入 Git 仓库。
- **通过 GitHub 一键升级与协同推送**：支持 `agy-cost --update` 一键拉取最新代码（若工作区有未提交修改会自动中止提醒，不覆盖本地改动）。

## 环境要求

- **Node.js `>= 22.13`**（需内置 `node:sqlite`）
- **Git**（推荐用 `git clone` 安装，便于一键升级与协同 `push`）

## 安装与日常对账

### Linux / macOS

```bash
git clone https://github.com/glong888/agy-cost.git
cd agy-cost
./install.sh          # 软链到 ~/.local/bin/agy-cost
./check.sh            # 一键打印桌面端/CLI 与 Powertools 核对报告
```

### Windows

1. 安装 [Node.js 22+](https://nodejs.org/) 与 Git。
2. 克隆或下载仓库后：
   - 双击 `check-win.bat`：直接查看本机桌面端对账单。
   - 双击 `install-win.bat`：注册全局 `agy-cost` 命令并加入用户 `PATH`。

### 常用查询命令

```bash
agy-cost                     # 最近 5 小时 + 今天总计
agy-cost --both --sessions   # 同时统计 CLI 与桌面端并拆分子会话
agy-cost --from "12-01 14:04"
```

## 团队定时上传配置（原生适配 AI Workbench）

每位共用套餐的成员登录网站后，进入 **「账户与用量 → 共享额度」** 生成**自己的**个人上传密钥（`aiw_sq_...`，互不共用），再在本机执行以下 3 步：

1. 配置上传目标（默认自动识别 AI Workbench 站点根地址并补全 `/api/shared-quota/report`，密钥输入不回显，配置保存在用户目录，不污染仓库）：

```bash
# 公网 HTTPS 域名（推荐）
agy-cost --setup-upload --server https://你的站点域名

# 或备案前使用本机 SSH 隧道
agy-cost --setup-upload --server http://127.0.0.1:13100
```

2. 联调预览与首次上报：

```bash
agy-cost --upload --dry-run   # 预览 15 分钟分桶与总池剩余 % JSON，不发网络请求
agy-cost --upload             # 立即上传一次（自动回溯补传最近 8 天）
agy-cost --upload --force     # 忽略 60 秒防连点，强制立即上传
```

3. 开启每 5 分钟后台静默定时上报（断网或隧道关闭时自动静默跳过，连通后自动补传最近 8 天记录）：

```bash
agy-cost --install-schedule   # Linux: systemd --user | macOS: launchd | Windows: 隐藏 PowerShell 计划任务
agy-cost --schedule-status    # 查看配置、最近上传状态与定时器状态
agy-cost --uninstall-schedule # 卸载定时器
```

4. 后续从 SSH 隧道切换为公网 HTTPS 域名（保留原密钥与定时任务，无需重配）：

```bash
agy-cost --set-server https://你的新域名
agy-cost --upload
```

> 如需对接其他自定义团队看板，可传 `--protocol generic --server https://.../api/team-quota/antigravity --member 你的名字`（详见 [docs/upload-protocol.md](docs/upload-protocol.md)）。

## GitHub 升级与多人协同推送

- **升级到最新版**（保留本地 `sync.json` 配置）：

```bash
agy-cost --update
# 若用桌面解压包脚本：./check.sh --update 或 Windows CMD 中执行 check-win.bat --update
```

- **另一位成员如何把他的修改也推回仓库**：
  1. 仓库管理员在 GitHub `Settings -> Collaborators` 添加对方账号（或由对方 Fork 后提 Pull Request）。
  2. 对方本地使用 `git clone https://github.com/glong888/agy-cost.git` 安装。
  3. 修改完代码并运行 `npm test` 通过后提交推送：
     ```bash
     git add -A
     git commit -m "你的修改说明"
     git pull --rebase origin main
     git push origin main
     ```

## 运行测试

```bash
npm test
```

## License

MIT（详见 [LICENSE](LICENSE)）。
