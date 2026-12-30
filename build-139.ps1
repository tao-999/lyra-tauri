# build-139.ps1 - Lyra build script (PowerShell version, no cmd involved)
node css-check.cjs
if ($LASTEXITCODE -ne 0) { Write-Output 'css-check failed'; exit 1 }
$env:TAURI_SIGNING_PRIVATE_KEY = "$env:USERPROFILE\.tauri\lyra-updater.key.pem"
# Empty-line pipe feeds the tauri signer password prompt (empty password),
# replicating the "echo. |" behavior of the old build-139.cmd.
'' | npm run dist 2>&1 | Out-File -FilePath build-release-139.log -Encoding utf8
exit $LASTEXITCODE
