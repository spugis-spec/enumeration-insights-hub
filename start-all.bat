@echo off
REM Start BOTH the GISCloud runner and the app (one double-click).
REM First time only, run these first in this folder:
REM   npm install
REM   npm run giscloud:install
cd /d "%~dp0"
echo Starting the GISCloud runner in a new window - keep that window open.
start "GISCloud runner" cmd /k "npm run giscloud"
echo Starting the app in this window...
npm run dev
