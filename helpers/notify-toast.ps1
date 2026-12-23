# DSH 桌面通知：托盘气泡 + 分档合成提示音
#
# 用法（由插件调用，一般不用手跑）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File notify-toast.ps1 -Title "标题" -Text "内容" -Kind done
#
# -Kind 决定图标和声音（三档用不同音高/节奏，自己合成，不依赖系统提示音）：
#   done      回复完成   -> 上行三音（大三和弦上行）：轻、收尾感
#   attention 需要你操作 -> 高音双响 ×2：急促「滴滴·滴滴」
#   error     出错       -> 低音下行长音：明显不对劲
#
# DSH 窗口在前台时不打扰：输出 SUPPRESSED 并直接退出（-Force 可强制弹）。
# -DryRun 只检查判定结果、不弹不响，用于自检。

param(
  [string]$Title = 'DeepSeek Harness',
  [string]$Text = '',
  [ValidateSet('done', 'attention', 'error', 'all')]
  [string]$Kind = 'done',
  [switch]$Silent,
  [switch]$Force,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

# 三档音型：freq=频率(Hz) ms=时长 gap=该音之后的静音 wave=sine|square
$patterns = @{
  'done'      = @(
    @{ freq = 523; ms = 130; gap = 40;  wave = 'sine' },   # C5
    @{ freq = 659; ms = 130; gap = 40;  wave = 'sine' },   # E5
    @{ freq = 784; ms = 190; gap = 60;  wave = 'sine' }    # G5
  )
  'attention' = @(
    @{ freq = 1046; ms = 90; gap = 90;  wave = 'sine' },   # C6
    @{ freq = 1046; ms = 90; gap = 220; wave = 'sine' },   # C6
    @{ freq = 1046; ms = 90; gap = 90;  wave = 'sine' },   # C6
    @{ freq = 1046; ms = 90; gap = 200; wave = 'sine' }    # C6
  )
  # 出错音：柔和的下行两音（正弦 + 慢衰减），不用方波，避免刺耳
  'error'     = @(
    @{ freq = 349; ms = 220; gap = 70;  wave = 'sine' },   # F4
    @{ freq = 233; ms = 460; gap = 90;  wave = 'sine' }    # Bb3
  )
}

$iconMap = @{ 'done' = 'Information'; 'attention' = 'Warning'; 'error' = 'Error' }

function New-ToneWav([string]$kind, [string]$path) {
  $rate = 22050
  $samples = New-Object System.Collections.Generic.List[float]
  $segments = $patterns[$kind]

  foreach ($seg in $segments) {
    $count = [int]([math]::Round($rate * $seg.ms / 1000.0))
    $gapCount = [int]([math]::Round($rate * $seg.gap / 1000.0))
    $attack = [math]::Max(1, [int]($count * 0.08))
    $release = [math]::Max(1, [int]($count * 0.25))
    for ($i = 0; $i -lt $count; $i++) {
      $t = $i / [double]$rate
      $phase = 2.0 * [math]::PI * $seg.freq * $t
      if ($seg.wave -eq 'square') {
        $value = if ([math]::Sin($phase) -ge 0) { 0.30 } else { -0.30 }
      } else {
        # 出错档压一点音量，其它档保持清晰
        $amp = 0.55
        if ($kind -eq 'error') { $amp = 0.38 }
        $value = $amp * [math]::Sin($phase)
      }
      # 淡入淡出，避免爆音
      $env = 1.0
      if ($i -lt $attack) { $env = $i / [double]$attack }
      elseif ($i -gt ($count - $release)) { $env = ($count - $i) / [double]$release }
      $samples.Add([float]($value * $env))
    }
    for ($i = 0; $i -lt $gapCount; $i++) { $samples.Add([float]0.0) }
  }

  $byteRate = $rate * 2
  $dataBytes = $samples.Count * 2
  $stream = New-Object System.IO.MemoryStream
  $writer = New-Object System.IO.BinaryWriter($stream)
  $writer.Write([char[]]'RIFF')
  $writer.Write([int](36 + $dataBytes))
  $writer.Write([char[]]'WAVE')
  $writer.Write([char[]]'fmt ')
  $writer.Write([int]16)
  $writer.Write([int16]1)
  $writer.Write([int16]1)
  $writer.Write([int]$rate)
  $writer.Write([int]$byteRate)
  $writer.Write([int16]2)
  $writer.Write([int16]16)
  $writer.Write([char[]]'data')
  $writer.Write([int]$dataBytes)
  foreach ($sample in $samples) {
    $scaled = [int]([math]::Round($sample * 32767))
    if ($scaled -gt 32767) { $scaled = 32767 }
    if ($scaled -lt -32768) { $scaled = -32768 }
    $writer.Write([int16]$scaled)
  }
  $writer.Flush()
  [System.IO.File]::WriteAllBytes($path, $stream.ToArray())
  $writer.Dispose()
  $stream.Dispose()
  return [math]::Round($samples.Count / [double]$rate, 2)
}

# --- 前台窗口判定 ---------------------------------------------------------
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class DshNotifyWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr hWnd, out int processId);
}
'@

