@echo off
cd /d "%~dp0"
title MFL Deal Finder - sweep report
where python >nul 2>nul && (python deal_finder.py --sweep-report) || (py -3 deal_finder.py --sweep-report)
pause
