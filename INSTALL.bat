@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul || (echo Сначала установите Node.js LTS: https://nodejs.org & pause & exit /b 1)
where git >nul 2>nul || (echo Сначала установите Git: https://git-scm.com/download/win & pause & exit /b 1)
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)" || (echo Нужен Node.js 22.13 или новее & pause & exit /b 1)
call npm install --omit=dev
if errorlevel 1 (echo Ошибка установки. Сфотографируйте это окно. & pause & exit /b 1)
echo Готово. Теперь запускайте START.bat
pause
