# What a person's Windows would make of the package: Defender, SmartScreen, the signatures of both
# packages, and what each of them holds. Only looks; says what it saw in <Logs>\inspect.txt.
#   -Base  where app.test.mjs unpacked the two packages
param([Parameter(Mandatory)][string]$Base, [Parameter(Mandatory)][string]$Zip, [Parameter(Mandatory)][string]$Logs, [Parameter(Mandatory)][string]$Shots)
$ErrorActionPreference = "Continue"
$ProgressPreference = "SilentlyContinue"
# Explorer's own unpacking takes no path with ".." in it.
$Base = [IO.Path]::GetFullPath($Base)
$Zip = [IO.Path]::GetFullPath($Zip)
[Console]::OutputEncoding = [Text.Encoding]::UTF8
New-Item -ItemType Directory -Force $Logs, $Shots | Out-Null
$report = Join-Path $Logs "inspect.txt"
Set-Content -LiteralPath $report -Value "" -Encoding utf8
function Say([string]$text) { Write-Host $text; Add-Content -LiteralPath $report -Value $text -Encoding utf8 }
function Look([string]$title, [scriptblock]$what) {
  Say ""; Say "== $title"
  # Line by line, so what was seen is kept when a later line never comes.
  try { & $what | Out-String -Stream -Width 250 | ForEach-Object { Say $_.TrimEnd() } } catch { Say "failed: $($_.Exception.Message)" }
}

function Shot([string]$name) {
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  $screen = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $picture = New-Object System.Drawing.Bitmap $screen.Width, $screen.Height
  [System.Drawing.Graphics]::FromImage($picture).CopyFromScreen($screen.Left, $screen.Top, 0, 0, $picture.Size)
  $picture.Save((Join-Path $Shots $name), [System.Drawing.Imaging.ImageFormat]::Png)
}

# Explorer's calls can put up a question and wait for an answer that nobody here gives. Each runs in a
# process of its own, which is returned while it is still waiting after the given time.
function Apart([string]$script, [int]$seconds) {
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($script))
  $helper = Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList "-NoProfile", "-EncodedCommand", $encoded -PassThru
  if ($helper.WaitForExit($seconds * 1000)) { return $null }
  return $helper
}

Look "This machine" { (Get-CimInstance Win32_OperatingSystem | Select-Object Caption, Version, ProductType | Format-List) }
Look "Defender" { Get-MpComputerStatus | Select-Object AMServiceEnabled, AntivirusEnabled, RealTimeProtectionEnabled, IsTamperProtected, AntivirusSignatureLastUpdated | Format-List }
Look "Defender settings" { Get-MpPreference | Select-Object DisableRealtimeMonitoring, PUAProtection, CloudBlockLevel, MAPSReporting | Format-List }
Look "SmartScreen settings" {
  foreach ($at in "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer", "HKLM:\SOFTWARE\Policies\Microsoft\Windows\System", "HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\AppHost") {
    $values = Get-ItemProperty -Path $at -ErrorAction SilentlyContinue
    "$at SmartScreenEnabled=$($values.SmartScreenEnabled) EnableSmartScreen=$($values.EnableSmartScreen) EnableWebContentEvaluation=$($values.EnableWebContentEvaluation)"
  }
}

$installs = @{ "new" = (Join-Path $Base "app new é"); "old" = (Join-Path $Base "app old é") }
# Only the field names of a signer's subject are said, never what they hold.
function Fields($certificate) { if (-not $certificate) { return "none" }; ([regex]::Matches($certificate.Subject, "(?<![\w])([A-Z]{1,4})=") | ForEach-Object { $_.Groups[1].Value } | Select-Object -Unique) -join "," }
foreach ($which in "new", "old") {
  $at = $installs[$which]
  if (-not (Test-Path -LiteralPath $at)) { Say ""; Say "== $which package: not unpacked"; continue }
  Look "$which package: signatures" {
    Get-ChildItem -LiteralPath $at -Recurse -File -Include *.exe, *.dll, *.node | ForEach-Object {
      $signature = Get-AuthenticodeSignature -LiteralPath $_.FullName
      [pscustomobject]@{ Status = "$($signature.Status)"; SignerFields = (Fields $signature.SignerCertificate); Timestamped = [bool]$signature.TimeStamperCertificate; File = $_.FullName.Substring($at.Length + 1) }
    } | Sort-Object Status, File | Format-Table -AutoSize
  }
  Look "$which package: size" {
    $files = Get-ChildItem -LiteralPath $at -Recurse -File
    "unpacked: $([math]::Round(($files | Measure-Object Length -Sum).Sum / 1MB, 1)) MB in $($files.Count) files"
    Get-ChildItem -LiteralPath (Join-Path $at "resources") | ForEach-Object {
      $inside = Get-ChildItem -LiteralPath $_.FullName -Recurse -File
      "  resources\$($_.Name): $([math]::Round(($inside | Measure-Object Length -Sum).Sum / 1MB, 1)) MB in $($inside.Count) files"
    }
  }
}
Look "new zip size" { "$([math]::Round((Get-Item -LiteralPath $Zip).Length / 1MB, 1)) MB" }

