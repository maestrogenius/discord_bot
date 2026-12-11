// Discord Music Bot — Fast YouTube InnerTube + yt-dlp Fallback
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ytdlpWrapModule from 'yt-dlp-wrap';
import { config } from './config.js';

const YTDlpWrap = ytdlpWrapModule.default ?? ytdlpWrapModule;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const defaultYtdlpPath = path.join(projectRoot, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
const defaultResolveTimeoutMs = 10_000;
const defaultStreamTimeoutMs = 15_000;
const slowOperationThresholdMs = 5_000;

const DEFAULT_WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const VISIONOS_UA = 'com.apple.Safari.WebKit.Networking/8619.1.26.30.7 CFNetwork/1568.100.1 Darwin/24.0.0';

const searchCache = new Map();
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1_000;
const MAX_SEARCH_CACHE_SIZE = 300;
const inFlightSearchRequests = new Map();

const streamUrlCache = new Map();
const STREAM_CACHE_DEFAULT_TTL_MS = 3.5 * 60 * 60 * 1_000;
const MAX_STREAM_CACHE_SIZE = 500;
const inFlightStreamRequests = new Map();

const VISITOR_DATA_TTL_MS = 30 * 60 * 1_000;
let cachedVisitorData = null;
let visitorDataFetchedAt = 0;
let visitorDataPromise = null;

function setLruCache(map, key, value, maxSize) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
  map.set(key, value);
}

function parseStreamExpiryMs(streamUrl) {
  try {
    const parsed = new URL(streamUrl);
    const expireSec = Number.parseInt(parsed.searchParams.get('expire') || '', 10);
    if (Number.isFinite(expireSec) && expireSec > 0) {
      return Math.min(expireSec * 1000 - 120_000, Date.now() + 4.5 * 3600_000);
    }
  } catch {}
  return Date.now() + STREAM_CACHE_DEFAULT_TTL_MS;
}

export function invalidateStreamUrl(url) {
  if (!url) return;
  const normalized = normalizeYoutubeInput(url);
  streamUrlCache.delete(url);
  streamUrlCache.delete(normalized);
}

let ytdlp;

function resolveDefaultYtdlpPath() {
  if (process.platform === 'linux') {
    if (fs.existsSync('/usr/local/bin/yt-dlp')) return '/usr/local/bin/yt-dlp';
    if (fs.existsSync('/usr/bin/yt-dlp')) return '/usr/bin/yt-dlp';
  }
  return defaultYtdlpPath;
}

export async function ensureYtdlp() {
  const binaryPath = config.ytdlpPath || resolveDefaultYtdlpPath();

  if (!fs.existsSync(binaryPath)) {
    await YTDlpWrap.downloadFromGithub(binaryPath);
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(binaryPath, 0o755);
      } catch {}
    }
  }

  ytdlp = new YTDlpWrap(binaryPath);
  return ytdlp;
}

export function getYtdlp() {
  if (!ytdlp) {
    throw new Error('yt-dlp is not initialized');
  }

  return ytdlp;
}

export async function warmVisitorData() {
  try {
    await getVisitorData();
  } catch {
    // Non-fatal warmup
  }
}

async function getVisitorData(forceRefresh = false) {
  if (!forceRefresh && cachedVisitorData && Date.now() - visitorDataFetchedAt < VISITOR_DATA_TTL_MS) {
    return cachedVisitorData;
  }
  if (visitorDataPromise && !forceRefresh) {
    return visitorDataPromise;
  }

  visitorDataPromise = (async () => {
    const endpoints = [
      'https://www.youtube.com/sw.js_data',
      'https://www.youtube.com/'
    ];

    for (const endpoint of endpoints) {
      try {
        const res = await fetch(endpoint, {
          headers: { 'User-Agent': DEFAULT_WEB_UA },
          signal: AbortSignal.timeout(4500)
        });
        if (!res.ok) continue;
        const text = await res.text();
        const match = text.match(/"visitorData"\s*:\s*"([^"]+)"/) || text.match(/(Cg[a-zA-Z0-9%_-]{15,})/);
        if (match?.[1]) {
          cachedVisitorData = match[1];
          visitorDataFetchedAt = Date.now();
          return cachedVisitorData;
        }
      } catch {}
    }

    return cachedVisitorData;
  })().finally(() => {
    visitorDataPromise = null;
  });

  return visitorDataPromise;
}

function spawnYtdlp(args, signal = null) {
  return new Promise((resolve, reject) => {
    let stdoutData = '';
    let stderrData = '';
    const emitter = getYtdlp().exec(args, signal ? { signal } : undefined);

    if (emitter.ytDlpProcess?.pid) {
      try {
        os.setPriority(emitter.ytDlpProcess.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {}
    }

    emitter.ytDlpProcess?.stdout?.on('data', (chunk) => {
      stdoutData += chunk;
    });

    emitter.ytDlpProcess?.stderr?.on('data', (chunk) => {
      stderrData += chunk;
    });

    emitter.on('error', (err) => reject(err));

    const onAbort = () => {
      try { emitter.ytDlpProcess?.kill('SIGKILL'); } catch {}
      reject(new Error('Operation aborted'));
    };

    emitter.on('close', (code) => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      if (code === 0 || stdoutData.trim().length > 0) {
        resolve(stdoutData);
      } else {
        const err = new Error(stderrData.trim() || `yt-dlp exited with code ${code}`);
        reject(err);
      }
    });

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export function isUrl(value) {
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

function logSlowOperation(label, startedAt) {
  const durationMs = Date.now() - startedAt;

  if (durationMs >= slowOperationThresholdMs) {
    console.warn(`[perf] Slow operation ${label}: ${durationMs}ms`);
  }
}

function withTimeout(promiseFactory, timeoutMs, label) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promiseFactory(null);
  }

  const controller = new AbortController();
  let timeoutId;

  const operationPromise = Promise.resolve().then(() => promiseFactory(controller.signal));
  operationPromise.catch(() => {});

  return Promise.race([
    operationPromise,
    new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        controller.abort();
        reject(new Error(`${label} timed out after ${timeoutMs}ms`));
      }, timeoutMs).unref();
    })
  ]).finally(() => clearTimeout(timeoutId));
}

