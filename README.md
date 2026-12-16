# agy-cost

只读的 Antigravity CLI (`agy`) 与桌面端本地用量、等效花费统计、**Antigravity 原生侧栏 UI 插件**及团队额度定时上报工具（核心数据库与计价模块复用自 [WhiteBr1ck/agy-powertools](https://github.com/WhiteBr1ck/agy-powertools)，MIT 协议）。

## 特性

- **1.4.0 官方额度采集**：同步时调用已登录的 `agy usage --json`（CLI 1.5.22+），无需安装 PowerTools 或自定义状态栏。只上报实际返回的百分比窗口。官方只提供周额度时，5 小时显示为未返回。
- **原生 Antigravity 桌面端 UI 插件**：免 `npm install`，一键安装到 `~/.gemini/config/plugins/agy-cost`，直接在 Antigravity 左侧栏「费用对账」或右侧面板中查看花费明细、会话列表与两人账单分摊。
- **严格按真实刷新时间起算（拒绝周一 00:00）**：自动对齐各模型池（`gemini` / `claude` / `argon`）的周刷新与 5 小时刷新时间，支持同时读取桌面端 Powertools 快照与 CLI 状态栏快照；即使关闭或卸载 Powertools，也会根据本地缓存的刷新锚点按 7 天自动续推，并支持按「下次刷新时间 / 倒计时 / 本轮起始」手动校准。
- **官方手动重置（Official Manual Reset）完整支持**：自动识别刷新时间提前迁移与周期内配额跃升（>= 25%），并支持在插件 UI 或命令行登记官方临时手动重置（可选保持原刷新时刻、自重置起顺延 7 天或指定新刷新时间），同时自动归档「当前分段 / 重置前本轮 / 合并完整原周」供按整周或按重置后灵活分摊。
- **与 Powertools 同口径对齐**：默认按公开 API 正式标准价 (`standard`)、`billedAt` 计费完成时间与分模型池周期起点统计，直接只读扫描 SQLite 对话库（含 WAL 与子代理）。
- **团队额度定时上报（插件内置零黑框 + 系统无窗选配）**：直接在 Antigravity 左侧「费用对账」顶部的「同步到爱之家」卡片中粘贴 `aiw_sq_...` 个人上传密钥即可开启插件进程内每 5 分钟静默上报（零黑框、多窗口去重、离线下次自动补传最近 8 天），并保留三层无窗系统计划任务选配（详见 [docs/upload-protocol.md](docs/upload-protocol.md)）。
- **配置与代码彻底隔离**：个人上报 URL、Bearer Token（Windows 自动使用系统 DPAPI 加密 + 私有目录 ACL）与成员身份保存在用户本机配置目录（Linux/macOS `~/.config/agy-cost/sync.json`，Windows `%APPDATA%\agy-cost\sync.json`），刷新校准与官方重置记录保存在 `~/.gemini/antigravity/plugin_data/agy-cost/prefs.json`，绝不进入 Git 仓库。
- **通过 GitHub 一键升级与协同推送**：支持 `agy-cost --update` 一键拉取最新代码，并在已安装桌面端插件时自动同步插件文件（工作区有未提交修改会自动中止提醒，不覆盖本地改动）。

## 环境要求

- **Node.js `>= 22.13`**（需内置 `node:sqlite`；Windows 桌面端脚本也会自动兜底 Antigravity 内置的 `agy-node.cmd`）
- **Git**（推荐用 `git clone` 安装，便于一键升级与协同 `push`）

## 安装与日常对账

### Linux / macOS

```bash
git clone https://github.com/glong888/agy-cost.git
cd agy-cost
./install.sh            # 软链到 ~/.local/bin/agy-cost
./install.sh --plugin   # 同时安装 Antigravity 桌面端 UI 插件
./check.sh              # 一键打印桌面端/CLI 核对报告
```

### Windows（桌面端推荐）

1. 克隆或解压本站下载的插件包后，双击 `install-win.bat`：
   - 自动检测系统 Node.js 22.13+ 或兜底 Antigravity 内置 `agy-node.cmd`，并将运行时写入插件 `mcp_config.json`；
   - 自动把解压包部署到固定目录 `%LOCALAPPDATA%\agy-cost\app`（安装完成后可放心删除下载包），注册全局命令并**安装 / 同步 Antigravity「费用对账」插件**。
2. 打开或重启 Antigravity，在左侧栏点击 **「费用对账」**（或右侧面板点 **`+` -> 「费用对账」**）。
3. 在面板顶部的 **「同步到爱之家」** 卡片中粘贴网站生成的 `aiw_sq_...` 个人密钥，点击 **「验证并开启每 5 分钟自动同步」**。先确认 CLI 和桌面端登录同一套餐。账号不同时只选对应来源。仅桌面端模式读取 PowerTools 当前账号快照。缺少有效快照时仍可上报用量。

### 额度诊断与迁移

- 先执行 `agy usage --json` 核对官方窗口，再运行 `agy-cost --upload --force` 或点「采集并同步」。用 `agy-cost --schedule-status` 查看用量、各窗口的来源、采集时间和网站回执。`--upload --dry-run` 只预览本地数据，不触发在线查询。
- 查询超时或找不到 CLI 时，按所选来源回退到 PowerTools 或状态栏缓存。可通过 `AGY_COST_AGY_BIN` 指定 agy 可执行文件绝对路径，或设 `AGY_COST_CLI_USAGE=0` 关闭主动查询。`AGY_COST_QUOTA_STATE` 指定可信的状态栏 JSON 文件并关闭主动查询，不能直接填入官方命令的原始输出。设置变量后重新安装计划任务并重启插件。
- 若只有终端能查询，检查后台进程的网络环境。安装插件或定时任务时会保留 `HTTPS_PROXY` 指向的无认证本机代理地址，仅供 `agy usage` 在缺少该变量时使用。更换本机代理端口后请重新安装相应入口。
- 关闭自动同步会同时暂停新版插件和新版系统任务。面板手动同步仍可用。安装旧版任务的用户请运行 `agy-cost --install-schedule` 更新任务路径。仅在网站确认两个 Gemini 窗口生效，或至少间隔一分钟的两次官方查询都只返回有效周额度且获网站确认后，才清理同站旧任务。离线回溯只补用量。

### 常用查询命令

```bash
agy-cost --cycle                      # 本轮周刷新用量（按真实刷新时间与官方重置起算）
agy-cost --5h-cycle                   # 本轮 5 小时刷新用量
agy-cost --prev-cycle                 # 上一周刷新周期 / 官方重置前分段
agy-cost                              # 本轮 5h + 今天总计
agy-cost --both --sessions            # 同时统计 CLI 与桌面端并拆分子会话
agy-cost --from "12-01 14:04"         # 自定义精确起止时间
agy-cost --cycle --reset-at "2026-12-02 15:00"  # 临时按指定官方重置时刻起算
agy-cost --install-plugin             # 安装或手动同步 Antigravity 桌面端 UI 插件
npm run query                         # 启动交互式对账与两人分摊菜单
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
agy-cost --set-server https://你的新域名 --keep-token
agy-cost --upload
```

> 如需对接其他自定义团队看板，可传 `--protocol generic --server https://.../api/team-quota/antigravity --member 你的名字`（详见 [docs/upload-protocol.md](docs/upload-protocol.md)）。

## GitHub 升级与多人协同推送

- **升级到最新版**（保留本地 `sync.json` 与 `prefs.json`，并自动同步桌面端插件）：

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

## 插件二次开发（可选）

普通用户安装插件无需运行 `npm install`（仓库已包含预构建的 `plugin/server/mcp-server.mjs` 与 `plugin/ui/app.html`）。如需修改插件 UI 或 MCP 包装层：

```bash
cd plugin/src
npm install
node build.mjs
cd ../..
node install-plugin.mjs
```

## 运行测试

```bash
npm test
```

## License

MIT（详见 [LICENSE](LICENSE)）。
