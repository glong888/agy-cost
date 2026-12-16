param(
  [ValidateSet('install', 'uninstall', 'status', 'cleanup-legacy')]
  [string]$Action = 'install',
  [string]$TaskName = 'AgyCostUpload',
  [string]$SchedulerDir = '',
  [string]$NodeBin = '',
  [string]$CliPath = '',
  [string]$ConfigDir = '',
  [string]$CacheDir = '',
  [string]$AGY_COST_QUOTA_STATE = '',
  [string]$AGY_COST_AGY_BIN = '',
  [string]$AGY_COST_CLI_USAGE = '',
  [string]$AGY_COST_LOCAL_HTTPS_PROXY = '',
  [switch]$ElectronRunAsNode,
  [int]$IntervalMinutes = 5
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Import-WindowsPowerShellSecurityModule {
  if ($PSVersionTable.ContainsKey('PSEdition') -and $PSVersionTable.PSEdition -ne 'Desktop') { return }
  $expectedBase = [IO.Path]::GetFullPath((Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Security')).TrimEnd('\')
  $loaded = @(Get-Module -Name Microsoft.PowerShell.Security -ErrorAction SilentlyContinue)
  foreach ($m in $loaded) {
    if ($m.ModuleBase -and ([IO.Path]::GetFullPath($m.ModuleBase).TrimEnd('\') -ieq $expectedBase)) { return }
  }
  $manifest = Join-Path $expectedBase 'Microsoft.PowerShell.Security.psd1'
  if (Test-Path -LiteralPath $manifest -PathType Leaf) {
    Import-Module -Name $manifest -Global -Force -ErrorAction Stop
  }
}

Import-WindowsPowerShellSecurityModule

function Get-SystemRoot {
  if ($env:SystemRoot) { return $env:SystemRoot }
  if ($env:WINDIR) { return $env:WINDIR }
  return 'C:\Windows'
}

function Get-PowerShellExe { return Join-Path (Get-SystemRoot) 'System32\WindowsPowerShell\v1.0\powershell.exe' }
function Get-ConhostExe { return Join-Path (Get-SystemRoot) 'System32\conhost.exe' }
function Get-WscriptExe { return Join-Path (Get-SystemRoot) 'System32\wscript.exe' }
function Get-IcaclsExe { return Join-Path (Get-SystemRoot) 'System32\icacls.exe' }

function Format-Win32Arg([string]$Arg) {
  if ($null -eq $Arg) { return '""' }
  if ($Arg.Length -gt 0 -and $Arg -notmatch '[\s"]') { return $Arg }
  $sb = [Text.StringBuilder]::new()
  $null = $sb.Append('"')
  $bs = 0
  for ($i = 0; $i -lt $Arg.Length; $i++) {
    $ch = $Arg[$i]
    if ($ch -eq '\') {
      $bs++
    } elseif ($ch -eq '"') {
      if ($bs -gt 0) { $null = $sb.Append('\', $bs * 2); $bs = 0 }
      $null = $sb.Append('\"')
    } else {
      if ($bs -gt 0) { $null = $sb.Append('\', $bs); $bs = 0 }
      $null = $sb.Append($ch)
    }
  }
  if ($bs -gt 0) { $null = $sb.Append('\', $bs * 2) }
  $null = $sb.Append('"')
  return $sb.ToString()
}

function Build-CommandLine([string]$Exe, [string[]]$ArgList) {
  $parts = [System.Collections.Generic.List[string]]::new()
  $parts.Add((Format-Win32Arg $Exe))
  foreach ($a in @($ArgList)) { $parts.Add((Format-Win32Arg ([string]$a))) }
  return ($parts.ToArray() -join ' ')
}

function Escape-JScriptString([string]$Text) {
  if ($null -eq $Text) { return '' }
  return $Text.Replace('\', '\\').Replace('"', '\"').Replace("'", "\'").Replace("`r", '\r').Replace("`n", '\n')
}

function Escape-VBScriptString([string]$Text) {
  if ($null -eq $Text) { return '' }
  return $Text.Replace('"', '""').Replace("`r", '').Replace("`n", '')
}

function ConvertTo-Utf8Base64([string]$Text) {
  return [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$Text))
}

function Write-TextFileAtomic([string]$Path, [string]$Text, [Text.Encoding]$Encoding) {
  $dir = [IO.Path]::GetDirectoryName($Path)
  if ($dir -and -not (Test-Path -LiteralPath $dir -PathType Container)) {
    $null = New-Item -ItemType Directory -Path $dir -Force
  }
  $tmp = "$Path.$([Guid]::NewGuid().ToString('N')).tmp"
  try {
    [IO.File]::WriteAllText($tmp, $Text, $Encoding)
    if ([IO.File]::Exists($Path)) {
      [IO.File]::Replace($tmp, $Path, [System.Management.Automation.Language.NullString]::Value)
    } else {
      [IO.File]::Move($tmp, $Path)
    }
  } finally {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
  }
}

function Get-CurrentUserSid {
  return [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
}

function Assert-TrustedPathAncestors([string]$TargetPath, [bool]$RequireWritableCheckOnLeaf = $false) {
  $full = [IO.Path]::GetFullPath($TargetPath).TrimEnd('\')
  $sid = Get-CurrentUserSid
  if (-not $sid) { throw '无法获取当前 Windows 账户 SID。' }
  $trustedOwnerSids = @(
    $sid,
    'S-1-5-18',                                                      # LocalSystem
    'S-1-5-32-544',                                                  # Administrators
    'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464' # TrustedInstaller
  )
  $trustedWriteSids = @(
    $sid,
    'S-1-5-18',
    'S-1-5-32-544',
    'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464',
    'S-1-3-0'                                                        # Creator Owner
  )
  # Mask covers Delete (0x10000), DeleteSubdirectoriesAndFiles (0x40), WriteDac (0x40000), WriteOwner (0x80000), GenericWrite/All
  $dangerousAncestorMask = 0x100D0040
  # Leaf write mask additionally blocks WriteData/CreateFiles/AppendData/CreateDirectories (0x06) and WriteAttributes/Extended (0x110)
  $dangerousLeafWriteMask = 0x100D0156

  $chain = [System.Collections.Generic.List[string]]::new()
  $cursor = $full
  while ($cursor) {
    $chain.Add($cursor)
    $parent = [IO.Path]::GetDirectoryName($cursor)
    if (-not $parent -or $parent -eq $cursor) { break }
    $cursor = $parent
  }
  $chain.Reverse()

  foreach ($node in $chain) {
    if (-not (Test-Path -LiteralPath $node)) {
      throw "安全校验失败：路径不存在 ($node)"
    }
    $item = Get-Item -LiteralPath $node -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      throw "安全校验失败：路径包含符号链接或挂载点 ($node)"
    }
    $acl = Get-Acl -LiteralPath $node
    $ownerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
    if ($trustedOwnerSids -notcontains $ownerSid) {
      throw "安全校验失败：路径属主不受信任 ($node -> $ownerSid)"
    }
    $isLeaf = ($node -ieq $full)
    $mask = if ($isLeaf -and $RequireWritableCheckOnLeaf) { $dangerousLeafWriteMask } else { $dangerousAncestorMask }
    foreach ($rule in $acl.Access) {
      if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { continue }
      if (-not $isLeaf -and ($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly)) { continue }
      $ruleSid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
      if ($trustedWriteSids -contains $ruleSid) { continue }
      $rights = [int]$rule.FileSystemRights
      if (($rights -band $mask) -ne 0) {
        throw "安全校验失败：路径对非特权主体授予危险权限 ($node -> $ruleSid)"
      }
    }
  }
}

function Assert-TrustedPrivateDir([string]$DirPath) {
  $full = [IO.Path]::GetFullPath($DirPath).TrimEnd('\')
  $sid = Get-CurrentUserSid
  if (-not $sid) { throw '无法获取当前 Windows 账户 SID。' }
  $trustedOwnerSids = @(
    $sid,
    'S-1-5-18',
    'S-1-5-32-544',
    'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
  )
  $trustedWriteSids = @(
    $sid,
    'S-1-5-18',
    'S-1-5-32-544',
    'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464',
    'S-1-3-0'
  )
  $dangerousAncestorMask = 0x100D0040
  # Block non-privileged CreateDirectories/CreateFiles on the immediate parent before creating missing subdirs
  $createChildMask = 0x00000006

  $chain = [System.Collections.Generic.List[string]]::new()
  $cursor = $full
  while ($cursor) {
    $chain.Add($cursor)
    $parent = [IO.Path]::GetDirectoryName($cursor)
    if (-not $parent -or $parent -eq $cursor) { break }
    $cursor = $parent
  }
  $chain.Reverse()

  # Step-by-step validate existing ancestors and create + lock any missing intermediate directories one level at a time
  for ($i = 0; $i -lt $chain.Count; $i++) {
    $node = $chain[$i]
    $nextMissing = ($i + 1 -lt $chain.Count) -and (-not (Test-Path -LiteralPath $chain[$i + 1]))
    if (-not (Test-Path -LiteralPath $node)) {
      $null = New-Item -ItemType Directory -Path $node -Force
      & (Get-IcaclsExe) $node '/inheritance:r' '/grant:r' "*${sid}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "收紧新建目录权限失败 ($node, icacls exit $LASTEXITCODE)" }
    }
    $item = Get-Item -LiteralPath $node -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      throw "安全校验失败：路径包含符号链接或挂载点 ($node)"
    }
    if (-not $item.PSIsContainer) {
      throw "安全校验失败：路径不是目录 ($node)"
    }
    $acl = Get-Acl -LiteralPath $node
    $ownerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
    if ($trustedOwnerSids -notcontains $ownerSid) {
      throw "安全校验失败：目录属主不受信任 ($node -> $ownerSid)"
    }
    $isTarget = ($node -ieq $full)
    foreach ($rule in $acl.Access) {
      if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { continue }
      if (-not $isTarget -and ($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly)) { continue }
      $ruleSid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
      if ($trustedWriteSids -contains $ruleSid) { continue }
      $rights = [int]$rule.FileSystemRights
      if (($rights -band $dangerousAncestorMask) -ne 0) {
        throw "安全校验失败：祖先目录对非特权主体授予危险权限 ($node -> $ruleSid)"
      }
      if ($nextMissing -and (($rights -band $createChildMask) -ne 0)) {
        throw "安全校验失败：父目录允许非特权主体抢先创建子目录 ($node -> $ruleSid)"
      }
    }
  }

  & (Get-IcaclsExe) $full '/inheritance:r' '/grant:r' "*${sid}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "收紧任务目录权限失败 (icacls exit $LASTEXITCODE)" }

  $finalAcl = Get-Acl -LiteralPath $full
  if (-not $finalAcl.AreAccessRulesProtected) {
    throw "安全校验失败：任务目录未关闭 ACL 继承 ($full)"
  }
  $strictAllowed = @($sid, 'S-1-5-18')
  foreach ($rule in $finalAcl.Access) {
    if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { continue }
    $ruleSid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
    if ($strictAllowed -notcontains $ruleSid) {
      throw "安全校验失败：任务目录包含额外允许主体 ($ruleSid)"
    }
  }
}

function Get-ScheduledTaskOrNull($RootFolder, [string]$Name) {
  try {
    return $RootFolder.GetTask("\$Name")
  } catch {
    $ex = $_.Exception
    while ($null -ne $ex) {
      $hresult = $ex.HResult
      if (
        ($ex -is [IO.FileNotFoundException]) -or
        ($ex -is [IO.DirectoryNotFoundException]) -or
        $hresult -eq -2147024894 -or
        $hresult -eq -2147024893
      ) {
        return $null
      }
      $ex = $ex.InnerException
    }
    throw
  }
}

function Invoke-WithLock([string]$Dir, [scriptblock]$Body) {
  Assert-TrustedPrivateDir -DirPath $Dir
  $lockPath = Join-Path $Dir 'task-install.lock'
  $stream = $null
  $deadline = [DateTime]::UtcNow.AddSeconds(15)
  while ($null -eq $stream) {
    try {
      $stream = [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    } catch {
      if ([DateTime]::UtcNow -ge $deadline) { throw "等待任务锁超时: $lockPath" }
      Start-Sleep -Milliseconds 120
    }
  }
  try {
    return & $Body
  } finally {
    if ($null -ne $stream) { try { $stream.Dispose() } catch { } }
  }
}

function Build-UploadRunnerPs1([string]$NodeExe, [string]$CliJs, [string]$CfgDir, [string]$CchDir, [bool]$AsNode) {
  # Base64-encode all paths so PowerShell 5.1 never misparses ASCII/curly quotes or special characters.
  $nodeB64 = ConvertTo-Utf8Base64 $NodeExe
  $cliB64 = ConvertTo-Utf8Base64 $CliJs
  $cfgB64 = ConvertTo-Utf8Base64 $CfgDir
  $cacheB64 = ConvertTo-Utf8Base64 $CchDir
  $lines = [System.Collections.Generic.List[string]]::new()
  $lines.Add('param([string]$SelfTestFile = "", [string]$SelfTestNonce = "")')
  $lines.Add('$ErrorActionPreference = "SilentlyContinue"')
  $lines.Add('if ($SelfTestFile -and $SelfTestNonce) {')
  $lines.Add('  $payload = (@{ ok = $true; nonce = $SelfTestNonce } | ConvertTo-Json -Compress)')
  $lines.Add('  [IO.File]::WriteAllText($SelfTestFile, $payload, [Text.UTF8Encoding]::new($false))')
  $lines.Add('  exit 0')
  $lines.Add('}')
  $lines.Add('$dec = { param([string]$b) [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b)) }')
  $lines.Add('$nodeBin = & $dec "' + $nodeB64 + '"')
  $lines.Add('$cliPath = & $dec "' + $cliB64 + '"')
  if ($CfgDir) { $lines.Add('$env:AGY_COST_CONFIG_DIR = & $dec "' + $cfgB64 + '"') }
  if ($CchDir) { $lines.Add('$env:AGY_COST_CACHE_DIR = & $dec "' + $cacheB64 + '"') }
  foreach ($key in @('AGY_COST_QUOTA_STATE', 'AGY_COST_AGY_BIN', 'AGY_COST_CLI_USAGE', 'AGY_COST_LOCAL_HTTPS_PROXY')) {
    $value = Get-Variable -Name $key -ValueOnly
    if ($value) { $lines.Add('$env:' + $key + ' = & $dec "' + (ConvertTo-Utf8Base64 $value) + '"') }
  }
  if ($AsNode) { $lines.Add('$env:ELECTRON_RUN_AS_NODE = "1"') }
  $lines.Add('& $nodeBin --no-warnings=ExperimentalWarning $cliPath --upload --quiet')
  return ($lines.ToArray() -join "`r`n") + "`r`n"
}

function Build-PsArgs([string]$Ps1Path, [string]$TestFile, [string]$TestNonce) {
  $args = [System.Collections.Generic.List[string]]::new()
  $args.Add('-NoLogo')
  $args.Add('-NoProfile')
  $args.Add('-NonInteractive')
  $args.Add('-WindowStyle')
  $args.Add('Hidden')
  $args.Add('-ExecutionPolicy')
  $args.Add('Bypass')
  $args.Add('-File')
  $args.Add($Ps1Path)
  if ($TestFile -and $TestNonce) {
    $args.Add('-SelfTestFile')
    $args.Add($TestFile)
    $args.Add('-SelfTestNonce')
    $args.Add($TestNonce)
  }
  return $args.ToArray()
}

function New-JScriptWrapper([string]$PsExe, [string[]]$PsArgs) {
  $cmd = Build-CommandLine -Exe $PsExe -ArgList $PsArgs
  $esc = Escape-JScriptString $cmd
  return "var sh = new ActiveXObject('WScript.Shell');`r`nvar code = sh.Run('$esc', 0, true);`r`nWScript.Quit(code);`r`n"
}

function New-VBScriptWrapper([string]$PsExe, [string[]]$PsArgs) {
  $cmd = Build-CommandLine -Exe $PsExe -ArgList $PsArgs
  $esc = Escape-VBScriptString $cmd
  return "Dim sh, code`r`nSet sh = CreateObject(`"WScript.Shell`")`r`ncode = sh.Run(`"$esc`", 0, True)`r`nWScript.Quit code`r`n"
}

function Test-CandidateEngine($Service, $RootFolder, [string]$BaseTaskName, [string]$Engine, [string]$Exe, [string]$Arguments, [string]$TestFile, [string]$TestNonce) {
  $probeTask = "$BaseTaskName-SelfTest-$TestNonce"
  try {
    $td = $Service.NewTask(0)
    $td.RegistrationInfo.Description = "Agy Cost silent engine self-test ($Engine)"
    $td.Principal.LogonType = 3
    $td.Principal.RunLevel = 0
    $td.Settings.Enabled = $true
    $td.Settings.Hidden = $true
    $td.Settings.StartWhenAvailable = $false
    $td.Settings.DisallowStartIfOnBatteries = $false
    $td.Settings.StopIfGoingOnBatteries = $false
    $td.Settings.ExecutionTimeLimit = 'PT1M'
    $td.Settings.MultipleInstances = 2
    $act = $td.Actions.Create(0)
    $act.Path = $Exe
    $act.Arguments = $Arguments
    $reg = $RootFolder.RegisterTaskDefinition($probeTask, $td, 2, $null, $null, 3)
    $null = $reg.Run($null)
    $deadline = [DateTime]::UtcNow.AddSeconds(12)
    while ([DateTime]::UtcNow -lt $deadline) {
      if (Test-Path -LiteralPath $TestFile -PathType Leaf) {
        try {
          $raw = [IO.File]::ReadAllText($TestFile, [Text.Encoding]::UTF8)
          if ($raw) {
            $parsed = $raw | ConvertFrom-Json
            if ($parsed.ok -eq $true -and $parsed.nonce -eq $TestNonce) { return $true }
          }
        } catch { }
      }
      Start-Sleep -Milliseconds 150
    }
    return $false
  } catch {
    return $false
  } finally {
    try { $RootFolder.DeleteTask("\$probeTask", 0) } catch { }
    Remove-Item -LiteralPath $TestFile -Force -ErrorAction SilentlyContinue
  }
}

$service = New-Object -ComObject 'Schedule.Service'
$service.Connect()
$root = $service.GetFolder('\')

if ($Action -eq 'cleanup-legacy') {
  $legacyTask = 'AIWorkbenchAgyQuotaSync'
  $removedTask = $false
  $existing = Get-ScheduledTaskOrNull -RootFolder $root -Name $legacyTask
  if ($null -ne $existing) {
    $root.DeleteTask("\$legacyTask", 0)
    $removedTask = $true
  }
  $legacyDir = if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'AI Workbench\agy-quota-sync' } else { '' }
  if ($legacyDir -and (Test-Path -LiteralPath $legacyDir -PathType Container)) {
    foreach ($f in @('sync-hidden.js', 'sync-hidden.vbs')) {
      $fp = Join-Path $legacyDir $f
      if (Test-Path -LiteralPath $fp -PathType Leaf) {
        Remove-Item -LiteralPath $fp -Force -ErrorAction SilentlyContinue
      }
    }
  }
  [Console]::Out.Write((@{ ok = $true; removed = $removedTask; taskName = $legacyTask } | ConvertTo-Json -Compress))
  exit 0
}

if ($Action -eq 'status') {
  $t = Get-ScheduledTaskOrNull -RootFolder $root -Name $TaskName
  if ($null -eq $t) {
    [Console]::Out.Write((@{ installed = $false; active = $false; taskName = $TaskName; engine = ''; needsUpgrade = $false } | ConvertTo-Json -Compress))
    exit 0
  }
  $engine = 'unknown'
  $needsUpgrade = $false
  try {
    $a0 = $t.Definition.Actions.Item(1)
    $p = [string]$a0.Path
    $ar = [string]$a0.Arguments
    if ($p -match 'conhost\.exe' -and $ar -match '--headless') { $engine = 'conhost-headless' }
    elseif ($p -match 'wscript\.exe' -and $ar -match '\.js') { $engine = 'wscript-jscript' }
    elseif ($p -match 'wscript\.exe' -and $ar -match '\.vbs') { $engine = 'wscript-vbscript' }
    elseif ($p -match 'powershell\.exe') { $engine = 'legacy-powershell'; $needsUpgrade = $true }
    if ($SchedulerDir) {
      $expectedPrefix = [IO.Path]::GetFullPath($SchedulerDir).TrimEnd('\') + '\'
      if ($ar.ToLowerInvariant().IndexOf($expectedPrefix.ToLowerInvariant()) -lt 0) {
        $needsUpgrade = $true
      }
    }
  } catch { }
  [Console]::Out.Write((@{ installed = $true; active = [bool]$t.Enabled; taskName = $TaskName; engine = $engine; needsUpgrade = $needsUpgrade } | ConvertTo-Json -Compress))
  exit 0
}

if (-not $SchedulerDir) { throw 'SchedulerDir 参数不能为空。' }

if ($Action -eq 'uninstall') {
  $res = Invoke-WithLock -Dir $SchedulerDir -Body {
    $removed = $false
    $existing = Get-ScheduledTaskOrNull -RootFolder $root -Name $TaskName
    if ($null -ne $existing) {
      $root.DeleteTask("\$TaskName", 0)
      $removed = $true
    }
    # Confirm task is absent before deleting any launcher files
    $stillThere = Get-ScheduledTaskOrNull -RootFolder $root -Name $TaskName
    if ($null -ne $stillThere) {
      throw "计划任务 $TaskName 未能删除，已保留启动文件。"
    }
    Get-ChildItem -LiteralPath $SchedulerDir -Filter 'upload-*.ps1' -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
    Get-ChildItem -LiteralPath $SchedulerDir -Filter 'upload-*.js' -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
    Get-ChildItem -LiteralPath $SchedulerDir -Filter 'upload-*.vbs' -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
    return @{ ok = $true; removed = $removed; taskName = $TaskName }
  }
  [Console]::Out.Write(($res | ConvertTo-Json -Compress))
  exit 0
}

if ($Action -eq 'install') {
  if (-not $NodeBin -or -not $CliPath) {
    throw 'NodeBin 与 CliPath 参数不能为空。'
  }
  # Validate that both the Node runtime and CLI directory/modules cannot be modified by non-privileged users
  Assert-TrustedPathAncestors -TargetPath $NodeBin -RequireWritableCheckOnLeaf $true
  Assert-TrustedPathAncestors -TargetPath $CliPath -RequireWritableCheckOnLeaf $true
  $cliRootDir = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($CliPath))
  if ($cliRootDir) {
    Assert-TrustedPathAncestors -TargetPath $cliRootDir -RequireWritableCheckOnLeaf $true
    $cliLibDir = Join-Path $cliRootDir 'lib'
    if (Test-Path -LiteralPath $cliLibDir) {
      Assert-TrustedPathAncestors -TargetPath $cliLibDir -RequireWritableCheckOnLeaf $true
    }
  }
  if ($IntervalMinutes -lt 1) { $IntervalMinutes = 5 }
  $res = Invoke-WithLock -Dir $SchedulerDir -Body {
    $psExe = Get-PowerShellExe
    $conhostExe = Get-ConhostExe
    $wscriptExe = Get-WscriptExe
    $runId = [Guid]::NewGuid().ToString('N').Substring(0, 12)
    $newPs1Path = Join-Path $SchedulerDir "upload-$runId.ps1"
    $newJsPath = Join-Path $SchedulerDir "upload-$runId.js"
    $newVbsPath = Join-Path $SchedulerDir "upload-$runId.vbs"
    $createdFiles = [System.Collections.Generic.List[string]]::new()
    $committed = $false

    try {
      $ps1Body = Build-UploadRunnerPs1 -NodeExe $NodeBin -CliJs $CliPath -CfgDir $ConfigDir -CchDir $CacheDir -AsNode ([bool]$ElectronRunAsNode)
      Write-TextFileAtomic -Path $newPs1Path -Text $ps1Body -Encoding ([Text.UTF8Encoding]::new($true))
      $createdFiles.Add($newPs1Path)

      $selected = $null

      # Tier 1: conhost.exe --headless
      if (Test-Path -LiteralPath $conhostExe -PathType Leaf) {
        $nonce = [Guid]::NewGuid().ToString('N').Substring(0, 12)
        $tf = Join-Path $SchedulerDir "selftest-$nonce.json"
        $testArgs = Build-PsArgs -Ps1Path $newPs1Path -TestFile $tf -TestNonce $nonce
        $probeArgStr = "--headless " + (Build-CommandLine -Exe $psExe -ArgList $testArgs)
        if (Test-CandidateEngine -Service $service -RootFolder $root -BaseTaskName $TaskName -Engine 'conhost-headless' -Exe $conhostExe -Arguments $probeArgStr -TestFile $tf -TestNonce $nonce) {
          $prodArgs = Build-PsArgs -Ps1Path $newPs1Path -TestFile '' -TestNonce ''
          $selected = @{
            engine = 'conhost-headless'
            exe = $conhostExe
            args = "--headless " + (Build-CommandLine -Exe $psExe -ArgList $prodArgs)
            keepFiles = @($newPs1Path)
          }
        }
      }

      # Tier 2: wscript.exe JScript
      if ($null -eq $selected -and (Test-Path -LiteralPath $wscriptExe -PathType Leaf)) {
        $nonce = [Guid]::NewGuid().ToString('N').Substring(0, 12)
        $tf = Join-Path $SchedulerDir "selftest-$nonce.json"
        $probeJs = Join-Path $SchedulerDir "selftest-$nonce.js"
        try {
          $testArgs = Build-PsArgs -Ps1Path $newPs1Path -TestFile $tf -TestNonce $nonce
          Write-TextFileAtomic -Path $probeJs -Text (New-JScriptWrapper -PsExe $psExe -PsArgs $testArgs) -Encoding ([Text.UTF8Encoding]::new($false))
          $probeArgStr = "//B //Nologo " + (Format-Win32Arg $probeJs)
          if (Test-CandidateEngine -Service $service -RootFolder $root -BaseTaskName $TaskName -Engine 'wscript-jscript' -Exe $wscriptExe -Arguments $probeArgStr -TestFile $tf -TestNonce $nonce) {
            $prodArgs = Build-PsArgs -Ps1Path $newPs1Path -TestFile '' -TestNonce ''
            Write-TextFileAtomic -Path $newJsPath -Text (New-JScriptWrapper -PsExe $psExe -PsArgs $prodArgs) -Encoding ([Text.UTF8Encoding]::new($false))
            $createdFiles.Add($newJsPath)
            $selected = @{
              engine = 'wscript-jscript'
              exe = $wscriptExe
              args = "//B //Nologo " + (Format-Win32Arg $newJsPath)
              keepFiles = @($newPs1Path, $newJsPath)
            }
          }
        } finally {
          Remove-Item -LiteralPath $probeJs -Force -ErrorAction SilentlyContinue
        }
      }

      # Tier 3: wscript.exe VBScript (UTF-16LE for Unicode paths)
      if ($null -eq $selected -and (Test-Path -LiteralPath $wscriptExe -PathType Leaf)) {
        $nonce = [Guid]::NewGuid().ToString('N').Substring(0, 12)
        $tf = Join-Path $SchedulerDir "selftest-$nonce.json"
        $probeVbs = Join-Path $SchedulerDir "selftest-$nonce.vbs"
        try {
          $testArgs = Build-PsArgs -Ps1Path $newPs1Path -TestFile $tf -TestNonce $nonce
          Write-TextFileAtomic -Path $probeVbs -Text (New-VBScriptWrapper -PsExe $psExe -PsArgs $testArgs) -Encoding ([Text.Encoding]::Unicode)
          $probeArgStr = "//B //Nologo " + (Format-Win32Arg $probeVbs)
          if (Test-CandidateEngine -Service $service -RootFolder $root -BaseTaskName $TaskName -Engine 'wscript-vbscript' -Exe $wscriptExe -Arguments $probeArgStr -TestFile $tf -TestNonce $nonce) {
            $prodArgs = Build-PsArgs -Ps1Path $newPs1Path -TestFile '' -TestNonce ''
            Write-TextFileAtomic -Path $newVbsPath -Text (New-VBScriptWrapper -PsExe $psExe -PsArgs $prodArgs) -Encoding ([Text.Encoding]::Unicode)
            $createdFiles.Add($newVbsPath)
            $selected = @{
              engine = 'wscript-vbscript'
              exe = $wscriptExe
              args = "//B //Nologo " + (Format-Win32Arg $newVbsPath)
              keepFiles = @($newPs1Path, $newVbsPath)
            }
          }
        } finally {
          Remove-Item -LiteralPath $probeVbs -Force -ErrorAction SilentlyContinue
        }
      }

      if ($null -eq $selected) {
        throw '三层无窗引擎（conhost --headless / JScript / VBScript）在计划任务自检中均未通过，已中止注册以防弹出黑框。'
      }

      $td = $service.NewTask(0)
      $td.RegistrationInfo.Description = "Agy Cost silent background quota upload ($($selected.engine))"
      $td.Principal.LogonType = 3
      $td.Principal.RunLevel = 0
      $td.Settings.Enabled = $true
      $td.Settings.Hidden = $true
      $td.Settings.StartWhenAvailable = $true
      $td.Settings.DisallowStartIfOnBatteries = $false
      $td.Settings.StopIfGoingOnBatteries = $false
      $td.Settings.ExecutionTimeLimit = 'PT4M'
      $td.Settings.MultipleInstances = 2

      $now = [DateTime]::Now
      $trig = $td.Triggers.Create(2)
      $trig.StartBoundary = $now.AddSeconds(30).ToString('yyyy-MM-ddTHH:mm:ss')
      $trig.DaysInterval = 1
      $trig.Repetition.Interval = "PT$($IntervalMinutes)M"
      $trig.Repetition.Duration = 'P1D'
      $trig.Repetition.StopAtDurationEnd = $false
      $trig.Enabled = $true

      $act = $td.Actions.Create(0)
      $act.Path = $selected.exe
      $act.Arguments = $selected.args

      $null = $root.RegisterTaskDefinition($TaskName, $td, 6, $null, $null, 3)
      $committed = $true

      # Only after registration succeeds, prune stale versioned launchers from prior installs
      $keepSet = @{}
      foreach ($kf in $selected.keepFiles) { $keepSet[$kf.ToLowerInvariant()] = $true }
      foreach ($pat in @('upload-*.ps1', 'upload-*.js', 'upload-*.vbs')) {
        foreach ($item in @(Get-ChildItem -LiteralPath $SchedulerDir -Filter $pat -File -ErrorAction SilentlyContinue)) {
          if (-not $keepSet.ContainsKey($item.FullName.ToLowerInvariant())) {
            Remove-Item -LiteralPath $item.FullName -Force -ErrorAction SilentlyContinue
          }
        }
      }

      return @{ ok = $true; taskName = $TaskName; engine = $selected.engine; minutes = $IntervalMinutes }
    } finally {
      if (-not $committed) {
        foreach ($cf in $createdFiles) {
          Remove-Item -LiteralPath $cf -Force -ErrorAction SilentlyContinue
        }
      }
    }
  }
  [Console]::Out.Write(($res | ConvertTo-Json -Compress))
  exit 0
}
