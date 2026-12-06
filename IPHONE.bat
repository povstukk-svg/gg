@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist data mkdir data
echo Придумайте пароль для входа с телефона: от 8 символов, латиница и цифры.
set /p PASS=Пароль: 
node -e "const p=(process.env.PASS||'').trim();if(p.length<8){console.log('Слишком короткий пароль');process.exit(1)}require('fs').writeFileSync('data/panel-password.txt',p)"
if errorlevel 1 (pause & exit /b 1)
echo Готово. Закройте окно бота и запустите START.bat заново.
echo Если Windows спросит про брандмауэр, разрешите только для частных сетей.
pause
