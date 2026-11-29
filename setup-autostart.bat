@echo off
REM One double-click: start the app + GISCloud runner automatically at Windows login.
REM It puts a shortcut to start-all.bat in your Windows Startup folder.
REM Nothing else changes. To undo it later, double-click remove-autostart.bat
REM or delete the shortcut from the Startup folder (Win+R, type shell:startup).
cd /d "%~dp0"
set "TARGET=%~dp0start-all.bat"
set "WORKDIR=%~dp0"
set "SHORTCUT=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Enumeration Insights Hub (GISCloud).lnk"
if not exist "%TARGET%" (
  echo Could not find start-all.bat in this folder.
  echo Make sure this file sits next to start-all.bat in enumeration-insights-hub.
  pause
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ws = New-Object -ComObject WScript.Shell; $sc = $ws.CreateShortcut($env:SHORTCUT); $sc.TargetPath = $env:TARGET; $sc.WorkingDirectory = $env:WORKDIR; $sc.Description = 'Start Enumeration Insights Hub app and GISCloud runner at Windows login'; $sc.Save()"
if exist "%SHORTCUT%" (
  echo.
  echo Done - the app and GISCloud runner will now start when you log in to Windows.
  echo Shortcut saved to:
  echo   %SHORTCUT%
  echo.
  echo Next login, two windows will open (runner + app). Just open the Dashboard in your browser and go.
) else (
  echo.
  echo Something went wrong - the Startup shortcut was not created.
  echo Try right-clicking this file and choosing "Run as administrator", then try again.
)
pause
