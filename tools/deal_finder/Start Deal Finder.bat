@echo off
cd /d "%~dp0"
title MFL Deal Finder
where python >nul 2>nul && (python deal_finder.py) || (py -3 deal_finder.py)
pause
