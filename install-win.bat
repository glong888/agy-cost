@echo off
setlocal
chcp 65001 >nul

set "NODE_EXE="
where node >nul 2>nul
if %errorlevel%==0 (
  for /f "delims=" %%i in ('where node') do (
    if not defined NODE_EXE set "NODE_EXE=%%i"
  )
)
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE_EXE if exist "%APPDATA%\Antigravity\bin\agy-node.cmd" set "NODE_EXE=%APPDATA%\Antigravity\bin\agy-node.cmd"

if not defined NODE_EXE goto :no_node

call "%NODE_EXE%" --no-warnings=ExperimentalWarning -e "import('node:sqlite').then(m => process.exit(m.DatabaseSync ? 0 : 1)).catch(() => process.exit(1))" >nul 2>nul
if %errorlevel%==0 goto :node_ok
if not exist "%APPDATA%\Antigravity\bin\agy-node.cmd" goto :bad_node

set "NODE_EXE=%APPDATA%\Antigravity\bin\agy-node.cmd"
call "%NODE_EXE%" --no-warnings=ExperimentalWarning -e "import('node:sqlite').then(m => process.exit(m.DatabaseSync ? 0 : 1)).catch(() => process.exit(1))" >nul 2>nul
if not %errorlevel%==0 goto :bad_node

:node_ok
set "SHIM_DIR=%LOCALAPPDATA%\agy-cost\bin"
if not exist "%SHIM_DIR%" mkdir "%SHIM_DIR%"

> "%SHIM_DIR%\agy-cost.cmd" echo @echo off
>> "%SHIM_DIR%\agy-cost.cmd" echo setlocal
>> "%SHIM_DIR%\agy-cost.cmd" echo if not defined AGY_COST_DEFAULT_SOURCE set "AGY_COST_DEFAULT_SOURCE=desktop"
>> "%SHIM_DIR%\agy-cost.cmd" echo call "%NODE_EXE%" --no-warnings=ExperimentalWarning "%~dp0cli.mjs" %%*

> "%SHIM_DIR%\agy-cost-check.cmd" echo @echo off
>> "%SHIM_DIR%\agy-cost-check.cmd" echo call "%NODE_EXE%" --no-warnings=ExperimentalWarning "%~dp0check.mjs" %%*

> "%SHIM_DIR%\agy-cost-query.cmd" echo @echo off
>> "%SHIM_DIR%\agy-cost-query.cmd" echo call "%NODE_EXE%" --no-warnings=ExperimentalWarning "%~dp0interactive.mjs" %%*

echo 已写入快捷命令:
echo   - %SHIM_DIR%\agy-cost.cmd
echo   - %SHIM_DIR%\agy-cost-check.cmd
echo   - %SHIM_DIR%\agy-cost-query.cmd

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$p = [Environment]::GetEnvironmentVariable('Path','User'); if (($p -split ';') -notcontains '%SHIM_DIR%') { [Environment]::SetEnvironmentVariable('Path', ($p.TrimEnd(';') + ';%SHIM_DIR%'), 'User'); Write-Host '已将 %SHIM_DIR% 加入用户 PATH（重开终端后直接可用 agy-cost）。' }"

echo.
echo 正在安装 / 同步 Antigravity 桌面端「费用对账」插件...
call "%NODE_EXE%" --no-warnings=ExperimentalWarning "%~dp0install-plugin.mjs"

echo.
echo 下一步（在 CMD / PowerShell 中执行）:
echo   1. 配对站点（交互隐藏粘贴网页端生成的 aiw_sq_... 个人密钥）:
echo      "%SHIM_DIR%\agy-cost.cmd" --setup-upload --server https://你的站点域名
echo   2. 预览与首次上报:
echo      "%SHIM_DIR%\agy-cost.cmd" --upload --dry-run
echo      "%SHIM_DIR%\agy-cost.cmd" --upload
echo   3. 开启每 5 分钟后台静默同步 / 后续一键升级:
echo      "%SHIM_DIR%\agy-cost.cmd" --install-schedule
echo      "%SHIM_DIR%\agy-cost.cmd" --update
echo.
echo 常用本地对账命令:
echo   agy-cost --cycle
echo   agy-cost-query
echo.
if /i not "%~1"=="--no-pause" pause
exit /b 0

:no_node
echo 错误: 未检测到 Node.js 或 Antigravity 内置 agy-node。请先安装 Node.js 22.13 或更高版本:
echo   https://nodejs.org/
if /i not "%~1"=="--no-pause" pause
exit /b 1

:bad_node
echo 当前 Node.js 版本过低，不支持内置 node:sqlite:
call "%NODE_EXE%" -v
echo 请升级到 Node.js 22.13 或更高版本: https://nodejs.org/
if /i not "%~1"=="--no-pause" pause
exit /b 1