let browserCookiesDisabled = false;

function hasCookieConfig() {
  return Boolean(config.ytdlpCookies || (!browserCookiesDisabled && config.ytdlpCookiesFromBrowser));
}

function isCookieReadError(error) {
  const message = error instanceof Error ? `${error.message}\n${error.stack || ''}` : String(error);

  return message.includes('cookies database')
    || message.includes('Could not copy Chrome cookie database')
    || message.includes('could not find')
    || message.includes('cookie database');
}

function getCommonYtdlpArgs(includeCookies = true) {
  const args = [
    '--no-warnings',
    '--no-update',
    '--no-check-certificates',
    '--js-runtimes',
    'node'
  ];

  if (includeCookies) {
    if (config.ytdlpCookies) {
      args.push('--cookies', config.ytdlpCookies);
    } else if (config.ytdlpCookiesFromBrowser && !browserCookiesDisabled) {
      args.push('--cookies-from-browser', config.ytdlpCookiesFromBrowser);
    }
  }

  return args;
}

async function execYtdlp(args, options = {}, includeCookies = true) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : defaultStreamTimeoutMs;

  try {
    return await withTimeout(
      (signal) => spawnYtdlp([...args, ...getCommonYtdlpArgs(includeCookies)], signal),
      timeoutMs,
      'yt-dlp command'
    );
  } catch (error) {
    if (includeCookies && hasCookieConfig() && isCookieReadError(error)) {
      if (config.ytdlpCookiesFromBrowser && !browserCookiesDisabled) {
        browserCookiesDisabled = true;
        console.warn(`[yt-dlp] Browser cookies (${config.ytdlpCookiesFromBrowser}) failed. Disabled browser cookies.`);
      }
      return withTimeout(
        (signal) => spawnYtdlp([...args, ...getCommonYtdlpArgs(false)], signal),
        timeoutMs,
        'yt-dlp command'
      );
    }

    throw error;
  }
}

async function getVideoInfo(args, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : defaultResolveTimeoutMs;
  const startedAt = Date.now();
  const isSearch = args.some((arg) => typeof arg === 'string' && arg.startsWith('ytsearch'));

  if (isSearch) {
    try {
      return await withTimeout(
        (signal) => getVideoInfoFromCommand([...args, ...getCommonYtdlpArgs(true)], signal),
        timeoutMs,
        'yt-dlp search lookup'
      );
    } catch (error) {
      if (hasCookieConfig()) {
        return await withTimeout(
          (signal) => getVideoInfoFromCommand([...args, ...getCommonYtdlpArgs(false)], signal),
          timeoutMs,
          'yt-dlp search lookup fallback'
        );
      }
      throw error;
    }
  }

  const clientProfiles = [
    [],
    ['--extractor-args', 'youtube:player_client=visionos'],
    ['--extractor-args', 'youtube:player_client=android']
  ];

  let lastError = null;

  for (const clientArgs of clientProfiles) {
    try {
      return await withTimeout(
        (signal) => getVideoInfoFromCommand([...args, ...clientArgs, ...getCommonYtdlpArgs(true)], signal),
        timeoutMs,
        'yt-dlp metadata lookup'
      );
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('This playlist type is unviewable') || isPermanentVideoError(message)) {
        break;
      }

      if (hasCookieConfig()) {
        try {
          return await withTimeout(
            (signal) => getVideoInfoFromCommand([...args, ...clientArgs, ...getCommonYtdlpArgs(false)], signal),
            timeoutMs,
            'yt-dlp metadata lookup'
          );
        } catch (cookieErr) {
          lastError = cookieErr;
        }
      }
    }
  }

  const finalMsg = lastError instanceof Error ? lastError.message.split('\n').find((l) => l.includes('ERROR:')) || lastError.message.split('\n').at(-1) : String(lastError);
  if (isPermanentVideoError(finalMsg)) {
    console.warn(`[yt-dlp] Unavailable/restricted: ${finalMsg}`);
  } else {
    logSlowOperation('yt-dlp metadata lookup failed', startedAt);
    console.error('[getVideoInfo] Failed to fetch metadata:', finalMsg);
  }
  throw lastError;
}

async function getVideoInfoFromCommand(args, signal = null) {
  const output = await spawnYtdlp(args, signal);
  const normalizedOutput = output.trim();

  if (!normalizedOutput) {
    throw new Error('yt-dlp did not return metadata');
  }

  try {
    return JSON.parse(normalizedOutput);
  } catch {
    const entries = normalizedOutput
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));

    if (entries.length === 0) {
      throw new Error('yt-dlp did not return metadata entries');
    }

    return entries;
  }
}

