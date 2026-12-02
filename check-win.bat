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
call "%NODE_EXE%" --no-warnings=ExperimentalWarning "%~dp0check.mjs" %*
echo.
pause
exit /b %errorlevel%

:no_node
echo 错误: 未检测到 Node.js 或 Antigravity 内置 agy-node。请先安装 Node.js 22.13 或更高版本:
echo   https://nodejs.org/
echo.
pause
exit /b 1

:bad_node
echo 当前 Node.js 版本过低，不支持内置 node:sqlite:
call "%NODE_EXE%" -v
echo 请升级到 Node.js 22.13 或更高版本: https://nodejs.org/
echo.
pause
exit /b 1
