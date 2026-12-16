@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul

set "PS_EXE=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
set "NODE_EXE="
set "NODE_IS_CMD=0"

rem 1. Prefer well-known trusted Node.js install locations (never implicit CWD)
call :try_node "%ProgramFiles%\nodejs\node.exe" 0
if defined NODE_EXE goto :node_ok
call :try_node "%LOCALAPPDATA%\Programs\nodejs\node.exe" 0
if defined NODE_EXE goto :node_ok

rem 2. Check explicit absolute directories from PATH, strictly excluding relative entries & CWD
if exist "%PS_EXE%" (
  for /f "usebackq delims=" %%i in (`"%PS_EXE%" -NoLogo -NoProfile -NonInteractive -Command "$cwd = [IO.Path]::GetFullPath((Get-Location).Path); $cwdNorm = if ($cwd.Length -gt 3) { $cwd.TrimEnd('\') } else { $cwd }; $seen = @{}; foreach ($raw in (($env:PATH -split ';'))) { $d = $raw.Trim().Trim([char]34); if ($d -notmatch '^([A-Za-z]:\\|\\\\)') { continue }; try { $full = [IO.Path]::GetFullPath($d) } catch { continue }; $norm = if ($full.Length -gt 3) { $full.TrimEnd('\') } else { $full }; if ($norm -ieq $cwdNorm) { continue }; $cand = Join-Path $full 'node.exe'; if (-not $seen.ContainsKey($cand.ToLowerInvariant()) -and (Test-Path -LiteralPath $cand -PathType Leaf)) { $seen[$cand.ToLowerInvariant()] = $true; [Console]::Out.WriteLine($cand) } }"`) do (
    if not defined NODE_EXE call :try_node "%%~i" 0
  )
)
if defined NODE_EXE goto :node_ok

rem 3. Fallback to Antigravity built-in agy-node runtime
call :try_node "%APPDATA%\Antigravity\bin\agy-node.cmd" 1
if defined NODE_EXE goto :node_ok
call :try_node "%LOCALAPPDATA%\Programs\Antigravity\resources\app\bin\agy-node.cmd" 1
if defined NODE_EXE goto :node_ok

goto :no_node

:try_node
set "CAND=%~1"
set "CAND_CMD=%~2"
if not exist "%CAND%" exit /b 1
if "%CAND_CMD%"=="1" (
  call "%CAND%" --no-warnings=ExperimentalWarning -e "import('node:sqlite').then(m => process.exit(m.DatabaseSync ? 0 : 1)).catch(() => process.exit(1))" >nul 2>nul
) else (
  "%CAND%" --no-warnings=ExperimentalWarning -e "import('node:sqlite').then(m => process.exit(m.DatabaseSync ? 0 : 1)).catch(() => process.exit(1))" >nul 2>nul
)
if errorlevel 1 exit /b 1
set "NODE_EXE=%CAND%"
set "NODE_IS_CMD=%CAND_CMD%"
exit /b 0

:node_ok
set "SHIM_DIR=%LOCALAPPDATA%\agy-cost\bin"
if not exist "%SHIM_DIR%" mkdir "%SHIM_DIR%"
if errorlevel 1 goto :shim_failed

set "STAGE_ARG="
if exist "%~dp0.git" (
  set "APP_DIR=%~dp0"
) else (
  set "APP_DIR=%LOCALAPPDATA%\agy-cost\app"
  set "STAGE_ARG=1"
)
if "%APP_DIR:~-1%"=="\" set "APP_DIR=%APP_DIR:~0,-1%"

echo 正在安装 / 同步 Antigravity 桌面端「费用对账」插件...
if defined STAGE_ARG (
  if "%NODE_IS_CMD%"=="1" (
    call "%NODE_EXE%" --no-warnings=ExperimentalWarning "%~dp0install-plugin.mjs" --stage-app "%APP_DIR%"
  ) else (
    "%NODE_EXE%" --no-warnings=ExperimentalWarning "%~dp0install-plugin.mjs" --stage-app "%APP_DIR%"
  )
) else (
  if "%NODE_IS_CMD%"=="1" (
    call "%NODE_EXE%" --no-warnings=ExperimentalWarning "%~dp0install-plugin.mjs"
  ) else (
    "%NODE_EXE%" --no-warnings=ExperimentalWarning "%~dp0install-plugin.mjs"
  )
)
if errorlevel 1 goto :plugin_failed