$foregroundName = ''
try {
  $hwnd = [DshNotifyWin]::GetForegroundWindow()
  $procId = 0
  [void][DshNotifyWin]::GetWindowThreadProcessId($hwnd, [ref]$procId)
  if ($procId -gt 0) { $foregroundName = (Get-Process -Id $procId -ErrorAction SilentlyContinue).ProcessName }
} catch {
  $foregroundName = ''
}

$dshInFront = $foregroundName -match 'DeepSeek|deepseek'
$wavPath = Join-Path $env:TEMP ('dsh-notify-' + $Kind + '.wav')
$seconds = 0

if ($DryRun) {
  if ($Kind -eq 'all') {
    $report = foreach ($one in @('done', 'attention', 'error')) {
      $onePath = Join-Path $env:TEMP ('dsh-notify-' + $one + '.wav')
      $secs = try { New-ToneWav $one $onePath } catch { -1 }
      [pscustomobject]@{
        kind    = $one
        seconds = $secs
        bytes   = if (Test-Path -LiteralPath $onePath) { (Get-Item -LiteralPath $onePath).Length } else { 0 }
      }
    }
    [pscustomobject]@{
      kind       = 'all'
      foreground = $foregroundName
      dshInFront = $dshInFront
      tiers      = @($report)
    } | ConvertTo-Json -Compress -Depth 4
    exit 0
  }
  try { $seconds = New-ToneWav $Kind $wavPath } catch { $seconds = -1 }
  [pscustomobject]@{
    kind        = $Kind
    foreground  = $foregroundName
    dshInFront  = $dshInFront
    wav         = $wavPath
    seconds     = $seconds
    bytes       = if (Test-Path -LiteralPath $wavPath) { (Get-Item -LiteralPath $wavPath).Length } else { 0 }
    silent      = [bool]$Silent
    icon        = $iconMap[$Kind]
  } | ConvertTo-Json -Compress
  exit 0
}

if ($dshInFront -and -not $Force) {
  Write-Output 'SUPPRESSED'
  exit 0
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$tipIcon = 'Info'
if ($Kind -eq 'error') {
  $tipIcon = 'Error'
} elseif ($Kind -eq 'attention') {
  $tipIcon = 'Warning'
}

$notify = New-Object System.Windows.Forms.NotifyIcon
try {
  $notify.Icon = [System.Drawing.SystemIcons]::$($iconMap[$Kind])
  $notify.Visible = $true
  $notify.BalloonTipIcon = $tipIcon
  $notify.BalloonTipTitle = $Title
  $notify.BalloonTipText = $Text
  $notify.ShowBalloonTip(8000)

  if (-not $Silent) {
    try {
      if ($Kind -eq 'all') {
        # 一次试听三档，便于直接比较
        foreach ($one in @('done', 'attention', 'error')) {
          $onePath = Join-Path $env:TEMP ('dsh-notify-' + $one + '.wav')
          [void](New-ToneWav $one $onePath)
          $player = New-Object System.Media.SoundPlayer $onePath
          $player.PlaySync()
          Start-Sleep -Milliseconds 450
        }
      } else {
        $seconds = New-ToneWav $Kind $wavPath
        $player = New-Object System.Media.SoundPlayer $wavPath
        $player.PlaySync()
      }
    } catch {
      [System.Media.SystemSounds]::Asterisk.Play()
    }
  }

  Start-Sleep -Milliseconds 4000
} finally {
  $notify.Visible = $false
  $notify.Dispose()
}

Write-Output ('SHOWN ' + $Kind)
