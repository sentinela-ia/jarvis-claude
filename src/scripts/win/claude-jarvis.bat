@echo off
title Claude Code - JARVIS
:: Sobe pra raiz do projeto (este .bat fica em scripts/win/)
for %%I in ("%~dp0..\..") do set IDIR=%%~fI
cd /d "%IDIR%"
claude
