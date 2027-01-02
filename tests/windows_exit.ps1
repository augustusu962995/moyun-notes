# Only run in a disposable Windows CI account, never against an existing user session.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:INKNOTE_TEST_RUNNER -ne 'github-hosted') {
    throw 'This test requires a fresh GitHub-hosted Windows runner.'
}
$exe = (Resolve-Path (Join-Path $PSScriptRoot '../src-tauri/target/release/inknote.exe')).Path
$conf = Get-Content -Raw -Encoding utf8 (Join-Path $PSScriptRoot '../src-tauri/tauri.conf.json') | ConvertFrom-Json
if ((Get-Item $exe).VersionInfo.ProductVersion -notlike "$($conf.version)*") {
    throw 'Windows binary version does not match tauri.conf.json'
}
foreach ($pass in 1, 2) {
    $app = Start-Process -FilePath $exe -PassThru
    try {
        $deadline = [DateTime]::UtcNow.AddSeconds(45)
        while ($app.MainWindowHandle -eq 0 -and [DateTime]::UtcNow -lt $deadline) {
            if ($app.HasExited) { throw 'Early process exit during startup' }
            Start-Sleep -Milliseconds 250
            $app.Refresh()
        }
        if ($app.MainWindowHandle -eq 0) { throw 'No main window' }
        # Give WebView2 time to attach the JS close handler before WM_CLOSE.
        Start-Sleep -Seconds 8
        $app.Refresh()
        if ($app.HasExited -or [string]::IsNullOrWhiteSpace($app.MainWindowTitle)) {
            throw 'Unexpected main window or startup failure'
        }
        if (-not $app.CloseMainWindow()) { throw 'Windows rejected WM_CLOSE' }
        if (-not $app.WaitForExit(20000)) { throw 'Window did not exit after WM_CLOSE' }
        if ($app.ExitCode -ne 0) { throw "Unexpected exit code $($app.ExitCode)" }
        Write-Host "Window close pass $pass succeeded"
    } finally {
        $app.Dispose()
    }
}