function parseDurationToSeconds(durationStr) {
  if (!durationStr || typeof durationStr !== 'string') return null;
  const parts = durationStr.trim().split(':').map(Number);
  if (parts.some(Number.isNaN)) return null;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 1) return parts[0];
  return null;
}

function cleanAuthorName(author) {
  if (!author) return null;
  return String(author).replace(/ - Topic$/i, '').trim() || null;
}

function isPermanentVideoError(message) {
  const lower = String(message || '').toLowerCase();
  return lower.includes('blocked due to')
    || lower.includes('claimed content')
    || lower.includes('copyright')
    || lower.includes('account associated with this video has been terminated')
    || lower.includes('no longer available')
    || lower.includes('video unavailable')
    || lower.includes('this video is not available')
    || lower.includes('this video has been removed')
    || lower.includes('private video')
    || lower.includes('confirm your age')
    || lower.includes('sign in to confirm')
    || lower.includes('заблокировано')
    || lower.includes('удален')
    || lower.includes('недоступно');
}

/**
 * Fast direct InnerTube VISIONOS /player lookup (~250ms).
 * Returns both streamInfo (audio-only Opus 251 preferred) and video metadata!
 */
async function fetchVisionOsPlayer(videoId, timeoutMs = 4500) {
  if (!videoId) return null;

  let visitorData = await getVisitorData();
  if (!visitorData) return null;

  const callPlayer = async (vData) => {
    const res = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': VISIONOS_UA,
        'X-Goog-Visitor-Id': vData
      },
      body: JSON.stringify({
        videoId,
        context: {
          client: {
            clientName: 'VISIONOS',
            clientVersion: '0.1',
            osName: 'visionOS',
            osVersion: '2.0',
            visitorData: vData,
            hl: 'ru',
            gl: 'RU'
          }
        }
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });

    if (!res.ok) return null;
    return res.json();
  };

  let data = await callPlayer(visitorData);
  const status = data?.playabilityStatus?.status;
  if (status !== 'OK' && Date.now() - visitorDataFetchedAt > 60_000) {
    visitorData = await getVisitorData(true);
    if (visitorData) {
      data = await callPlayer(visitorData);
    }
  }

  if (!data || data?.playabilityStatus?.status !== 'OK') {
    const reason = data?.playabilityStatus?.reason || '';
    const pStatus = data?.playabilityStatus?.status || '';
    if (
      (pStatus === 'ERROR' || pStatus === 'UNPLAYABLE') &&
      reason &&
      isPermanentVideoError(reason) &&
      !reason.toLowerCase().includes('войдите') &&
      !reason.toLowerCase().includes('sign in')
    ) {
      const err = new Error(`Video unavailable: ${reason}`);
      err.isPermanent = true;
      throw err;
    }
    return null;
  }

  const adaptive = data.streamingData?.adaptiveFormats || [];
  const audioFormats = adaptive.filter((f) => f?.mimeType?.startsWith('audio/') && f.url);
  if (audioFormats.length === 0) {
    return null;
  }

  // Prefer Opus WebM (251 > 250 > 249), then AAC M4A (140), then highest bitrate audio
  const preferredItags = [251, 250, 249, 140, 139];
  let chosen = null;
  for (const itag of preferredItags) {
    chosen = audioFormats.find((f) => Number(f.itag) === itag);
    if (chosen) break;
  }
  if (!chosen) {
    chosen = [...audioFormats].sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0))[0];
  }

  if (!chosen?.url) return null;

  const vd = data.videoDetails || {};
  const title = vd.title || null;
  const rawAuthor = vd.author || null;
  const artist = (title ? extractArtistFromTitle(title) : null) || cleanAuthorName(rawAuthor);
  const durationSec = Number(vd.lengthSeconds);
  const thumbs = vd.thumbnail?.thumbnails;
  const thumbnail = (Array.isArray(thumbs) && thumbs.length > 0 ? thumbs.at(-1)?.url : null)
    || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

  const contentLength = Number.parseInt(chosen.contentLength || '', 10);
  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;

  return {
    streamInfo: {
      streamUrl: chosen.url,
      mimeType: chosen.mimeType || 'audio/webm',
      itag: Number(chosen.itag) || null,
      contentLength: Number.isFinite(contentLength) && contentLength > 0 ? contentLength : null,
      expiresAt: parseStreamExpiryMs(chosen.url),
      videoId,
      sourceUrl: watchUrl,
      httpHeaders: null
    },
    track: {
      title: title || watchUrl,
      url: watchUrl,
      duration: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : null,
      thumbnail,
      artist: artist || null,
      httpHeaders: null,
      sourcePlaylistTitle: null
    }
  };
}

function parseYtmBylineRuns(runs, lengthText = null) {
  if (!Array.isArray(runs)) {
    return { artist: null, album: null, year: null, duration: parseDurationToSeconds(lengthText), isOfficialMusic: false };
  }

  const artistParts = [];
  let album = null;
  let year = null;
  let duration = parseDurationToSeconds(lengthText);
  let isOfficialMusic = false;

  for (const run of runs) {
    const text = run?.text?.trim();
    if (!text || text === '•' || text === ',' || text === '&' || text === 'и') continue;

    const pageType = run?.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs
      ?.browseEndpointContextMusicConfig?.pageType;

    if (pageType === 'MUSIC_PAGE_TYPE_ARTIST') {
      artistParts.push(text);
      isOfficialMusic = true;
    } else if (pageType === 'MUSIC_PAGE_TYPE_ALBUM') {
      album = text;
      isOfficialMusic = true;
    } else if (/^(19|20)\d{2}$/.test(text)) {
      year = Number.parseInt(text, 10);
    } else if (/^\d+:\d{2}(:\d{2})?$/.test(text)) {
      duration = parseDurationToSeconds(text);
    }
  }

  let artist = artistParts.length > 0 ? artistParts.join(', ') : null;
  if (!artist) {
    // Fallback for shortByline or non-linked byline
    const joined = runs.map((r) => r?.text || '').join('').split('•')[0]?.trim();
    if (joined && !/^(песня|видео|song|video|views|просмотр)/i.test(joined)) {
      artist = cleanAuthorName(joined);
    }
  }

  return { artist, album, year, duration, isOfficialMusic };
}