Look "Defender's scan of the unpacked new package" {
  $scanner = Join-Path $env:ProgramFiles "Windows Defender\MpCmdRun.exe"
  & $scanner -SignatureUpdate 2>&1 | Select-Object -Last 3
  & $scanner -Scan -ScanType 3 -File $installs["new"] 2>&1
  "exit code $LASTEXITCODE (0: nothing found, 2: something found)"
  Get-MpThreatDetection | Select-Object ThreatID, ActionSuccess, Resources | Format-List
}

# A download by a browser marks the zip, and "Extract All" hands the mark on to every file. Opening a marked
# program that nobody signed is what SmartScreen looks at.
Look "A downloaded copy, opened as Explorer opens it" {
  $marked = Join-Path $Base "marked"
  New-Item -ItemType Directory -Force $marked | Out-Null
  $copy = Join-Path $marked "download.zip"
  Copy-Item -LiteralPath $Zip -Destination $copy
  Set-Content -LiteralPath $copy -Stream Zone.Identifier -Value "[ZoneTransfer]`r`nZoneId=3"
  $out = Join-Path $marked "unpacked"
  New-Item -ItemType Directory -Force $out | Out-Null
  $exe = Join-Path $out "Botkins.exe"
  $env:MARKED_ZIP = $copy
  $env:MARKED_OUT = $out
  "unpacking as Explorer does"
  $unpacking = Apart @'
$shell = New-Object -ComObject Shell.Application
$shell.NameSpace($env:MARKED_OUT).CopyHere($shell.NameSpace($env:MARKED_ZIP).Items(), 0x14)
$exe = Join-Path $env:MARKED_OUT "Botkins.exe"
for ($i = 0; $i -lt 120 -and -not (Test-Path -LiteralPath $exe); $i++) { Start-Sleep 2 }
Start-Sleep 30
'@ 420
  if ($unpacking) { "still unpacking, or asking something, after 7 minutes"; Shot "98-screen-unpacking.png"; Stop-Process -Id $unpacking.Id -Force }
  "the program carries the mark: $([bool](Get-Item -LiteralPath $exe -Stream Zone.Identifier -ErrorAction SilentlyContinue))"
  $before = @(Get-Process -Name Botkins -ErrorAction SilentlyContinue).Count
  $env:MARKED_EXE = $exe
  "opening it"
  $opening = Apart '(New-Object -ComObject Shell.Application).ShellExecute($env:MARKED_EXE); Start-Sleep 2' 45
  "the call that opens it is still waiting after 45 s (a question is on the screen): $([bool]$opening)"
  "Botkins processes: $(@(Get-Process -Name Botkins -ErrorAction SilentlyContinue).Count - $before)"
  "SmartScreen runs: $([bool](Get-Process -Name smartscreen -ErrorAction SilentlyContinue))"
  Shot "99-screen-downloaded-copy.png"
  Get-MpThreatDetection | Select-Object ThreatID, ActionSuccess, Resources | Format-List
  if ($opening) { taskkill /F /T /PID $opening.Id 2>&1 | Out-Null }
  taskkill /F /T /IM Botkins.exe 2>&1 | Out-Null
  taskkill /F /T /IM botkins-host.exe 2>&1 | Out-Null
}
exit 0
