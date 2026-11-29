@echo off
REM Start the GISCloud runner only (Terminal 1).
REM First time only, run these first in this folder:
REM   npm install
REM   npm run giscloud:install
cd /d "%~dp0"
echo Starting the GISCloud runner - keep this window open.
echo It should say: GISCloud runner listening on http://localhost:8787
npm run giscloud
pause