/**
 * Fetches YouTube Music Radio ("RDAMVM<videoId>") directly via InnerTube WEB_REMIX.
 * Returns up to ~50 curated music recommendations with clean artist, album, year, duration.
 */
export async function fetchYoutubeMusicRadio(videoId, requestedBy = 'Autoplay', options = {}) {
  if (!videoId) return [];
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 4500;

  try {
    const res = await fetch('https://music.youtube.com/youtubei/v1/next?prettyPrint=false', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': DEFAULT_WEB_UA
      },
      body: JSON.stringify({
        videoId,
        playlistId: `RDAMVM${videoId}`,
        isAudioOnly: true,
        context: {
          client: {
            clientName: 'WEB_REMIX',
            clientVersion: '1.20250101.01.00',
            hl: 'ru',
            gl: 'RU'
          }
        }
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });

    if (!res.ok) return [];
    const data = await res.json();
    const tabs = data?.contents?.singleColumnMusicWatchNextResultsRenderer
      ?.tabbedRenderer?.watchNextTabbedResultsRenderer?.tabs || [];
    const contents = tabs[0]?.tabRenderer?.content?.musicQueueRenderer
      ?.content?.playlistPanelRenderer?.contents || [];

    const tracks = [];
    for (let idx = 0; idx < contents.length; idx += 1) {
      const pvr = contents[idx]?.playlistPanelVideoRenderer;
      if (!pvr?.videoId) continue;

      const candId = pvr.videoId;
      const title = pvr.title?.runs?.map((r) => r.text).join('').trim();
      if (!title) continue;

      const longInfo = parseYtmBylineRuns(pvr.longBylineText?.runs, pvr.lengthText?.runs?.[0]?.text);
      const shortArtist = pvr.shortBylineText?.runs?.map((r) => r.text).join('').trim() || null;
      const artist = longInfo.artist || cleanAuthorName(shortArtist) || extractArtistFromTitle(title);
      const duration = longInfo.duration || parseDurationToSeconds(pvr.lengthText?.runs?.map((r) => r.text).join(''));
      const thumbnail = pvr.thumbnail?.thumbnails?.at(-1)?.url || `https://i.ytimg.com/vi/${candId}/hqdefault.jpg`;

      tracks.push({
        videoId: candId,
        title: artist && !title.toLowerCase().includes(artist.toLowerCase()) ? `${artist} - ${title}` : title,
        rawTitle: title,
        url: `https://www.youtube.com/watch?v=${candId}`,
        duration,
        thumbnail,
        artist: artist || null,
        album: longInfo.album || null,
        year: longInfo.year || null,
        isOfficialMusic: longInfo.isOfficialMusic,
        radioRank: idx,
        source: 'ytm_radio',
        httpHeaders: null,
        sourcePlaylistTitle: null,
        requestedBy
      });
    }

    return tracks;
  } catch {
    return [];
  }
}

export async function resolveYoutubeRadio(videoId, requestedBy = 'Autoplay', options = {}) {
  return fetchYoutubeMusicRadio(videoId, requestedBy, options);
}

/**
 * Fallback related videos from standard YouTube /next when YTM radio isn't available.
 */
export async function fetchYoutubeNextRelated(videoId, requestedBy = 'Autoplay', options = {}) {
  if (!videoId) return [];
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 4500;

  try {
    const res = await fetch('https://www.youtube.com/youtubei/v1/next?prettyPrint=false', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': DEFAULT_WEB_UA
      },
      body: JSON.stringify({
        videoId,
        playlistId: `RD${videoId}`,
        context: {
          client: {
            clientName: 'WEB',
            clientVersion: '2.20250101.00.00',
            hl: 'ru',
            gl: 'RU'
          }
        }
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });

    if (!res.ok) return [];
    const data = await res.json();

    const tracks = [];
    const playlistItems = data?.contents?.twoColumnWatchNextResults?.playlist?.playlist?.contents || [];
    for (let idx = 0; idx < playlistItems.length; idx += 1) {
      const pvr = playlistItems[idx]?.playlistPanelVideoRenderer;
      if (!pvr?.videoId) continue;
      const title = pvr.title?.runs?.map((r) => r.text).join('').trim();
      const artist = cleanAuthorName(pvr.shortBylineText?.runs?.map((r) => r.text).join('').trim())
        || extractArtistFromTitle(title);
      const duration = parseDurationToSeconds(pvr.lengthText?.simpleText || pvr.lengthText?.runs?.[0]?.text);
      tracks.push({
        videoId: pvr.videoId,
        title: title || pvr.videoId,
        url: `https://www.youtube.com/watch?v=${pvr.videoId}`,
        duration,
        thumbnail: pvr.thumbnail?.thumbnails?.at(-1)?.url || `https://i.ytimg.com/vi/${pvr.videoId}/hqdefault.jpg`,
        artist: artist || null,
        radioRank: idx,
        source: 'yt_next',
        httpHeaders: null,
        sourcePlaylistTitle: null,
        requestedBy
      });
    }

    return tracks;
  } catch {
    return [];
  }
}

