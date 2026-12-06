@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist node_modules (echo Сначала запустите INSTALL.bat & pause & exit /b 1)
start "" cmd /c "timeout /t 3 >nul & start http://localhost:3000"
:loop
node src/index.js
echo Программа остановилась. Перезапуск через 10 секунд, закройте окно чтобы выйти.
timeout /t 10
goto loop
