# Starts the Android emulator and puts its window fully on screen.
# On this laptop the emulator opens above the top edge of the screen and, in the default graphics mode,
# draws a blank or black screen. This script fixes both every time.
#   powershell -File scripts/emulator.ps1            (starts uic_play35)
#   powershell -File scripts/emulator.ps1 uic_api29  (another emulator)
#   powershell -File scripts/emulator.ps1 -MoveOnly  (only bring an already running emulator on screen)
param([string]$Avd = "uic_play35", [switch]$MoveOnly)

Add-Type @'
using System; using System.Runtime.InteropServices;
public class EmuWin {
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  public struct RECT { public int L, T, R, B; }
}
'@
Add-Type -AssemblyName System.Windows.Forms

function Get-EmulatorWindow { Get-Process qemu-system-x86_64 -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1 }

if (-not $MoveOnly -and -not (Get-EmulatorWindow)) {
  $exe = Join-Path $env:LOCALAPPDATA "Android\Sdk\emulator\emulator.exe"
  Start-Process $exe -ArgumentList "-avd", $Avd, "-gpu", "swiftshader_indirect", "-no-snapshot-save", "-no-boot-anim" -WindowStyle Hidden
}

$p = $null
foreach ($i in 1..120) { $p = Get-EmulatorWindow; if ($p) { break }; Start-Sleep -Milliseconds 500 }
if (-not $p) { Write-Error "Emulator window did not appear"; exit 1 }

$area = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$h = $p.MainWindowHandle
$r = New-Object EmuWin+RECT
# The emulator moves itself again while it starts, so keep putting it back for a few seconds.
foreach ($i in 1..8) {
  [EmuWin]::ShowWindow($h, 9) | Out-Null
  [EmuWin]::GetWindowRect($h, [ref]$r) | Out-Null
  $w = $r.R - $r.L; $ht = $r.B - $r.T
  $maxH = $area.Height - 20
  if ($ht -gt $maxH) { $w = [int]($w * $maxH / $ht); $ht = $maxH }
  [EmuWin]::SetWindowPos($h, [IntPtr]::Zero, $area.X + 60, $area.Y + 10, $w, $ht, 0x0040) | Out-Null
  Start-Sleep -Milliseconds 700
}
[EmuWin]::SetForegroundWindow($h) | Out-Null
[EmuWin]::GetWindowRect($h, [ref]$r) | Out-Null
"Emulator window at $($r.L),$($r.T), size $($r.R-$r.L)x$($r.B-$r.T) (screen $($area.Width)x$($area.Height))"
