@echo off
chcp 65001 >nul
setlocal EnableExtensions
cd /d "%~dp0"

echo === Discord Music Bot (Docker) ===

where docker >nul 2>&1
if errorlevel 1 (
  echo [!] Docker не найден. Установите Docker Desktop: https://www.docker.com/products/docker-desktop/
  pause
  exit /b 1
)

docker info >nul 2>&1
if errorlevel 1 (
  echo [!] Docker Desktop не запущен. Запустите Docker Desktop и повторите попытку.
  pause
  exit /b 1
)

if not exist ".env" (
  copy ".env.example" ".env" >nul
  echo Создан файл .env из шаблона.
)

findstr /C:"your_bot_token_here" ".env" >nul 2>&1
if not errorlevel 1 (
  echo.
  echo В файле .env еще не указан DISCORD_TOKEN.
  echo Сейчас откроется Блокнот — вставьте ваш токен после DISCORD_TOKEN= и сохраните файл.
  start /wait notepad.exe ".env"
)

if not exist "data\" mkdir "data"

echo Сборка и запуск контейнера...
docker compose up -d --build
if errorlevel 1 (
  echo [!] Ошибка запуска Docker Compose.
  pause
  exit /b 1
)

echo.
echo Бот запущен в фоне!
echo Полезные команды:
echo   docker compose logs -f     - смотреть логи
echo   docker compose down        - остановить бота
echo.
docker compose logs -n 15
pause
