// Discord Music Bot — Health Check
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';
import { Client, GatewayIntentBits } from 'discord.js';
import { config, assertBotConfig } from './config.js';
import {
  ensureYtdlp,
  extractYoutubeVideoId,
  fetchYoutubeMusicRadio,
  getStreamInfo,
  resolveYoutubeItems,
  warmVisitorData
} from './youtube.js';
import { spotifyToSearchQueries } from './spotify.js';

function resolveFfmpegPath() {
  if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) {
    return process.env.FFMPEG_PATH;
  }
  if (process.platform === 'linux') {
    if (fs.existsSync('/usr/bin/ffmpeg')) return '/usr/bin/ffmpeg';
    if (fs.existsSync('/usr/local/bin/ffmpeg')) return '/usr/local/bin/ffmpeg';
  }
  return ffmpegPath;
}

async function checkHealth() {
  console.log('=== Проверка работоспособности Discord Music Bot ===\n');
  let hasErrors = false;

  // 1. Конфигурация
  console.log('1. Проверка переменных окружения (.env):');
  try {
    assertBotConfig({ requireToken: true });
    console.log('   [OK] DISCORD_TOKEN задан');
  } catch (error) {
    console.error('   [FAIL] Ошибка конфигурации:', error.message);
    hasErrors = true;
  }

  // 2. Авторизация в Discord
  if (config.token && config.token !== 'your_bot_token_here') {
    console.log('\n2. Проверка подключения к Discord Gateway:');
    const testClient = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates]
    });

    try {
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          testClient.destroy().catch(() => {});
          reject(new Error('Таймаут подключения к Discord Gateway (10 сек)'));
        }, 10_000);

        testClient.once('clientReady', () => {
          clearTimeout(timeout);
          console.log(`   [OK] Вход выполнен как: ${testClient.user?.tag} (ID: ${testClient.user?.id})`);
          testClient.destroy().then(resolve).catch(resolve);
        });

        testClient.login(config.token).catch((err) => {
          clearTimeout(timeout);
          reject(err);
        });
      });
    } catch (err) {
      console.error('   [FAIL] Не удалось авторизоваться в Discord:', err.message);
      hasErrors = true;
    }
  } else {
    console.log('\n2. Проверка подключения к Discord Gateway: [SKIP] (токен не заполнен)');
  }

  // 3. FFmpeg
  console.log('\n3. Проверка FFmpeg:');
  const resolvedFfmpeg = resolveFfmpegPath();
  if (resolvedFfmpeg && fs.existsSync(resolvedFfmpeg)) {
    try {
      const ffmpegVersion = await new Promise((resolve, reject) => {
        const proc = spawn(resolvedFfmpeg, ['-version']);
        let output = '';
        const timeout = setTimeout(() => {
          proc.kill();
          reject(new Error('FFmpeg не ответил вовремя'));
        }, 5_000);

        proc.stdout.on('data', (d) => { output += d.toString(); });
        proc.on('close', (code) => {
          clearTimeout(timeout);
          if (code === 0) resolve(output.split('\n')[0]);
          else reject(new Error(`Exit code ${code}`));
        });
        proc.on('error', (err) => {
          clearTimeout(timeout);
          reject(err);
        });
      });
      console.log(`   [OK] FFmpeg доступен: ${ffmpegVersion}`);
    } catch (err) {
      console.error('   [FAIL] Ошибка запуска FFmpeg:', err.message);
      hasErrors = true;
    }
  } else {
    console.error(`   [FAIL] FFmpeg не найден по пути: ${resolvedFfmpeg}`);
    hasErrors = true;
  }

  // 4. yt-dlp
  console.log('\n4. Проверка yt-dlp:');
  try {
    const ytdlp = await ensureYtdlp();
    const version = await ytdlp.execPromise(['--version']);
    console.log(`   [OK] yt-dlp инициализирован. Версия: ${version.trim()}`);
  } catch (err) {
    console.error('   [FAIL] Не удалось инициализировать или запустить yt-dlp:', err.message);
    hasErrors = true;
  }

  // 5. Поиск YouTube
  console.log('\n5. Тест поиска трека на YouTube:');
  const testQuery = 'Never Gonna Give You Up';
  let resolvedUrl = null;
  try {
    await warmVisitorData();
    const t0 = Date.now();
    const tracks = await resolveYoutubeItems(testQuery, 'HealthCheck', { limit: 1, timeoutMs: 10_000 });
    const searchDuration = Date.now() - t0;
    if (tracks.length > 0 && tracks[0].url) {
      resolvedUrl = tracks[0].url;
      console.log(`   [OK] Найден трек за ${searchDuration}ms: "${tracks[0].title}" (${resolvedUrl})`);
    } else {
      console.error('   [FAIL] Поиск не вернул результатов.');
      hasErrors = true;
    }
  } catch (err) {
    console.error('   [FAIL] Ошибка поиска:', err.message);
    hasErrors = true;
  }

  // 6. Прямой аудиопоток + Autoplay Radio
  if (resolvedUrl) {
    console.log('\n6. Тест извлечения аудиопотока (getStreamInfo) и Autoplay Radio:');
    try {
      const t0 = Date.now();
      const info = await getStreamInfo(resolvedUrl, { timeoutMs: 15_000 });
      if (info?.streamUrl?.startsWith('http')) {
        console.log(`   [OK] Аудиопоток получен за ${Date.now() - t0}ms (itag: ${info.itag || '?'}, ${info.mimeType?.split(';')[0] || 'audio'})`);
      } else {
        console.error('   [FAIL] Не удалось получить валидный URL потока.');
        hasErrors = true;
      }
    } catch (err) {
      console.error('   [FAIL] Ошибка получения потока:', err.message);
      hasErrors = true;
    }

    try {
      const vid = extractYoutubeVideoId(resolvedUrl);
      const t1 = Date.now();
      const radio = await fetchYoutubeMusicRadio(vid, 'HealthCheck');
      if (radio.length > 0) {
        console.log(`   [OK] YouTube Music Radio вернул ${radio.length} рекомендаций за ${Date.now() - t1}ms`);
      } else {
        console.warn('   [WARN] YouTube Music Radio вернул 0 треков');
      }
    } catch (err) {
      console.warn('   [WARN] Ошибка теста Autoplay Radio:', err.message);
    }
  }

  // 7. Spotify
  console.log('\n7. Тест парсинга ссылки Spotify:');
  const testSpotifyUrl = 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT';
  try {
    const spotifyResults = await spotifyToSearchQueries(testSpotifyUrl);
    if (Array.isArray(spotifyResults) && spotifyResults.length > 0) {
      console.log(`   [OK] Spotify трек распознан: "${spotifyResults[0].title}"`);
    } else {
      console.error('   [FAIL] Spotify не вернул информацию о треке.');
      hasErrors = true;
    }
  } catch (err) {
    console.error('   [FAIL] Ошибка парсинга Spotify:', err.message);
    hasErrors = true;
  }

  console.log('\n===========================================');
  if (hasErrors) {
    console.log('Итог: найдены ошибки. Проверьте сообщения выше.');
    process.exit(1);
  } else {
    console.log('Итог: все компоненты бота работают исправно!');
    process.exit(0);
  }
}

checkHealth().catch((err) => {
  console.error('Неожиданная ошибка при проверке:', err);
  process.exit(1);
});
