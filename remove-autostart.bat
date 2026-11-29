@echo off
REM Undo setup-autostart.bat: remove the app + GISCloud runner from Windows Startup.
REM It only deletes the one shortcut it created. Nothing else changes.
set "SHORTCUT=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Enumeration Insights Hub (GISCloud).lnk"
if exist "%SHORTCUT%" (
  del "%SHORTCUT%"
  echo Removed from Startup - the app and GISCloud runner will no longer start at login.
  echo You can still start them any time by double-clicking start-all.bat.
) else (
  echo No Startup shortcut found - auto-start is already off.
)
pause
