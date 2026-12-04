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

if not defined NODE_EXE (
  echo 错误: 请先安装 Node.js 22.13 或更高版本: https://nodejs.org/
  pause
  exit /b 1
)

set "SHIM_DIR=%LOCALAPPDATA%\agy-cost\bin"
if not exist "%SHIM_DIR%" mkdir "%SHIM_DIR%"
> "%SHIM_DIR%\agy-cost.cmd" echo @echo off
>> "%SHIM_DIR%\agy-cost.cmd" echo "%NODE_EXE%" "%~dp0cli.mjs" %%*

echo 已写入快捷命令: %SHIM_DIR%\agy-cost.cmd
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$p = [Environment]::GetEnvironmentVariable('Path','User'); if (($p -split ';') -notcontains '%SHIM_DIR%') { [Environment]::SetEnvironmentVariable('Path', ($p.TrimEnd(';') + ';%SHIM_DIR%'), 'User'); Write-Host '已将 %SHIM_DIR% 加入用户 PATH（重开终端后直接可用 agy-cost）。' }"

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
pause
