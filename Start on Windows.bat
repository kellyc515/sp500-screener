@echo off
rem Double-click to build and open the stock report. Made by github.com/kellyc515/sp500-screener
title S^&P 500 Screener
cd /d "%~dp0"

if not exist "app\start.js" goto notunzipped

where node >nul 2>nul
if errorlevel 1 goto nonode

node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 18 ? 0 : 1)"
if errorlevel 1 goto oldnode

node "app\start.js"
goto end

:notunzipped
echo.
echo   Please unzip the download first.
echo   Right-click the ZIP file, choose "Extract All", then open the new folder
echo   and double-click "Start on Windows" there.
goto end

:nonode
echo.
echo   This needs Node.js, which is free. Opening the download page now.
echo   Install it, then double-click this file again.
start "" "https://nodejs.org/en/download"
goto end

:oldnode
echo.
echo   Your Node.js is too old. Opening the download page for a newer one.
echo   Install it, then double-click this file again.
start "" "https://nodejs.org/en/download"

:end
echo.
pause
