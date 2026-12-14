# FF-pane 远程会话（docs/远程主机开发计划.md R2.2）。
# 一个常驻的 PowerShell：从收件目录按顺序取命令（<序号>.cmd，UTF-8，取到就删），在同一个作用域里执行，
# 输出按行写到标准输出：@@FF <种类> <base64>。种类：ready（起来了，带当前目录）、out、err、done（退出码 成功与否 当前目录）。
# 命令不从标准输入读：沙盒里收不到标准输入；命令执行时把标准输入换成 NUL，免得 python、set /p 之类卡住等输入。
# Shell 参数：powershell（默认）或 cmd（每条命令交给 cmd.exe /d /s /c 在当前目录跑）。
param(
  [Parameter(Mandatory = $true)][string]$Inbox,
  [string]$StartDir = '',
  [string]$Shell = 'powershell'
)

$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -Namespace FFPane -Name Std -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetStdHandle(int nStdHandle, IntPtr hHandle);
[DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr GetStdHandle(int nStdHandle);
[StructLayout(LayoutKind.Sequential)] public struct SA { public int nLength; public IntPtr lpSecurityDescriptor; public bool bInheritHandle; }
[DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern IntPtr CreateFileW(string name, uint access, uint share, ref SA sa, uint disp, uint flags, IntPtr tmpl);
public static IntPtr OpenNul() { SA sa = new SA(); sa.nLength = Marshal.SizeOf(sa); sa.bInheritHandle = true; return CreateFileW("NUL", 0x80000000, 3, ref sa, 3, 0, IntPtr.Zero); }
'@

$ffNul = [FFPane.Std]::OpenNul()
$ffOrigIn = [FFPane.Std]::GetStdHandle(-10)

function FFEmit([string]$kind, [string]$text) {
  $b = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($text))
  [Console]::Out.WriteLine("@@FF $kind $b")
  [Console]::Out.Flush()
}

# Windows PowerShell 5.1 默认按系统编码（中文系统是 GBK）读文件，项目文件多是 UTF-8：读的时候默认按 UTF-8。
if ($PSVersionTable.PSVersion.Major -lt 6) {
  $global:PSDefaultParameterValues['Get-Content:Encoding'] = 'UTF8'
  $global:PSDefaultParameterValues['Select-String:Encoding'] = 'UTF8'
  $global:PSDefaultParameterValues['Import-Csv:Encoding'] = 'UTF8'
}

if ($StartDir -ne '' -and (Test-Path -LiteralPath $StartDir)) {
  Set-Location -LiteralPath $StartDir
}
FFEmit 'ready' (Get-Location).Path

$ffSeq = 1
$ffIdle = 0
while ($true) {
  $ffFile = Join-Path $Inbox ("{0}.cmd" -f $ffSeq)
  if (-not (Test-Path -LiteralPath $ffFile)) {
    # 收件目录被删了（会话关了）也退出：不然会一直空转下去，再也收不到命令
    if (-not (Test-Path -LiteralPath $Inbox -PathType Container)) { break }
    if (Test-Path -LiteralPath (Join-Path $Inbox 'stop')) { break }
    Start-Sleep -Milliseconds 80
    # 大约每 10 秒报一声还在：FF-pane 没了（崩了、被结束）就写不进去，跟着退出
    $ffIdle += 1
    if ($ffIdle % 125 -eq 0) {
      try { [Console]::Out.WriteLine('@@FF alive'); [Console]::Out.Flush() } catch { break }
    }
    continue
  }
  $ffIdle = 0
  # 写的一方先写 .tmp 再改名，这里一般读得到完整内容；万一还被占着，等一下再读。
  try {
    $ffCmd = [System.IO.File]::ReadAllText($ffFile, [System.Text.Encoding]::UTF8)
  } catch {
    Start-Sleep -Milliseconds 30
    continue
  }
  Remove-Item -LiteralPath $ffFile -Force -ErrorAction SilentlyContinue
  $ffSeq += 1
  $global:LASTEXITCODE = 0
  $ffOk = $true
  [void][FFPane.Std]::SetStdHandle(-10, $ffNul)
  try {
    if ($Shell -eq 'cmd') {
      & cmd.exe /d /s /c $ffCmd 2>&1 | ForEach-Object {
        if ($_ -is [System.Management.Automation.ErrorRecord]) { FFEmit 'err' ($_.ToString()) } else { FFEmit 'out' ([string]$_) }
      }
    } else {
      . ([ScriptBlock]::Create($ffCmd)) 2>&1 | ForEach-Object {
        if ($_ -is [System.Management.Automation.ErrorRecord]) {
          # 外部程序写到 stderr 的行：只要原文，不要 PowerShell 加的「所在位置」那一堆
          if ($_.FullyQualifiedErrorId -like 'NativeCommandError*') { FFEmit 'err' ($_.Exception.Message) }
          else { FFEmit 'err' (($_ | Out-String).TrimEnd()) }
        } else { FFEmit 'out' (($_ | Out-String -Width 4096).TrimEnd()) }
      }
    }
    $ffOk = $?
  } catch {
    FFEmit 'err' (($_ | Out-String).TrimEnd())
    $ffOk = $false
  }
  [void][FFPane.Std]::SetStdHandle(-10, $ffOrigIn)
  $ffCode = if ($null -eq $global:LASTEXITCODE) { 0 } else { $global:LASTEXITCODE }
  FFEmit 'done' ("{0} {1} {2}" -f $ffCode, $ffOk, (Get-Location).Path)
}
