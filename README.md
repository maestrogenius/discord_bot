# Discord Music Bot

Быстрый музыкальный Discord-бот с кэшированием треков в RAM, параллельной предзагрузкой очереди, аудиофильтрами, Smart Crossfade и умным Autoplay (на базе YouTube Music Radio + Deezer).

## Возможности

* **`/play`** — поиск по тексту с автодополнением (Deezer / iTunes / история), YouTube-ссылки, YouTube-плейлисты, треки/альбомы/плейлисты Spotify.
* **Быстрый старт и мгновенный Skip**:
  * до 5 треков вперёд предзагружаются параллельно и буферизуются в оперативную память (до 180 МБ LRU-кэша);
  * переключение (`SKIP`, `BACK`, `REPLAY`), перемотка при фильтрах и `Crossfade` работают из памяти без сетевых задержек.
* **Аудиофильтры на лету**: `Slowed + Reverb`, `Bassboosted (Hard)`, `Speed UP`, `8D Audio`.
* **`/crossfade`** — плавный переход между треками (`Smart Crossfade`).
* **`/autoplay`** — автоподбор похожих треков в стиле Spotify / Яндекс.Музыки с учётом контекста сессии, ротацией артистов и реакцией на быстрые скипы.
* **`/queue`**, **`/history`**, **`/skip`**, **`/pause`**, **`/resume`**, **`/loop`**, **`/shuffle`**, **`/nowplaying`**, **`/stop`**.
* **Автоматическая регистрация slash-команд** при старте и автовыход, если все вышли из голосового канала.

---

## 1. Создание бота в Discord (1 минута)

1. Откройте [Discord Developer Portal](https://discord.com/developers/applications) и нажмите **New Application**.
2. В разделе **Bot**:
   * нажмите **Reset Token** и скопируйте токен — это ваш `DISCORD_TOKEN`.
3. В разделе **OAuth2 -> URL Generator**:
   * в **Scopes** отметьте `bot` и `applications.commands`;
   * в **Bot Permissions** отметьте `View Channel`, `Connect`, `Speak`, `Send Messages`, `Read Message History`;
   * откройте сгенерированную ссылку и добавьте бота на ваш сервер.

---

## 2. Запуск на чистом компьютере

### Способ A: Через Docker (самый простой, Windows / Linux / macOS)

Никакие Node.js, FFmpeg и `yt-dlp` на компьютер ставить не нужно — всё уже настроено внутри контейнера.

1. Установите [Docker Desktop](https://www.docker.com/products/docker-desktop/) (или Docker Engine на Linux).
2. Скопируйте `.env.example` в `.env` и вставьте `DISCORD_TOKEN` (при желании — `DISCORD_GUILD_ID` для мгновенного появления команд на конкретном сервере):
   ```env
   DISCORD_TOKEN=ваш_токен_бота
   DISCORD_GUILD_ID=
   ```
3. Запустите:
   * **На Windows**: двойным кликом по `start-docker.bat`, **или**
   * **В терминале** (Windows / Linux / macOS):
     ```bash
     docker compose up -d --build
     ```

Полезные команды Docker:
```bash
docker compose logs -f        # просмотр логов в реальном времени
docker compose restart        # перезапуск
docker compose down           # остановка
docker compose up -d --build  # обновление после изменений
```

История воспроизведения и хэш команд сохраняются в папке `./data`.

---

### Способ B: В 1 клик на Windows без Docker

1. Скачайте/распакуйте проект в любую папку.
2. Запустите `start-bot.bat`.
3. Скрипт сам:
   * проверит наличие **Node.js 20+** (и при необходимости предложит установить через `winget`);
   * установит зависимости (`npm install --omit=dev`);
   * создаст `.env` и попросит вставить `DISCORD_TOKEN` прямо в окне;
   * скачает `yt-dlp.exe` при первом запуске и сам зарегистрирует slash-команды в Discord.

---

### Способ C: Ручной запуск (Linux / Windows)

Требуется **Node.js 20+**.

```bash
npm install --omit=dev
cp .env.example .env   # на Windows: Copy-Item .env.example .env
# Заполните DISCORD_TOKEN в .env
npm start
```

Дополнительные команды:
* `npm run health` — диагностика Discord, FFmpeg, yt-dlp, поиска, потоков, Autoplay и Spotify;
* `npm run deploy` — принудительная перерегистрация slash-команд (требует `DISCORD_CLIENT_ID` в `.env`);
* `npm run dev` — запуск с автоперезапуском при изменении файлов.

---

## Важные примечания

* **Не запускайте два экземпляра бота с одним и тем же `DISCORD_TOKEN` одновременно** на разных ПК или терминалах — это вызовет конфликт голосового соединения и очередей.
* **YouTube cookies**: для большинства видео cookies не нужны. Если YouTube начнёт требовать вход или подтверждение возраста, укажите в `.env` либо `YTDLP_COOKIES_FROM_BROWSER=edge` (на Windows, закрыв браузер перед запуском), либо путь к файлу `YTDLP_COOKIES=./youtube-cookies.txt` (в `docker-compose.yml` для этого есть готовый закомментированный volume).