/**
 * Fast YouTube Music search (Songs shelf first, great for Spotify matching & official audio).
 */
export async function searchYoutubeMusicHttp(query, limit = 5, requestedBy = null, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 4500;
  const body = {
    query,
    context: {
      client: {
        clientName: 'WEB_REMIX',
        clientVersion: '1.20250101.01.00',
        hl: 'ru',
        gl: 'RU'
      }
    }
  };

  if (options.songsOnly) {
    body.params = 'EgWKAQIIAWoKEAMQBBAJEAoQBQ%3D%3D';
  }

  const res = await fetch('https://music.youtube.com/youtubei/v1/search?prettyPrint=false', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': DEFAULT_WEB_UA
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs)
  });

  if (!res.ok) {
    throw new Error(`YTM HTTP search returned status ${res.status}`);
  }

  const data = await res.json();
  const sections = data?.contents?.tabbedSearchResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents || [];
  const tracks = [];
  const seenIds = new Set();

  for (const section of sections) {
    const shelf = section.musicShelfRenderer;
    if (!shelf?.contents) continue;

    for (const entry of shelf.contents) {
      const mrl = entry.musicResponsiveListItemRenderer;
      if (!mrl) continue;

      const videoId = mrl.playlistItemData?.videoId
        || mrl.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint?.videoId;
      if (!videoId || seenIds.has(videoId)) continue;

      const col0Runs = mrl.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs;
      const col1Runs = mrl.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs;
      const rawTitle = col0Runs?.map((r) => r.text).join('').trim();
      if (!rawTitle) continue;

      const meta = parseYtmBylineRuns(col1Runs);
      const artist = meta.artist || extractArtistFromTitle(rawTitle);
      const thumbnail = mrl.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails?.at(-1)?.url
        || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

      seenIds.add(videoId);
      tracks.push({
        title: artist && !rawTitle.toLowerCase().includes(artist.toLowerCase()) ? `${artist} - ${rawTitle}` : rawTitle,
        rawTitle,
        url: `https://www.youtube.com/watch?v=${videoId}`,
        duration: meta.duration,
        thumbnail,
        artist: artist || null,
        album: meta.album || null,
        year: meta.year || null,
        httpHeaders: null,
        sourcePlaylistTitle: null,
        requestedBy
      });

      if (tracks.length >= limit) return tracks;
    }
  }

  return tracks;
}

export async function searchYoutubeHttp(query, limit = 1, requestedBy = null) {
  const startedAt = Date.now();
  const res = await fetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': DEFAULT_WEB_UA
    },
    body: JSON.stringify({
      query,
      context: {
        client: {
          clientName: 'WEB',
          clientVersion: '2.20250101.00.00',
          hl: 'ru',
          gl: 'RU'
        }
      }
    }),
    signal: AbortSignal.timeout(5500)
  });

  if (!res.ok) {
    throw new Error(`InnerTube HTTP search returned status ${res.status}`);
  }

  const data = await res.json();
  const sectionContents = data.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
  const itemSection = sectionContents.find((s) => s.itemSectionRenderer)?.itemSectionRenderer?.contents || [];

  const tracks = [];
  for (const item of itemSection) {
    const v = item.videoRenderer;
    if (!v?.videoId) continue;

    const videoId = v.videoId;
    const title = v.title?.runs?.[0]?.text || query;
    const duration = parseDurationToSeconds(v.lengthText?.simpleText);
    const uploader = v.ownerText?.runs?.[0]?.text || null;
    const artist = extractArtistFromTitle(title) || cleanAuthorName(uploader);
    const thumbnail = v.thumbnail?.thumbnails?.at(-1)?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

    tracks.push({
      title,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      duration,
      thumbnail,
      artist,
      httpHeaders: null,
      sourcePlaylistTitle: null,
      requestedBy
    });

    if (tracks.length >= limit) break;
  }

  if (tracks.length === 0) {
    throw new Error(`InnerTube HTTP search returned no results for: ${query}`);
  }

  logSlowOperation(`searchYoutubeHttp ("${query}")`, startedAt);
  return tracks;
}