set "INV_PREFIX="
if "%NODE_IS_CMD%"=="1" set "INV_PREFIX=call "

(
  echo @echo off
  echo setlocal
  echo if not defined AGY_COST_DEFAULT_SOURCE set "AGY_COST_DEFAULT_SOURCE=desktop"
  echo %INV_PREFIX%"%NODE_EXE%" --no-warnings=ExperimentalWarning "%APP_DIR%\cli.mjs" %%*
) > "%SHIM_DIR%\agy-cost.cmd"
if errorlevel 1 goto :shim_failed

(
  echo @echo off
  echo %INV_PREFIX%"%NODE_EXE%" --no-warnings=ExperimentalWarning "%APP_DIR%\check.mjs" %%*
) > "%SHIM_DIR%\agy-cost-check.cmd"
if errorlevel 1 goto :shim_failed

(
  echo @echo off
  echo %INV_PREFIX%"%NODE_EXE%" --no-warnings=ExperimentalWarning "%APP_DIR%\interactive.mjs" %%*
) > "%SHIM_DIR%\agy-cost-query.cmd"
if errorlevel 1 goto :shim_failed

echo 已写入快捷命令:
echo   - "%SHIM_DIR%\agy-cost.cmd"
echo   - "%SHIM_DIR%\agy-cost-check.cmd"
echo   - "%SHIM_DIR%\agy-cost-query.cmd"

set "AGY_SHIM_DIR=%SHIM_DIR%"
"%PS_EXE%" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference = 'Stop'; $shim = $env:AGY_SHIM_DIR; $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true); try { $raw = $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); if ($null -eq $raw) { $raw = '' }; $kind = try { $key.GetValueKind('Path') } catch { [Microsoft.Win32.RegistryValueKind]::ExpandString }; $parts = @([string]$raw -split ';' | Where-Object { $_ -ne '' }); $expParts = @($parts | ForEach-Object { [Environment]::ExpandEnvironmentVariables($_).TrimEnd('\') }); if (($parts -notcontains $shim) -and ($expParts -notcontains $shim.TrimEnd('\'))) { $next = if ($parts.Count -gt 0) { ($parts -join ';') + ';' + $shim } else { $shim }; $key.SetValue('Path', $next, $kind); Add-Type -Namespace Win32 -Name NativeMethods -MemberDefinition '[DllImport(\"user32.dll\", SetLastError=true, CharSet=CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);' -ErrorAction SilentlyContinue; $out = [UIntPtr]::Zero; try { [void][Win32.NativeMethods]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 2, 1000, [ref]$out) } catch { }; Write-Host ('已将 ' + $shim + ' 加入用户 PATH（重开终端后直接可用 agy-cost）。') } } finally { if ($key) { $key.Dispose() } }"
if errorlevel 1 goto :path_failed

echo.
echo ===================================================================
echo  安装完成！只需 2 步完成爱之家 Gemini 额度自动同步（全程零黑框）:
echo   1. 打开或重启 Antigravity，点击左侧栏「费用对账」（或右侧 + -^> 费用对账）。
echo   2. 在面板顶部「同步到爱之家」粘贴网站生成的 aiw_sq_... 个人密钥，
echo      点击「验证并开启每 5 分钟自动同步」。登录同一账号的 agy CLI 1.5.22+ 后可直接查询额度。
echo ===================================================================
echo.
echo 可选（仅多人合租、希望关闭 Antigravity 后仍继续定时同步时运行）:
echo   "%SHIM_DIR%\agy-cost.cmd" --install-schedule
echo.
if /i not "%~1"=="--no-pause" pause
exit /b 0

:plugin_failed
echo 错误: 安装 Antigravity 插件失败，请查看上方报错信息。
if /i not "%~1"=="--no-pause" pause
exit /b 1

:shim_failed
echo 错误: 写入快捷命令失败，请检查目录写权限: "%SHIM_DIR%"
if /i not "%~1"=="--no-pause" pause
exit /b 1

:path_failed
echo 错误: 更新用户 PATH 环境变量失败，但插件文件已安装完成。
if /i not "%~1"=="--no-pause" pause
exit /b 1

:no_node
echo 错误: 未检测到支持 node:sqlite 的 Node.js (22.13+) 或 Antigravity 内置 agy-node。
echo 请先安装 Antigravity 桌面端或 Node.js 22.13+: https://nodejs.org/
if /i not "%~1"=="--no-pause" pause
exit /b 1
