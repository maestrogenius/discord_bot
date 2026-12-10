@echo off
chcp 65001 >nul
setlocal EnableExtensions
cd /d "%~dp0"

echo === Discord Music Bot ===

where node >nul 2>&1
if errorlevel 1 (
  echo [!] Node.js 20+ не найден.
  where winget >nul 2>&1
  if not errorlevel 1 (
    echo Пробую установить Node.js LTS через winget...
    winget install -e --id OpenJS.NodeJS.LTS
    echo Если установка завершилась успешно — закройте это окно и запустите start-bot.bat снова.
  ) else (
    echo Установите Node.js 20+ с https://nodejs.org/ и запустите start-bot.bat снова.
  )
  pause
  exit /b 1
)

if not exist "node_modules\" (
  echo [1/3] Первичная установка зависимостей ^(npm install^)...
  call npm install --omit=dev
  if errorlevel 1 (
    echo [!] Ошибка установки зависимостей.
    pause
    exit /b 1
  )
)

if not exist ".env" (
  copy ".env.example" ".env" >nul
  echo [2/3] Создан файл .env из шаблона.
)

findstr /C:"your_bot_token_here" ".env" >nul 2>&1
if errorlevel 1 goto :start_bot

echo.
echo В файле .env еще не указан токен бота.
set "INPUT_TOKEN="
set "INPUT_GUILD="
set /p "INPUT_TOKEN=Вставьте DISCORD_TOKEN и нажмите Enter (или Enter чтобы открыть .env в Блокноте): "
if "%INPUT_TOKEN%"=="" goto :open_notepad

set /p "INPUT_GUILD=Необязательно: вставьте DISCORD_GUILD_ID или Enter для пропуска: "
node -e "const fs=require('node:fs');let e=fs.readFileSync('.env','utf8').replace('DISCORD_TOKEN=your_bot_token_here','DISCORD_TOKEN='+(process.env.INPUT_TOKEN||'').trim());const g=(process.env.INPUT_GUILD||'').trim();if(g)e=e.replace(/^DISCORD_GUILD_ID=.*$/m,'DISCORD_GUILD_ID='+g);fs.writeFileSync('.env',e,'utf8');"
echo Токен сохранен в .env!
goto :start_bot

:open_notepad
echo Откройте .env, вставьте свой DISCORD_TOKEN и сохраните файл...
start /wait notepad.exe ".env"

:start_bot
echo [3/3] Запуск бота...
node src\index.js
if errorlevel 1 (
  echo.
  echo [!] Бот завершился с ошибкой.
  pause
)