export async function resolveYoutubeItems(query, requestedBy, options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 1;
  const normalizedQuery = normalizeYoutubeInput(query);
  const youtubePlaylist = isYoutubePlaylistUrl(normalizedQuery);
  const shouldReturnMultiple = !isUrl(normalizedQuery) && limit > 1;

  // Reuse cached search/lookup results even when asking for a smaller limit
  const cacheKey = `${normalizedQuery}_${youtubePlaylist}`;
  const cachedEntry = searchCache.get(cacheKey);
  if (
    cachedEntry &&
    Date.now() - cachedEntry.timestamp < SEARCH_CACHE_TTL_MS &&
    (youtubePlaylist || cachedEntry.tracks.length >= limit || cachedEntry.complete)
  ) {
    setLruCache(searchCache, cacheKey, cachedEntry, MAX_SEARCH_CACHE_SIZE);
    const sliced = youtubePlaylist ? cachedEntry.tracks.slice(0, limit) : cachedEntry.tracks.slice(0, limit);
    return sliced.map((track) => ({ ...track, requestedBy }));
  }

  const inFlightKey = `${cacheKey}_${limit}_${Boolean(options.preferMusic)}`;
  if (inFlightSearchRequests.has(inFlightKey)) {
    const shared = await inFlightSearchRequests.get(inFlightKey);
    return shared.map((track) => ({ ...track, requestedBy }));
  }

  const workPromise = (async () => {
    // 1. Fast InnerTube VISIONOS single-video lookup (gets BOTH metadata + stream URL in ~250ms!)
    if (isUrl(normalizedQuery) && !youtubePlaylist) {
      const videoId = extractYoutubeVideoId(normalizedQuery);
      if (videoId) {
        try {
          const visionResult = await fetchVisionOsPlayer(videoId, Math.min(options.timeoutMs || 5000, 5000));
          if (visionResult?.track && visionResult?.streamInfo) {
            setLruCache(streamUrlCache, normalizedQuery, visionResult.streamInfo, MAX_STREAM_CACHE_SIZE);
            setLruCache(searchCache, cacheKey, {
              timestamp: Date.now(),
              complete: true,
              tracks: [visionResult.track]
            }, MAX_SEARCH_CACHE_SIZE);
            return [{ ...visionResult.track, requestedBy }];
          }
        } catch {
          // Fall through to yt-dlp
        }
      }
    }

    // 2. Fast HTTP InnerTube search for text queries
    if (!isUrl(normalizedQuery)) {
      const fetchLimit = Math.max(limit, 5);
      const lowerQuery = normalizedQuery.toLowerCase();
      const hasMusicKeywords = /\b(audio|official|lyrics|song|mix|radio|topic|remix|phonk|slowed|speed)\b/.test(lowerQuery)
        || lowerQuery.includes('радио')
        || lowerQuery.includes('песни')
        || lowerQuery.includes('ремикс');

      // Prefer YouTube Music Songs search when explicitly requested (e.g. Spotify track matching)
      if (options.preferMusic) {
        try {
          const ytmTracks = await searchYoutubeMusicHttp(normalizedQuery, fetchLimit, requestedBy, { songsOnly: true });
          if (ytmTracks.length > 0) {
            setLruCache(searchCache, cacheKey, {
              timestamp: Date.now(),
              complete: ytmTracks.length < fetchLimit,
              tracks: ytmTracks.map((t) => ({ ...t, requestedBy: null }))
            }, MAX_SEARCH_CACHE_SIZE);
            return ytmTracks.slice(0, limit);
          }
        } catch {}
      }

      try {
        const effectiveSearchQuery = `${normalizedQuery}${hasMusicKeywords ? '' : ' official audio'}`;
        const httpTracks = await searchYoutubeHttp(effectiveSearchQuery, fetchLimit, requestedBy);
        if (httpTracks.length > 0) {
          setLruCache(searchCache, cacheKey, {
            timestamp: Date.now(),
            complete: httpTracks.length < fetchLimit,
            tracks: httpTracks.map((t) => ({ ...t, requestedBy: null }))
          }, MAX_SEARCH_CACHE_SIZE);
          return httpTracks.slice(0, limit);
        }
      } catch (httpErr) {
        console.warn(`[resolveYoutubeItems] Fast HTTP search failed, falling back to yt-dlp: ${httpErr.message}`);
      }
    }

    // 3. yt-dlp fallback (and YouTube playlists)
    let effectiveSearchQuery = normalizedQuery;
    if (!isUrl(normalizedQuery)) {
      const lowerQuery = normalizedQuery.toLowerCase();
      const hasMusicKeywords = lowerQuery.includes('audio')
        || lowerQuery.includes('official')
        || lowerQuery.includes('lyrics')
        || lowerQuery.includes('song')
        || lowerQuery.includes('mix')
        || lowerQuery.includes('радио')
        || lowerQuery.includes('radio')
        || lowerQuery.includes('песни')
        || lowerQuery.includes('topic');
      effectiveSearchQuery = `ytsearch${limit}:${normalizedQuery}${hasMusicKeywords ? '' : ' official audio'}`;
    }

    const info = await getVideoInfo(
      isUrl(normalizedQuery) && youtubePlaylist
        ? [
          normalizedQuery,
          '--dump-single-json',
          '--flat-playlist',
          ...(Number.isInteger(options.limit) && options.limit > 0 ? ['--playlist-end', String(limit)] : [])
        ]
        : isUrl(normalizedQuery)
          ? [normalizedQuery, '--dump-single-json', '--no-playlist']
          : [effectiveSearchQuery, '--dump-single-json', '--flat-playlist']
    , options);

    const isUnavailablePlaylistEntry = (entry) => {
      if (!entry || !(entry.url || entry.webpage_url || entry.id)) return true;
      if (!entry.title) return true;
      const t = String(entry.title).trim();
      return t === '[Deleted video]' || t === '[Private video]';
    };

    let tracks = [];
    if (Array.isArray(info)) {
      tracks = selectEntries(info, youtubePlaylist, shouldReturnMultiple ? limit : 1)
        .filter((entry) => !isUnavailablePlaylistEntry(entry))
        .map((entry) => toTrack(entry, normalizedQuery, requestedBy));
    } else if (Array.isArray(info?.entries)) {
      tracks = selectEntries(info.entries, youtubePlaylist, shouldReturnMultiple ? limit : 1)
        .filter((entry) => !isUnavailablePlaylistEntry(entry))
        .map((entry) => toTrack(entry, normalizedQuery, requestedBy, youtubePlaylist ? info.title : null));
    } else if (info && (info.url || info.webpage_url || info.id)) {
      tracks = [toTrack(info, normalizedQuery, requestedBy)];
    }

    setLruCache(searchCache, cacheKey, {
      timestamp: Date.now(),
      complete: true,
      tracks: tracks.map((t) => ({ ...t, requestedBy: null }))
    }, MAX_SEARCH_CACHE_SIZE);

    return tracks;
  })();

  inFlightSearchRequests.set(inFlightKey, workPromise);
  try {
    return await workPromise;
  } finally {
    inFlightSearchRequests.delete(inFlightKey);
  }
}

