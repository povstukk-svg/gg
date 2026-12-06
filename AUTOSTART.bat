@echo off
chcp 65001 >nul
set "LNK=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\car-dealer-bot.cmd"
> "%LNK%" echo @chcp 65001 ^>nul
>> "%LNK%" echo @start "Car dealer bot" "%~dp0START.bat"
echo Бот будет запускаться при входе в Windows.
echo Чтобы отменить, удалите файл: "%LNK%"
pause
