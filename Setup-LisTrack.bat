@echo off
:: LisTrack One-Click Setup
:: Non-technical users: just double-click this file once.
:: It installs LisTrack to run automatically every time you log in.

setlocal enabledelayedexpansion

echo.
echo ========================================
echo   LisTrack Desktop Tracker Setup
echo ========================================
echo.

:: Check if we're running from the same folder as LisTrack.exe
if not exist "dist\LisTrack.exe" (
    echo ERROR: LisTrack.exe not found in dist\ folder.
    echo Please run this setup from the folder that contains dist\LisTrack.exe
    echo.
    pause
    exit /b 1
)

:: Install location
set "INSTALL_DIR=%LOCALAPPDATA%\LisTrack"
set "EXE_NAME=LisTrack.exe"

echo [1/4] Creating install folder at %INSTALL_DIR%...
if not exist "%INSTALL_DIR%\" mkdir "%INSTALL_DIR%"

echo [2/4] Copying LisTrack.exe...

:: Close any running LisTrack instance first so the file isn't locked
taskkill /F /IM LisTrack.exe >nul 2>&1
timeout /t 2 /nobreak >nul

copy /y "dist\LisTrack.exe" "%INSTALL_DIR%\%EXE_NAME%" >nul
if errorlevel 1 (
    echo ERROR: Failed to copy LisTrack.exe
    pause
    exit /b 1
)

echo [3/4] Setting up auto-start on login...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
    "$shell = New-Object -ComObject WScript.Shell;" ^
    "$shortcut = $shell.CreateShortcut('%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\LisTrack.lnk');" ^
    "$shortcut.TargetPath = '%INSTALL_DIR%\%EXE_NAME%';" ^
    "$shortcut.WorkingDirectory = '%INSTALL_DIR%';" ^
    "$shortcut.Description = 'LisTrack Desktop Tracker';" ^
    "$shortcut.Save();" ^
    "$desktopShortcut = $shell.CreateShortcut([environment]::GetFolderPath('Desktop') + '\LisTrack.lnk');" ^
    "$desktopShortcut.TargetPath = '%INSTALL_DIR%\%EXE_NAME%';" ^
    "$desktopShortcut.WorkingDirectory = '%INSTALL_DIR%';" ^
    "$desktopShortcut.Description = 'LisTrack Desktop Tracker';" ^
    "$desktopShortcut.Save();"

if errorlevel 1 (
    echo WARNING: Could not create startup shortcut (you may need to run as Administrator)
) else (
    echo Startup shortcut created successfully.
)

echo [4/4] Starting LisTrack...
start "" "%INSTALL_DIR%\%EXE_NAME%"

echo.
echo ========================================
echo   Setup Complete!
echo ========================================
echo.
echo LisTrack is now installed and will start automatically
echo every time you log in to Windows.
echo.
echo If you are not signed in, a sign-in window should appear.
echo If you close it, look for LisTrack in the system tray (near the clock).
echo Right-click the tray icon to sign in or open the dashboard.
echo.
pause