export async function getYoutubePlaylistTitle(query, options = {}) {
  const normalizedQuery = normalizeYoutubeInput(query);

  if (!isYoutubePlaylistUrl(normalizedQuery)) {
    return null;
  }

  // Fast InnerTube browse (~120ms vs 3s yt-dlp)
  try {
    const parsed = new URL(normalizedQuery);
    const listId = parsed.searchParams.get('list');
    if (listId) {
      const res = await fetch('https://www.youtube.com/youtubei/v1/browse?prettyPrint=false', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': DEFAULT_WEB_UA },
        body: JSON.stringify({
          browseId: `VL${listId}`,
          context: { client: { clientName: 'WEB', clientVersion: '2.20250101.00.00', hl: 'ru', gl: 'RU' } }
        }),
        signal: AbortSignal.timeout(4000)
      });
      if (res.ok) {
        const data = await res.json();
        const title = data?.metadata?.playlistMetadataRenderer?.title
          || data?.header?.playlistHeaderRenderer?.title?.simpleText;
        if (typeof title === 'string' && title.trim()) {
          return title.trim();
        }
      }
    }
  } catch {}

  const info = await getVideoInfo([
    normalizedQuery,
    '--dump-single-json',
    '--flat-playlist',
    '--playlist-end',
    '1'
  ], options);

  return typeof info?.title === 'string' && info.title.trim() ? info.title.trim() : null;
}

function selectEntries(entries, includeAll, limit = 1) {
  return includeAll ? entries : entries.slice(0, limit);
}

export function isYoutubePlaylistUrl(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^www\./, '');

    if (!['youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(host)) {
      return false;
    }

    return url.pathname === '/playlist' && url.searchParams.has('list');
  } catch {
    return false;
  }
}

function normalizeYoutubeInput(value) {
  const trimmedValue = value.trim();

  try {
    const url = new URL(trimmedValue);
    const host = url.hostname.replace(/^www\./, '');

    if (!['youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be'].includes(host)) {
      return trimmedValue;
    }

    if (host === 'youtu.be') {
      const videoId = url.pathname.split('/').filter(Boolean)[0];
      return videoId ? `https://www.youtube.com/watch?v=${videoId}` : trimmedValue;
    }

    const videoId = url.searchParams.get('v');
    if (videoId) {
      return `https://www.youtube.com/watch?v=${videoId}`;
    }

    return trimmedValue;
  } catch {
    return trimmedValue;
  }
}

export function extractYoutubeVideoId(url) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.searchParams.has('v')) return parsed.searchParams.get('v');
    if (parsed.hostname === 'youtu.be') return parsed.pathname.slice(1);
    const seg = parsed.pathname.match(/\/(?:embed|shorts|live)\/([a-zA-Z0-9_-]{11})/);
    if (seg) return seg[1];
  } catch {
    const match = String(url).match(/(?:v=|\/|embed\/|shorts\/)([a-zA-Z0-9_-]{11})/);
    return match ? match[1] : null;
  }
  return null;
}

export function extractArtistFromTitle(title) {
  if (!title) return null;
  const match = String(title).match(/^([^\n]+?)\s+[\-\—\–\|]\s+([^\n]+)$/);
  if (match) {
    const candidateArtist = match[1].trim();
    if (candidateArtist.length >= 2 && candidateArtist.length <= 40 && !/^\d+$/.test(candidateArtist)) {
      return candidateArtist;
    }
  }
  return null;
}

function toTrack(entry, fallbackQuery, requestedBy, sourcePlaylistTitle = null) {
  const rawUrl = entry.webpage_url || entry.original_url || entry.url || (entry.id ? `https://www.youtube.com/watch?v=${entry.id}` : null);
  const validUrl = rawUrl ? normalizeYoutubeUrl(rawUrl) : (isUrl(fallbackQuery) ? fallbackQuery : null);
  const videoId = entry.id || extractYoutubeVideoId(validUrl);

  let thumbnail = entry.thumbnail;
  if (!thumbnail && Array.isArray(entry.thumbnails) && entry.thumbnails.length > 0) {
    thumbnail = entry.thumbnails[entry.thumbnails.length - 1]?.url || null;
  }
  if (!thumbnail && videoId) {
    thumbnail = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  }

  let artist = entry.artist;
  if (!artist && entry.title) {
    artist = extractArtistFromTitle(entry.title);
  }
  if (!artist) {
    artist = entry.uploader || entry.channel || null;
  }
  artist = cleanAuthorName(artist);

  return {
    title: entry.title || fallbackQuery,
    url: validUrl,
    duration: entry.duration,
    thumbnail: thumbnail || null,
    artist: artist || null,
    httpHeaders: entry.http_headers || entry.httpHeaders || null,
    sourcePlaylistTitle,
    requestedBy
  };
}

