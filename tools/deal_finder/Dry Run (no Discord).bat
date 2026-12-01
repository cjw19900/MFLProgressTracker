@echo off
cd /d "%~dp0"
title MFL Deal Finder - dry run
where python >nul 2>nul && (python deal_finder.py --dry-run) || (py -3 deal_finder.py --dry-run)
pause
