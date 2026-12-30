@echo off
node css-check.cjs || exit /b 1
set "TAURI_SIGNING_PRIVATE_KEY=%USERPROFILE%\.tauri\lyra-updater.key.pem"
echo. | call npm run dist > build-release-139.log 2>&1