function normalizeYoutubeUrl(value) {
  if (isUrl(value)) return value;

  if (/^[a-zA-Z0-9_-]{11}$/.test(value)) {
    return `https://www.youtube.com/watch?v=${value}`;
  }

  return value;
}

/**
 * Extracts audio stream info ({ streamUrl, mimeType, contentLength, expiresAt, videoId, sourceUrl }).
 * Uses fast InnerTube VISIONOS (~250ms, audio-only itag 251 Opus) with automatic yt-dlp fallback.
 */
export async function getStreamInfo(url, options = {}) {
  const normalizedUrl = normalizeYoutubeInput(url);
  const cached = streamUrlCache.get(normalizedUrl);
  if (cached && Date.now() < cached.expiresAt) {
    setLruCache(streamUrlCache, normalizedUrl, cached, MAX_STREAM_CACHE_SIZE);
    return cached;
  }

  if (inFlightStreamRequests.has(normalizedUrl)) {
    return inFlightStreamRequests.get(normalizedUrl);
  }

  const workPromise = (async () => {
    const startedAt = Date.now();
    const videoId = extractYoutubeVideoId(normalizedUrl);

    // 1. Fast path: InnerTube VISIONOS (~250ms, returns Opus 251 audio-only + contentLength)
    if (videoId) {
      try {
        const visionResult = await fetchVisionOsPlayer(videoId, Math.min(options.timeoutMs || 5000, 5000));
        if (visionResult?.streamInfo?.streamUrl) {
          setLruCache(streamUrlCache, normalizedUrl, visionResult.streamInfo, MAX_STREAM_CACHE_SIZE);
          return visionResult.streamInfo;
        }
      } catch (err) {
        if (err?.isPermanent && !hasCookieConfig()) {
          throw err;
        }
        // Fall through to yt-dlp
      }
    }

    // 2. Fallback: yt-dlp (default client first for Opus 251, then visionos, then android)
    const formatArgs = ['-f', 'ba[acodec=opus]/ba/ba*/b/bestaudio/best', '-g', '--no-playlist'];
    const clientProfiles = [
      [normalizedUrl, ...formatArgs],
      [normalizedUrl, ...formatArgs, '--extractor-args', 'youtube:player_client=visionos'],
      [normalizedUrl, ...formatArgs, '--extractor-args', 'youtube:player_client=android']
    ];

    let lastError = null;

    for (const args of clientProfiles) {
      try {
        const output = await execYtdlp(args, options, true);
        const streamUrl = output.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
        if (streamUrl) {
          const info = buildStreamInfoFromUrl(streamUrl, normalizedUrl, videoId);
          setLruCache(streamUrlCache, normalizedUrl, info, MAX_STREAM_CACHE_SIZE);
          logSlowOperation('getStreamInfo (yt-dlp)', startedAt);
          return info;
        }
      } catch (error) {
        lastError = error;
        const message = error instanceof Error ? error.message : String(error);
        if (isPermanentVideoError(message)) {
          break;
        }
      }
    }

    if (hasCookieConfig() && !isPermanentVideoError(lastError?.message)) {
      for (const args of clientProfiles) {
        try {
          const output = await execYtdlp(args, options, false);
          const streamUrl = output.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
          if (streamUrl) {
            const info = buildStreamInfoFromUrl(streamUrl, normalizedUrl, videoId);
            setLruCache(streamUrlCache, normalizedUrl, info, MAX_STREAM_CACHE_SIZE);
            return info;
          }
        } catch (error) {
          lastError = error;
          const message = error instanceof Error ? error.message : String(error);
          if (isPermanentVideoError(message)) {
            break;
          }
        }
      }
    }

    const finalMsg = lastError instanceof Error ? lastError.message.split('\n').at(-1) : String(lastError);
    if (isPermanentVideoError(finalMsg)) {
      console.warn(`[getStreamInfo] Unavailable (${normalizedUrl}): ${finalMsg}`);
    } else {
      logSlowOperation('getStreamInfo failed', startedAt);
      console.error(`[getStreamUrl] Failed to extract stream URL for ${normalizedUrl}:`, finalMsg);
    }
    throw lastError;
  })();

  inFlightStreamRequests.set(normalizedUrl, workPromise);
  try {
    return await workPromise;
  } finally {
    inFlightStreamRequests.delete(normalizedUrl);
  }
}

function buildStreamInfoFromUrl(streamUrl, sourceUrl, videoId = null) {
  let mimeType = 'audio/webm';
  let contentLength = null;
  let itag = null;
  try {
    const parsed = new URL(streamUrl);
    const mime = parsed.searchParams.get('mime');
    if (mime) mimeType = mime;
    const clen = Number.parseInt(parsed.searchParams.get('clen') || '', 10);
    if (Number.isFinite(clen) && clen > 0) contentLength = clen;
    const itagNum = Number.parseInt(parsed.searchParams.get('itag') || '', 10);
    if (Number.isFinite(itagNum)) itag = itagNum;
  } catch {}

  return {
    streamUrl,
    mimeType,
    itag,
    contentLength,
    expiresAt: parseStreamExpiryMs(streamUrl),
    videoId: videoId || extractYoutubeVideoId(sourceUrl),
    sourceUrl,
    httpHeaders: null
  };
}

export async function getStreamUrl(url, options = {}) {
  const info = await getStreamInfo(url, options);
  return info.streamUrl;
}
