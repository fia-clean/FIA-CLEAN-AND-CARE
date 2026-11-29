@echo off
setlocal enabledelayedexpansion
title FIA CLEAN & CARE - One-Click App Updater v52.0.7
color 0A

echo ====================================================================
echo             FIA CLEAN & CARE - ONE-CLICK APP UPDATER
echo               Version: v52.0.7 (Unified Accounting Engine)
echo ====================================================================
echo.

cd /d "%~dp0"

echo [1/4] Checking Changed Files...
git status -s
echo.

set COMMIT_MSG=Release v52.0.7: Immediate Cocos Backery Due List recovery regardless of cloud pull timing (%date% %time%)

echo [2/4] Staging all files...
git add -A
echo      Done.
echo.

echo [3/4] Committing changes: "%COMMIT_MSG%"...
git commit -m "%COMMIT_MSG%"
echo.

echo [4/4] Pushing update to GitHub (origin main)...
git push origin main
if %errorlevel% neq 0 (
    color 0E
    echo.
    echo [NOTE] Push had conflict or remote update. Syncing with remote...
    git pull origin main --rebase
    git push origin main
)

if %errorlevel% equ 0 (
    color 0A
    echo.
    echo ====================================================================
    echo        [SUCCESS] APP v52.0.7 UPDATED AND PUSHED TO GITHUB!
    echo ====================================================================
    echo.
    echo  ------------------------------------------------------------------
    echo   HOW TO ACTIVATE v52.0.7 ON YOUR PHONE / PC:
    echo  ------------------------------------------------------------------
    echo   1. Wait ~60 seconds for GitHub Pages to publish v52.0.7.
    echo   2. Tap the version badge at top: [ v52.0.7 ] (or previous version)
    echo   3. Tap 'OK' - Cache clears and updates instantly!
    echo.
    echo   (Or go to Settings --^> 'Check for Updates / Clear Cache')
    echo ====================================================================
) else (
    color 0C
    echo.
    echo ====================================================================
    echo   [ERROR] Push failed. Please check your internet connection.
    echo ====================================================================
    echo.
)

echo.
pause
