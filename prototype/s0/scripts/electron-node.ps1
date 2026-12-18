# Runs a script with DSH's own Electron binary in Node mode (ELECTRON_RUN_AS_NODE=1),
# i.e. the exact runtime the Host process uses. Electron is a GUI-subsystem binary on
# Windows, so stdout/stderr must be redirected through pipes to be visible here.
#
#   & .\scripts\electron-node.ps1 --no-warnings --test --experimental-strip-types smoke/s5-oracle.test.ts
param(
  [Parameter(Mandatory = $true, ValueFromRemainingArguments = $true)]
  [string[]]$Arguments
)

$env:ELECTRON_RUN_AS_NODE = '1'
$exe = 'D:\Program Files\DeepSeek Harness\DeepSeek Harness.exe'
if (-not (Test-Path -LiteralPath $exe)) { throw "DSH Electron binary not found: $exe" }

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $exe
$psi.WorkingDirectory = (Get-Location).Path
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
$psi.Arguments = ($Arguments | ForEach-Object { if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ } }) -join ' '

$process = [System.Diagnostics.Process]::Start($psi)
$stdout = $process.StandardOutput.ReadToEndAsync()
$stderr = $process.StandardError.ReadToEndAsync()
$process.WaitForExit()
$outText = $stdout.Result
$errText = $stderr.Result
if ($outText) { Write-Output $outText }
# Electron prints its whole js2c bundle on stderr when an uncaught error occurs; drop that line.
$errLines = ($errText -split "`r?`n") | Where-Object { $_ -and -not $_.StartsWith('(()=>{') }
if ($errLines) { Write-Output '[stderr]'; Write-Output ($errLines -join "`n") }
exit $process.ExitCode
