
'@
[void][BotkinsInput]::SetProcessDPIAware()
$job = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Job)) | ConvertFrom-Json
$screens = @([System.Windows.Forms.Screen]::AllScreens | Sort-Object @{ Expression = { -not $_.Primary } }, @{ Expression = { $_.Bounds.X } })
$index = [Math]::Min([Math]::Max([int]$job.display, 1), $screens.Count) - 1
$b = $screens[$index].Bounds
$named = @{ enter = 0x0D; tab = 0x09; escape = 0x1B; backspace = 0x08; delete = 0x2E; space = 0x20; left = 0x25; up = 0x26; right = 0x27; down = 0x28; home = 0x24; end = 0x23; pageup = 0x21; pagedown = 0x22 }
$mods = @{ super = 0x5B; cmd = 0x11; ctrl = 0x11; alt = 0x12; shift = 0x10 }
function MoveTo($e) {
  [void][BotkinsInput]::SetCursorPos([int]($b.X + [Math]::Min($e.x * $b.Width, $b.Width - 1)), [int]($b.Y + [Math]::Min($e.y * $b.Height, $b.Height - 1)))
}
function Button($down, $up, $count) {
  for ($i = 0; $i -lt $count; $i++) { [BotkinsInput]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero); [BotkinsInput]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 20 }
}
function Tap($vk, $held) {
  foreach ($m in $held) { [BotkinsInput]::keybd_event([byte]$m, 0, 0, [UIntPtr]::Zero) }
  [BotkinsInput]::keybd_event([byte]$vk, 0, 0, [UIntPtr]::Zero)
  [BotkinsInput]::keybd_event([byte]$vk, 0, 2, [UIntPtr]::Zero)
  foreach ($m in $held) { [BotkinsInput]::keybd_event([byte]$m, 0, 2, [UIntPtr]::Zero) }
}
foreach ($e in $job.events) {
  switch ($e.type) {
    "move" { MoveTo $e }
    "down" { MoveTo $e; [BotkinsInput]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero) }
    "up" { MoveTo $e; [BotkinsInput]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero) }
    "click" { MoveTo $e; Button 0x0002 0x0004 1 }
    # The phone sends a click first, so one more press here makes the pair Windows reads as a double click.
    "doubleClick" { MoveTo $e; Button 0x0002 0x0004 1 }
    "rightClick" { MoveTo $e; Button 0x0008 0x0010 1 }
    "scroll" {
      MoveTo $e
      if ($e.dy -ne 0) { [BotkinsInput]::mouse_event(0x0800, 0, 0, [int](-2 * $e.dy), [UIntPtr]::Zero) }
      if ($e.dx -ne 0) { [BotkinsInput]::mouse_event(0x1000, 0, 0, [int](2 * $e.dx), [UIntPtr]::Zero) }
    }
    "text" { foreach ($ch in $e.text.ToCharArray()) { [BotkinsInput]::Unicode($ch); Start-Sleep -Milliseconds 2 } }
    "key" {
      $held = @()
      foreach ($m in @($e.modifiers)) { if ($m) { $held += $mods[[string]$m] } }
      $held = @($held | Select-Object -Unique)
      if ($named.ContainsKey([string]$e.key)) { Tap $named[[string]$e.key] $held }
      else {
        $first = ([string]$e.key)[0]
        $scan = [BotkinsInput]::VkKeyScan($first)
        if ($scan -eq -1) { foreach ($ch in ([string]$e.key).ToCharArray()) { [BotkinsInput]::Unicode($ch) } }
        else {
          if (($scan -band 0x100) -ne 0 -and $held -notcontains 0x10) { $held += 0x10 }
          Tap ($scan -band 0xFF) $held
        }
      }
    }
  }
}
Write-Output "ok"
