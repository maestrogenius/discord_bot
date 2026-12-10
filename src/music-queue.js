// Discord Music Bot — Music Queue, Parallel Prefetch, RAM Playback & Crossfade
import {
  AudioPlayerStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  getVoiceConnection,
  joinVoiceChannel,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus
} from '@discordjs/voice';
import {
  ContainerBuilder,
  MessageFlags,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
  ThumbnailBuilder
} from 'discord.js';
import ffmpegPath from 'ffmpeg-static';
import fs from 'node:fs';
import { spawn, execSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import os from 'node:os';
import { getAverageColor } from 'fast-average-color-node';
import { audioCache } from './audio-cache.js';
import {
  AutoplayEngine,
  cleanTokens,
  extractCleanArtistAndSong,
  getCanonicalTitle,
  isSameSong,
  normalizeMatchText,
  toLatin
} from './autoplay.js';
import { createPlayerControls } from './player-controls.js';
import { recordPlayedTrack } from './play-history.js';
import {
  extractArtistFromTitle,
  extractYoutubeVideoId,
  getStreamInfo,
  invalidateStreamUrl,
  isUrl,
  isYoutubePlaylistUrl,
  resolveYoutubeItems
} from './youtube.js';
import { isSpotifyPlaylistOrAlbumUrl, isSpotifyUrl, spotifyToSearchQueries } from './spotify.js';

function getFfmpegBinary() {
  if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) {
    return process.env.FFMPEG_PATH;
  }
  if (process.platform === 'linux') {
    if (fs.existsSync('/usr/bin/ffmpeg')) return '/usr/bin/ffmpeg';
    if (fs.existsSync('/usr/local/bin/ffmpeg')) return '/usr/local/bin/ffmpeg';
  }
  return ffmpegPath;
}

let hasAsoftclipCached = null;
function supportsAsoftclip() {
  if (hasAsoftclipCached !== null) return hasAsoftclipCached;
  try {
    const out = execSync(`"${getFfmpegBinary()}" -filters`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    hasAsoftclipCached = out.includes('asoftclip');
  } catch {
    hasAsoftclipCached = true;
  }
  return hasAsoftclipCached;
}

const queues = new Map();
const maxQueueSize = 500;
const maxHistorySize = 100;
const maxAutoplayMemorySize = 150;
const maxSessionContextSize = 12;
const maxPrefetchTracks = 5; // Pre-extract + RAM-buffer up to 5 tracks ahead for instant skips
const maxMetadataPrefetchTracks = 10; // Resolve search/Spotify metadata up to 10 tracks ahead
const prefetchConcurrency = 3;
const maxFallbackCandidates = 3;
const searchResolveTimeoutMs = 12_000;
const playlistResolveTimeoutMs = 25_000;
const metadataResolveTimeoutMs = 8_000;
const playbackResolveTimeoutMs = 20_000;
const playbackStreamExtractTimeoutMs = 25_000;

const trackStates = {
  queued: 'queued',
  resolving: 'resolving',
  ready: 'ready',
  failed: 'failed',
  fallbackReady: 'fallback_ready'
};

const weakMatchTerms = [
  'live',
  'karaoke',
  'instrumental',
  'slowed',
  'sped up',
  'speed up',
  'nightcore',
  '8d',
  'reaction',
  'cover',
  'tribute',
  'podcast',
  'interview',
  'comedy',
  'standup',
  'remix',
  'dj mix',
  'club mix',
  'edit',
  'version'
];

function includesAnyWeakTerm(text) {
  return weakMatchTerms.some((term) => text.includes(term));
}

function getStreamCacheKey(item) {
  if (!item?.url) return null;
  return extractYoutubeVideoId(item.url) || item.url;
}

function killFfmpegProcess(proc) {
  if (!proc) return;
  try {
    proc.stdout?.destroy();
    proc.stderr?.destroy();
    proc.stdin?.destroy();
    if (!proc.killed) {
      proc.kill('SIGKILL');
    }
  } catch {
    // Ignore process cleanup errors
  }
}

async function runWithConcurrency(items, concurrency, worker) {
  if (!Array.isArray(items) || items.length === 0) return;
  let index = 0;
  const count = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (index < items.length) {
        const currentIndex = index;
        index += 1;
        await worker(items[currentIndex], currentIndex);
      }
    })
  );
}

export function buildAudioFilterArgs(filters = {}) {
  const parts = [];

  if (filters.slowed) {
    parts.push(
      'aresample=48000',
      'asetrate=48000*0.85',
      'aresample=48000',
      ...(!filters.eightD
        ? [
            'aecho=0.85:0.85:43|89|139|211:0.32|0.24|0.16|0.09',
            'treble=g=-3.5:f=4200',
            'extrastereo=m=1.4'
          ]
        : [])
    );
  } else if (filters.speedup) {
    parts.push(
      'aresample=48000',
      'asetrate=48000*1.16',
      'aresample=48000',
      'bass=g=3.5:f=65:w=0.5'
    );
  }

  const hasBassboost = Boolean(filters.bassboost || filters.bassboostHard);
  if (hasBassboost) {
    if (supportsAsoftclip()) {
      parts.push(
        'bass=g=18:f=55:w=0.45',
        'asoftclip=type=tanh:param=2.2',
        'alimiter=limit=0.92:attack=3:release=40:level=0'
      );
    } else {
      parts.push(
        'bass=g=18:f=55:w=0.45',
        'volume=1.8',
        'alimiter=limit=0.92:attack=3:release=40:level=0'
      );
    }
  }

  if (filters.eightD) {
    parts.push(
      'bass=g=4:f=60:w=0.5',
      'equalizer=f=3000:t=q:w=1.2:g=-2.5',
      'treble=g=-2:f=9000',
      'apulsator=mode=sine:timing=hz:hz=0.085:amount=0.82:offset_l=0:offset_r=0.5',
      'stereowiden=delay=18:feedback=0.25:crossfeed=0.35:drymix=0.85',
      'aecho=0.85:0.80:47|97|163|251:0.26|0.19|0.12|0.07'
    );
  }

  if (!hasBassboost && (filters.slowed || filters.speedup || filters.eightD)) {
    parts.push('alimiter=level_in=1:level_out=0.95:limit=0.95:attack=5:release=50:level=0');
  }

  if (parts.length === 0) {
    return [];
  }

  return ['-af', parts.join(',')];
}

function scoreSpotifyCandidate(candidate, sourceTrack) {
  const candidateTitle = normalizeMatchText(candidate.title);
  const candidateArtist = normalizeMatchText(candidate.artist || candidate.uploader || '');
  const candidateChannel = normalizeMatchText(candidate.channel || '');
  const combinedCandidate = `${candidateTitle} ${candidateArtist} ${candidateChannel}`.trim();
  const combinedCandidateLatin = toLatin(combinedCandidate);

  const spotifyTitle = normalizeMatchText(sourceTrack.spotifyTitle || sourceTrack.title);
  const spotifyArtists = Array.isArray(sourceTrack.spotifyArtists)
    ? sourceTrack.spotifyArtists.map((artist) => normalizeMatchText(artist)).filter(Boolean)
    : [];

  let artistMatched = false;
  if (spotifyArtists.length > 0) {
    for (const artist of spotifyArtists) {
      const normArtist = normalizeMatchText(artist);
      const latinArtist = toLatin(normArtist);

      if (combinedCandidate.includes(normArtist) || combinedCandidateLatin.includes(latinArtist)) {
        artistMatched = true;
        break;
      }
    }

    if (!artistMatched) {
      return -100;
    }
  }

  let score = 20;

  const titleTokens = cleanTokens(spotifyTitle);
  let matchedTitleTokens = 0;
  for (const token of titleTokens) {
    const latinToken = toLatin(token);
    if (combinedCandidate.includes(token) || combinedCandidateLatin.includes(latinToken)) {
      matchedTitleTokens += 1;
    }
  }

  if (titleTokens.length > 0) {
    const ratio = matchedTitleTokens / titleTokens.length;
    score += Math.round(ratio * 30);
  }

  if (candidateArtist.includes('topic') || candidateTitle.includes('topic') || candidateChannel.includes('topic')) {
    score += 15;
  }

  const spotifyDuration = Number(sourceTrack.spotifyDurationMs) / 1000;
  const candidateDuration = Number(candidate.duration);

  if (Number.isFinite(spotifyDuration) && Number.isFinite(candidateDuration)) {
    const delta = Math.abs(candidateDuration - spotifyDuration);

    if (delta <= 3) {
      score += 35;
    } else if (delta <= 8) {
      score += 15;
    } else if (delta <= 20) {
      score += 5;
    } else if (delta >= 30) {
      score -= 25;
    }
  }

  if (includesAnyWeakTerm(candidateTitle) && !includesAnyWeakTerm(spotifyTitle)) {
    score -= 15;
  }

  return score;
}

function rankTrackCandidates(candidates, sourceTrack) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return [];
  }

  if (!sourceTrack.spotifyTitle && !sourceTrack.spotifyArtists?.length) {
    return candidates;
  }

  return candidates
    .map((candidate) => ({
      candidate,
      score: scoreSpotifyCandidate(candidate, sourceTrack)
    }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score)
    .map((entry) => entry.candidate);
}

function isRecoverableTrackError(error) {
  const lower = (error instanceof Error ? error.message : String(error)).toLowerCase();

  return lower.includes('video unavailable')
    || lower.includes('this video is not available')
    || lower.includes('no longer available')
    || lower.includes('has been removed')
    || lower.includes('terminated')
    || lower.includes('blocked due to')
    || lower.includes('claimed content')
    || lower.includes('copyright')
    || lower.includes('sign in to confirm')
    || lower.includes('confirm your age')
    || lower.includes('inappropriate for some users')
    || lower.includes('private video')
    || lower.includes('no matching track found')
    || lower.includes('no playable source found')
    || lower.includes('403 forbidden')
    || lower.includes('server returned 403')
    || lower.includes('заблокировано')
    || lower.includes('удален')
    || lower.includes('недоступно');
}

function needsTrackMetadata(item) {
  if (!item) return false;
  return Boolean(item.url) && (!item.thumbnail || !item.artist || !item.duration);
}

function formatDuration(totalSeconds) {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return null;

  const seconds = Math.floor(totalSeconds % 60).toString().padStart(2, '0');
  const minutes = Math.floor((totalSeconds / 60) % 60).toString().padStart(2, '0');
  const hours = Math.floor(totalSeconds / 3600);

  return hours > 0 ? `${hours}:${minutes}:${seconds}` : `${Number(minutes)}:${seconds}`;
}

function formatRequester(requestedBy) {
  if (!requestedBy) return 'Unknown';

  if (typeof requestedBy === 'object' && requestedBy.id) {
    return `<@${requestedBy.id}>`;
  }

  return String(requestedBy);
}

function formatTrackTitle(item) {
  return String(item.title || 'Unknown track')
    .replaceAll('\\', '\\\\');
}

function formatDiscordTimestamp(date = new Date()) {
  return `<t:${Math.floor(date.getTime() / 1000)}:t>`;
}

const accentColorCache = new Map();
const MAX_COLOR_CACHE_SIZE = 500;

async function getTrackAccentColor(item) {
  if (item?.accentColor) return item.accentColor;
  const thumbnailUrl = typeof item === 'string' ? item : item?.thumbnail;
  if (!thumbnailUrl) return 0x2b9ab3;

  if (accentColorCache.has(thumbnailUrl)) {
    const cached = accentColorCache.get(thumbnailUrl);
    if (item && typeof item === 'object') item.accentColor = cached;
    return cached;
  }

  let timer;
  try {
    const color = await Promise.race([
      getAverageColor(thumbnailUrl),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Color timeout')), 1_500);
        timer.unref?.();
      })
    ]);
    const parsed = Number.parseInt(color.hex.replace('#', ''), 16) || 0x2b9ab3;
    if (accentColorCache.size >= MAX_COLOR_CACHE_SIZE) {
      accentColorCache.delete(accentColorCache.keys().next().value);
    }
    accentColorCache.set(thumbnailUrl, parsed);
    if (item && typeof item === 'object') item.accentColor = parsed;
    return parsed;
  } catch {
    return 0x2b9ab3;
  } finally {
    clearTimeout(timer);
  }
}

function isTimeoutError(value) {
  return String(value || '').includes('timed out');
}

function isNetworkAccessError(error) {
  const message = error instanceof Error ? `${error.message}\n${error.stack || ''}` : String(error);

  return message.includes('EACCES')
    || message.includes('WinError 10013')
    || message.includes('fetch failed')
    || message.includes('Unable to download API page')
    || message.includes('Failed to establish a new connection');
}

function createQueueItem(track) {
  const item = {
    ...track,
    state: track.state || trackStates.queued,
    candidates: Array.isArray(track.candidates) ? [...track.candidates] : [],
    failedCandidates: Array.isArray(track.failedCandidates) ? [...track.failedCandidates] : [],
    lastError: track.lastError || null,
    resolvePromise: null,
    metadataPromise: null,
    streamInfo: track.streamInfo || null,
    streamPrefetchPromise: track.streamPrefetchPromise || null,
    prefetchedStreamUrl: track.prefetchedStreamUrl || null,
    localPlaybackUrl: track.localPlaybackUrl || null
  };

  if (!item.thumbnail && item.url) {
    const videoId = extractYoutubeVideoId(item.url);
    if (videoId) {
      item.thumbnail = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
    }
  }

  return item;
}

function toTrackCandidate(track) {
  if (!track?.url || !isUrl(track.url)) {
    return null;
  }

  let thumbnail = track.thumbnail;
  if (!thumbnail) {
    const videoId = extractYoutubeVideoId(track.url);
    if (videoId) {
      thumbnail = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
    }
  }

  return {
    title: track.title,
    url: track.url,
    duration: track.duration,
    thumbnail,
    artist: track.artist,
    httpHeaders: track.httpHeaders || null
  };
}

function mergeTrackData(target, source) {
  if (!target || !source) {
    return target;
  }

  target.url = source.url || target.url;
  target.title = source.title || target.title;
  target.duration = source.duration || target.duration;
  target.thumbnail = source.thumbnail || target.thumbnail;
  if (!target.thumbnail && target.url) {
    const videoId = extractYoutubeVideoId(target.url);
    if (videoId) {
      target.thumbnail = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
    }
  }
  target.artist = source.artist || target.artist;
  target.httpHeaders = source.httpHeaders || null;
  return target;
}

function dedupeTrackCandidates(candidates) {
  const seenUrls = new Set();
  const dedupedCandidates = [];

  for (const candidate of candidates) {
    if (!candidate?.url || seenUrls.has(candidate.url)) {
      continue;
    }

    seenUrls.add(candidate.url);
    dedupedCandidates.push(candidate);
  }

  return dedupedCandidates;
}

export function getGuildQueueIfExists(guildId) {
  return queues.get(guildId) || null;
}

export function destroyAllQueues() {
  for (const queue of Array.from(queues.values())) {
    try {
      queue.stop();
    } catch {}
  }
}

export function getGuildQueue(guildId) {
  let queue = queues.get(guildId);

  if (!queue) {
    queue = new MusicQueue(guildId);
    queues.set(guildId, queue);
  }

  return queue;
}

export class MusicQueue {
  constructor(guildId) {
    this.guildId = guildId;
    this.connection = null;
    this.connectPromise = null;
    this.player = createAudioPlayer({
      behaviors: {
        noSubscriber: NoSubscriberBehavior.Play
      }
    });
    this.textChannel = null;
    this.items = [];
    this.history = [];
    this.current = null;
    this.ffmpeg = null;
    this.nowPlayingMessage = null;
    this.destroyed = false;
    this.isStarting = false;
    this.loopCurrent = false;
    this.autoplayEnabled = false;
    this.autoplayHistory = [];
    this.sessionContext = [];
    this.sessionArtists = new Set();
    this.activePlaylistTitle = null;
    this.lastManualSeed = null;
    this.autoplayEngine = new AutoplayEngine();
    this.skipRequested = false;
    this.disconnectTimer = null;
    this.emptyChannelTimer = null;
    this.backgroundPreparationPromise = null;
    this.prefetchAbortController = null;
    this.prefetchGeneration = 0;
    this.prefetchDebounceTimer = null;
    this.playRequestId = 0;
    this.filters = {
      slowed: false,
      bassboost: false,
      speedup: false,
      eightD: false
    };
    this.isApplyingFilter = false;
    this.isTransitioningPlayer = false;
    this.nowPlayingItem = null;
    this.hasPlaybackError = false;
    this.crossfadeEnabled = true;
    this.crossfadeDuration = 3;
    this.crossfadeTimer = null;
    this.isCrossfading = false;
    this.pausedAt = null;

    this.player.on(AudioPlayerStatus.Idle, () => {
      if (this.isCrossfading || this.isApplyingFilter || this.isTransitioningPlayer) {
        return;
      }
      this.clearCrossfadeTimer();
      this.cleanupFfmpeg();
      if (this.loopCurrent && this.current && !this.skipRequested) {
        const repeatItem = {
          ...this.current,
          playbackPositionSec: 0,
          pausedDurationMs: 0,
          startedAt: null
        };
        this.items.unshift(repeatItem);
        this.current = null;
      }
      this.skipRequested = false;
      this.hasPlaybackError = false;
      this.isStarting = false;
      void this.playNext();
    });

    this.player.on('error', (error) => {
      console.error(`[AudioPlayer] Error (${this.guildId}, ${this.current?.title || 'none'}):`, error?.message || error);
      this.hasPlaybackError = true;
      this.cleanupFfmpeg();
      if (this.current?.isAutoplay && this.autoplayEnabled) {
        this.autoplayEnabled = false;
        this.textChannel?.send('Autoplay не смог продолжить воспроизведение и был выключен.').catch(() => {});
      }
      this.textChannel?.send('Ошибка воспроизведения.').catch(() => {});
    });
  }

  getPlaybackRate() {
    if (this.filters.slowed) return 0.85;
    if (this.filters.speedup) return 1.16;
    return 1.0;
  }

  getCurrentPlaybackPositionSec(item) {
    if (!item) return 0;
    const refNow = this.pausedAt || Date.now();
    const activeElapsedMs = Math.max(0, refNow - (item.startedAt || refNow) - (item.pausedDurationMs || 0));
    return Math.max(0, (item.playbackPositionSec || 0) + (activeElapsedMs / 1000) * this.getPlaybackRate());
  }

  pushHistory(track) {
    if (!track) return;
    this.history.push(track);
    if (this.history.length > maxHistorySize) {
      this.history.splice(0, this.history.length - maxHistorySize);
    }
  }

  async connect(voiceChannel, textChannel) {
    this.clearDisconnectTimer();
    this.clearEmptyChannelTimer();
    this.textChannel = textChannel;

    if (
      this.connection &&
      this.connection.state.status === VoiceConnectionStatus.Ready &&
      this.connection.joinConfig?.channelId === voiceChannel.id
    ) {
      return;
    }

    const existingConnection = getVoiceConnection(this.guildId);
    if (
      existingConnection &&
      existingConnection.state.status === VoiceConnectionStatus.Ready &&
      existingConnection.joinConfig?.channelId === voiceChannel.id
    ) {
      this.connection = existingConnection;
      this.connection.subscribe(this.player);
      return;
    }

    const permissions = voiceChannel.permissionsFor(voiceChannel.client.user);
    const missingPermissions = permissions?.missing(['ViewChannel', 'Connect', 'Speak']) ?? [];

    if (missingPermissions.length > 0) {
      throw new Error(`У бота нет прав в голосовом канале: ${missingPermissions.join(', ')}`);
    }

    const createConnection = () => {
      const conn = joinVoiceChannel({
        channelId: voiceChannel.id,
        guildId: this.guildId,
        adapterCreator: voiceChannel.guild.voiceAdapterCreator,
        selfDeaf: true
      });

      conn.on('error', (err) => {
        console.error(`[VoiceConnection] Error (${this.guildId}):`, err?.message || err);
      });

      conn.on(VoiceConnectionStatus.Disconnected, async () => {
        try {
          await Promise.race([
            entersState(conn, VoiceConnectionStatus.Signalling, 5_000),
            entersState(conn, VoiceConnectionStatus.Connecting, 5_000)
          ]);
        } catch {
          if (this.connection === conn && !this.destroyed) {
            this.stop();
          }
        }
      });

      return conn;
    };

    const connectAttempt = (async () => {
      if (existingConnection && existingConnection.state.status !== VoiceConnectionStatus.Destroyed) {
        this.connection = existingConnection;
      } else {
        this.connection = createConnection();
      }
      this.connection.subscribe(this.player);

      try {
        if (this.connection.state.status !== VoiceConnectionStatus.Ready) {
          await entersState(this.connection, VoiceConnectionStatus.Ready, 45_000);
        }
      } catch {
        try {
          this.connection?.destroy();
        } catch {}

        try {
          this.connection = createConnection();
          this.connection.subscribe(this.player);
          await entersState(this.connection, VoiceConnectionStatus.Ready, 45_000);
        } catch {
          try {
            this.connection?.destroy();
          } catch {}
          this.connection = null;
          throw new Error('Не удалось подключиться к голосовому каналу.');
        }
      }
    })();

    this.connectPromise = connectAttempt;
    try {
      await connectAttempt;
    } finally {
      if (this.connectPromise === connectAttempt) {
        this.connectPromise = null;
      }
    }
  }

  startEarlyStreamPrefetch(item) {
    if (!item?.url || item.streamPrefetchPromise || item.prefetchedStreamUrl) return;

    const cacheKey = getStreamCacheKey(item);
    const refreshFn = (srcUrl) => getStreamInfo(srcUrl, { timeoutMs: playbackStreamExtractTimeoutMs });

    item.streamPrefetchPromise = getStreamInfo(item.url, { timeoutMs: playbackStreamExtractTimeoutMs })
      .then(async (info) => {
        item.streamInfo = info;
        item.prefetchedStreamUrl = info.streamUrl;
        void audioCache.prefetchTrack(cacheKey, info, refreshFn).catch(() => {});
        return { streamUrl: info.streamUrl, streamInfo: info };
      })
      .catch((error) => ({ error }));
  }

  async add(query, requestedBy, options = {}) {
    this.clearDisconnectTimer();
    this.clearEmptyChannelTimer();
    const tracks = [];
    const availableSlots = Math.max(0, maxQueueSize - this.items.length);
    const sourceType = isSpotifyUrl(query)
      ? 'spotify'
      : isUrl(query)
        ? (isYoutubePlaylistUrl(query) ? 'playlist' : 'url')
        : 'search';
    const isPlaylist = sourceType === 'playlist' || isSpotifyPlaylistOrAlbumUrl(query);

    if (options.manual !== false) {
      this.items = this.items.filter((item) => !item.isAutoplay);
    }

    if (sourceType === 'spotify') {
      const spotifyTracks = await spotifyToSearchQueries(query);

      for (const track of spotifyTracks) {
        tracks.push(createQueueItem({
          title: track.title,
          searchQuery: track.query,
          sourceUrl: track.url,
          thumbnail: track.thumbnail || null,
          spotifyTitle: track.spotifyTitle,
          spotifyArtists: track.spotifyArtists,
          spotifyDurationMs: track.spotifyDurationMs,
          requestedBy
        }));
      }
    } else if (sourceType === 'playlist') {
      if (availableSlots > 0) {
        const playlistTracks = await resolveYoutubeItems(query, requestedBy, {
          limit: availableSlots,
          timeoutMs: playlistResolveTimeoutMs
        });
        tracks.push(...playlistTracks.map((track) => createQueueItem(track)));
      }
    } else if (sourceType === 'url') {
      const [track] = await resolveYoutubeItems(query, requestedBy, {
        timeoutMs: playbackResolveTimeoutMs
      });

      if (track) {
        const item = createQueueItem(track);
        if (this.shouldStartPlayback()) {
          this.startEarlyStreamPrefetch(item);
        }
        tracks.push(item);
      }
    } else {
      if (this.shouldStartPlayback()) {
        const [resolvedTrack] = await resolveYoutubeItems(query, requestedBy, {
          timeoutMs: playbackResolveTimeoutMs
        });
        if (resolvedTrack) {
          const item = createQueueItem(resolvedTrack);
          this.startEarlyStreamPrefetch(item);
          tracks.push(item);
        } else {
          tracks.push(createQueueItem({
            title: query,
            searchQuery: query,
            requestedBy
          }));
        }
      } else {
        tracks.push(createQueueItem({
          title: query,
          searchQuery: query,
          requestedBy
        }));
      }
    }

    const acceptedTracks = availableSlots > 0 ? tracks.slice(0, availableSlots) : [];

    if (isPlaylist) {
      const detectedPlaylistTitle = tracks.find((track) => track.sourcePlaylistTitle)?.sourcePlaylistTitle || null;
      if (detectedPlaylistTitle) {
        this.activePlaylistTitle = detectedPlaylistTitle;
      }
    }

    if (options.manual !== false && acceptedTracks.length > 0) {
      this.lastManualSeed = acceptedTracks[0];
      this.autoplayEngine.invalidatePool();
    }

    for (const t of acceptedTracks) {
      if (t.artist) {
        const cleanA = extractArtistFromTitle(t.title) || t.artist;
        if (cleanA) this.sessionArtists.add(cleanA.toLowerCase().trim());
      }
    }

    this.items.push(...acceptedTracks);

    if (this.shouldStartPlayback()) {
      void this.playNext();
    } else {
      void this.primeUpcomingTracks(true);
    }

    return {
      sourceType,
      isPlaylist,
      playlistTitle: isPlaylist ? tracks.find((track) => track.sourcePlaylistTitle)?.sourcePlaylistTitle || null : null,
      requestedCount: tracks.length,
      acceptedCount: acceptedTracks.length,
      skippedCount: Math.max(0, tracks.length - acceptedTracks.length),
      acceptedTracks
    };
  }

  getAutoplayContext() {
    const manualOrRecent = this.sessionContext.filter((t) => !t.isAutoplay);
    const seedTrack = this.lastManualSeed || manualOrRecent[0] || this.sessionContext[0] || this.history.at(-1) || this.current;
    const secondarySeedTrack = manualOrRecent.find((t) => t.url !== seedTrack?.url) || this.sessionContext[1] || null;

    return {
      seedTrack,
      secondarySeedTrack,
      sessionArtists: Array.from(this.sessionArtists).filter(Boolean),
      activePlaylistTitle: this.activePlaylistTitle,
      recentTracks: [...this.history.slice(-25), ...this.sessionContext],
      queuedTracks: this.items,
      currentTrack: this.current,
      isPlayedRecentlyFn: (cand) => this.isRecentlyPlayed(cand)
    };
  }

  async playNext() {
    if (this.destroyed) return;

    const currentRequestId = ++this.playRequestId;
    this.clearDisconnectTimer();
    this.isStarting = true;

    try {
      if (this.current) {
        const finishedKey = getStreamCacheKey(this.current);
        if (finishedKey) audioCache.unpin(finishedKey, this.guildId);
        if (this.current.startedAt || !this.skipRequested) {
          this.pushHistory(this.current);
        }
        this.rememberAutoplayTrack(this.current);
        this.updateSessionContext(this.current);
      }

      let item = this.items.shift();

      if (!item && this.autoplayEnabled) {
        const [autoplayItem] = await this.autoplayEngine.pickRecommendations(1, this.getAutoplayContext());
        if (this.playRequestId !== currentRequestId || this.destroyed) return;

        if (this.autoplayEnabled && this.items.length === 0) {
          if (autoplayItem) {
            item = createQueueItem(autoplayItem);
            console.log(`[Autoplay] + "${item.title}" (score ${autoplayItem.autoplayScore ?? '-'})`);
          } else {
            this.autoplayEnabled = false;
            this.textChannel?.send('Autoplay не смог подобрать доступный похожий трек и был выключен.').catch(() => {});
          }
        } else {
          item = this.items.shift();
        }
      }

      this.current = item || null;
      if (item) {
        this.nowPlayingItem = item;
      }

      if (!item) {
        this.scheduleDisconnect();
        return;
      }

      if (this.playRequestId !== currentRequestId || this.destroyed) return;

      await this.prepareTrack(item);
      if (this.playRequestId !== currentRequestId || this.destroyed) return;

      const streamInfo = await this.prepareStream(item);
      if (this.playRequestId !== currentRequestId || this.destroyed) return;

      const cacheKey = getStreamCacheKey(item);
      const refreshFn = (srcUrl) => getStreamInfo(srcUrl, { timeoutMs: playbackStreamExtractTimeoutMs });
      const prepared = await audioCache.prepareForPlayback(cacheKey, streamInfo, refreshFn, this.guildId);
      if (this.playRequestId !== currentRequestId || this.destroyed) return;

      item.streamInfo = streamInfo;
      item.streamUrl = streamInfo.streamUrl;
      item.localPlaybackUrl = prepared.isLocal ? prepared.playbackUrl : null;

      if (this.connectPromise) {
        await this.connectPromise.catch(() => {});
      }

      if (this.connection && this.connection.state.status !== VoiceConnectionStatus.Ready && this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
        try {
          await entersState(this.connection, VoiceConnectionStatus.Ready, 30_000);
        } catch {}
      }

      if (this.playRequestId !== currentRequestId || this.destroyed) {
        return;
      }

      this.spawnFfmpegAndPlay(item, 0);
      this.isStarting = false;
      console.log(`[Play] "${item.title || item.searchQuery || item.url}"${item.isAutoplay ? ' [Autoplay]' : ''}`);
      void recordPlayedTrack(this.guildId, item).catch(() => {});
      void this.primeUpcomingTracks(true);
      await this.sendNowPlaying(item);
    } catch (error) {
      if (this.playRequestId !== currentRequestId || this.destroyed) {
        return;
      }
      const failedAutoplayTrack = this.current?.isAutoplay && this.autoplayEnabled;

      if (isRecoverableTrackError(error)) {
        console.warn(`[Play] Skipping unavailable track "${this.current?.title || 'unknown'}": ${error?.message || error}`);
      } else {
        console.error('[Play] Playback failed:', error?.message || error);
      }

      if (this.current) {
        this.textChannel?.send(this.describeTrackFailure(this.current, error)).catch(() => {});
        this.pushHistory(this.current);
        this.current = null;
      }

      if (failedAutoplayTrack) {
        this.autoplayEnabled = false;
        this.textChannel?.send('Autoplay не смог запустить подходящий трек и был выключен.').catch(() => {});
      }

      this.isStarting = false;
      await this.playNext();
    } finally {
      if (this.playRequestId === currentRequestId) {
        this.isStarting = false;
      }
    }
  }

  spawnFfmpegAndPlay(item, seekSeconds = 0) {
    this.clearCrossfadeTimer();
    const oldFfmpeg = this.ffmpeg;

    const playbackInput = item.localPlaybackUrl || item.streamUrl;
    const isLocal = Boolean(item.localPlaybackUrl);

    const ffmpegArgs = [
      '-hide_banner',
      '-loglevel',
      'error'
    ];

    if (!isLocal) {
      ffmpegArgs.push(
        '-user_agent',
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
        '-reconnect',
        '1',
        '-reconnect_streamed',
        '1',
        '-reconnect_on_network_error',
        '1',
        '-reconnect_on_http_error',
        '4xx,5xx',
        '-reconnect_delay_max',
        '5',
        '-rw_timeout',
        '15000000'
      );

      if (item.httpHeaders) {
        const headersString = Object.entries(item.httpHeaders)
          .map(([key, value]) => `${key}: ${value}`)
          .join('\r\n');
        ffmpegArgs.push('-headers', `${headersString}\r\n`);
      }
    }

    if (seekSeconds > 0) {
      ffmpegArgs.push('-ss', String(seekSeconds), '-accurate_seek', '-probesize', '32768');
    } else {
      ffmpegArgs.push('-analyzeduration', '0', '-probesize', '32768');
    }

    ffmpegArgs.push('-fflags', '+nobuffer', '-i', playbackInput);

    const filterArgs = buildAudioFilterArgs(this.filters);
    if (filterArgs.length > 0) {
      ffmpegArgs.push(...filterArgs);
    }

    ffmpegArgs.push(
      '-vn',
      '-c:a',
      'libopus',
      '-b:a',
      '128k',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-f',
      'ogg',
      'pipe:1'
    );

    const ffmpegProc = spawn(getFfmpegBinary(), ffmpegArgs, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    if (ffmpegProc?.pid) {
      try {
        os.setPriority(ffmpegProc.pid, os.constants.priority.PRIORITY_ABOVE_NORMAL);
      } catch {}
    }

    this.ffmpeg = ffmpegProc;
    this.nowPlayingItem = item;

    ffmpegProc.stderr.on('data', (data) => {
      const message = data.toString().trim();
      if (!message) return;
      if (message.includes('403 Forbidden') || message.includes('Server returned 403')) {
        if (item.url) {
          invalidateStreamUrl(item.url);
          audioCache.invalidate(getStreamCacheKey(item));
        }
      }
      if (this.ffmpeg === ffmpegProc && !this.skipRequested && !this.destroyed) {
        console.warn(`[FFmpeg] ${message}`);
      }
    });

    ffmpegProc.once('error', (error) => {
      if (this.ffmpeg !== ffmpegProc) return;
      console.error('[FFmpeg] Process error:', error);
      this.player.stop(true);
    });

    ffmpegProc.once('close', (code, signal) => {
      if (this.ffmpeg !== ffmpegProc) return;
      if (
        code !== 0 &&
        code !== null &&
        signal !== 'SIGKILL' &&
        !this.destroyed &&
        !this.isCrossfading &&
        !this.skipRequested
      ) {
        this.isApplyingFilter = false;
        const playedMs = Date.now() - (item.startedAt || Date.now());
        if (playedMs < 6000 && !item._streamRetryCount) {
          item._streamRetryCount = 1;
          if (item.url) {
            invalidateStreamUrl(item.url);
            audioCache.invalidate(getStreamCacheKey(item));
          }
          item.prefetchedStreamUrl = null;
          item.streamInfo = null;
          item.localPlaybackUrl = null;
          console.warn(`[MusicQueue] FFmpeg exited early (code ${code}) for "${item.title}", retrying with fresh stream...`);
          void this.prepareStream(item, { timeoutMs: 10_000 })
            .then(async (freshInfo) => {
              if (freshInfo?.streamUrl && !this.destroyed && this.current === item) {
                const prepared = await audioCache.prepareForPlayback(
                  getStreamCacheKey(item),
                  freshInfo,
                  (srcUrl) => getStreamInfo(srcUrl, { timeoutMs: playbackStreamExtractTimeoutMs }),
                  this.guildId
                );
                if (!this.destroyed && this.current === item) {
                  item.streamInfo = freshInfo;
                  item.streamUrl = freshInfo.streamUrl;
                  item.localPlaybackUrl = prepared.isLocal ? prepared.playbackUrl : null;
                  this.spawnFfmpegAndPlay(item, seekSeconds);
                }
              }
            })
            .catch((err) => {
              console.warn(`[MusicQueue] Auto-recovery failed for "${item.title}":`, err?.message || err);
            });
        }
      }
    });

    const resource = createAudioResource(ffmpegProc.stdout, {
      inputType: StreamType.OggOpus
    });

    item.startedAt = Date.now();
    item.pausedDurationMs = 0;
    item.playbackPositionSec = seekSeconds;
    this.pausedAt = null;

    this.isTransitioningPlayer = true;
    try {
      this.player.play(resource);
    } finally {
      this.isTransitioningPlayer = false;
    }

    killFfmpegProcess(oldFfmpeg);
    this.scheduleCrossfade(item, seekSeconds);
  }

  scheduleCrossfade(item, currentPosSec = 0) {
    this.clearCrossfadeTimer();
    if (!this.crossfadeEnabled || this.destroyed || this.isPaused()) return;
    if (!item?.duration || typeof item.duration !== 'number') return;
    if (item.duration < 20) return;

    const rate = this.getPlaybackRate();
    const remainingTrackSec = item.duration - currentPosSec;
    const remainingRealSec = remainingTrackSec / rate;
    const preLeadRealSec = this.crossfadeDuration + 2.0;

    if (remainingRealSec <= preLeadRealSec + 2) return;

    const delayMs = Math.max(1000, Math.floor((remainingRealSec - preLeadRealSec) * 1000));

    this.crossfadeTimer = setTimeout(() => {
      this.crossfadeTimer = null;
      void this.triggerCrossfade();
    }, delayMs);
    this.crossfadeTimer.unref?.();
  }

  clearCrossfadeTimer() {
    if (this.crossfadeTimer) {
      clearTimeout(this.crossfadeTimer);
      this.crossfadeTimer = null;
    }
  }

  async triggerCrossfade() {
    if (!this.crossfadeEnabled || this.destroyed || this.isCrossfading || this.isPaused()) return;
    if (!this.current) return;
    if (this.player.state.status !== AudioPlayerStatus.Playing) return;

    if (!this.loopCurrent && this.items.length === 0 && !this.autoplayEnabled) {
      return;
    }

    this.isCrossfading = true;
    let crossfadeSuccess = false;
    let shiftedTrack = null;

    try {
      const currentTrack = this.current;
      if (!currentTrack || (!currentTrack.localPlaybackUrl && !currentTrack.streamUrl)) return;

      let nextTrack = null;
      if (this.loopCurrent) {
        nextTrack = {
          ...currentTrack,
          playbackPositionSec: 0,
          pausedDurationMs: 0,
          startedAt: null
        };
      } else if (this.items.length === 0 && this.autoplayEnabled) {
        const [autoplayItem] = await this.autoplayEngine.pickRecommendations(1, this.getAutoplayContext());
        if (autoplayItem) {
          nextTrack = createQueueItem(autoplayItem);
          console.log(`[Autoplay] + "${nextTrack.title}" (score ${autoplayItem.autoplayScore ?? '-'})`);
        }
      } else {
        nextTrack = this.items.shift();
        shiftedTrack = nextTrack;
      }

      if (!nextTrack) return;

      await this.prepareTrack(nextTrack);
      const nextStreamInfo = await this.prepareStream(nextTrack);
      const prepared = await audioCache.prepareForPlayback(
        getStreamCacheKey(nextTrack),
        nextStreamInfo,
        (srcUrl) => getStreamInfo(srcUrl, { timeoutMs: playbackStreamExtractTimeoutMs }),
        this.guildId
      );
      nextTrack.streamInfo = nextStreamInfo;
      nextTrack.streamUrl = nextStreamInfo.streamUrl;
      nextTrack.localPlaybackUrl = prepared.isLocal ? prepared.playbackUrl : null;

      if ((!nextTrack.localPlaybackUrl && !nextTrack.streamUrl) || this.destroyed || !this.isCrossfading) {
        throw new Error('Next track unavailable for crossfade');
      }

      const rate = this.getPlaybackRate();
      const currentPosSec = Math.floor(this.getCurrentPlaybackPositionSec(currentTrack));
      const remainingRealSec = ((currentTrack.duration || 0) - currentPosSec) / rate;
      const xfadeDuration = this.crossfadeDuration || 3;

      if (currentTrack.duration && remainingRealSec < xfadeDuration + 0.5) {
        throw new Error('Remaining track time too short for crossfade');
      }

      await this.spawnCrossfadeAndPlay(currentTrack, nextTrack, currentPosSec, xfadeDuration);
      crossfadeSuccess = true;
    } catch {
      if (shiftedTrack && !crossfadeSuccess) {
        this.items.unshift(shiftedTrack);
      }
    } finally {
      this.isCrossfading = false;
      if (!crossfadeSuccess && this.player.state.status === AudioPlayerStatus.Idle && !this.destroyed && !this.skipRequested) {
        void this.playNext();
      }
    }
  }

  spawnCrossfadeAndPlay(currentTrack, nextTrack, currentPosSec, xfadeDuration) {
    return new Promise((resolve, reject) => {
      const rate = this.getPlaybackRate();
      const input0 = currentTrack.localPlaybackUrl || currentTrack.streamUrl;
      const input1 = nextTrack.localPlaybackUrl || nextTrack.streamUrl;
      const isLocal0 = Boolean(currentTrack.localPlaybackUrl);
      const isLocal1 = Boolean(nextTrack.localPlaybackUrl);
      const sourceReadDuration = Math.max(1, (xfadeDuration + 2) * rate);

      const ffmpegArgs = [
        '-hide_banner',
        '-loglevel',
        'error',
        '-ss',
        String(currentPosSec),
        '-accurate_seek',
        '-t',
        sourceReadDuration.toFixed(2),
        '-probesize',
        '32768'
      ];

      if (!isLocal0) {
        ffmpegArgs.push(
          '-user_agent',
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
          '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_on_network_error', '1',
          '-reconnect_on_http_error', '4xx,5xx', '-reconnect_delay_max', '5', '-rw_timeout', '15000000'
        );
        if (currentTrack.httpHeaders) {
          const headersString = Object.entries(currentTrack.httpHeaders).map(([k, v]) => `${k}: ${v}`).join('\r\n');
          ffmpegArgs.push('-headers', `${headersString}\r\n`);
        }
      }
      ffmpegArgs.push('-i', input0);

      ffmpegArgs.push('-analyzeduration', '0', '-probesize', '32768');
      if (!isLocal1) {
        ffmpegArgs.push(
          '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_on_network_error', '1',
          '-reconnect_on_http_error', '4xx,5xx', '-reconnect_delay_max', '5', '-rw_timeout', '15000000'
        );
        if (nextTrack.httpHeaders) {
          const headersString = Object.entries(nextTrack.httpHeaders).map(([k, v]) => `${k}: ${v}`).join('\r\n');
          ffmpegArgs.push('-headers', `${headersString}\r\n`);
        }
      }
      ffmpegArgs.push('-i', input1);

      const filterArgs = buildAudioFilterArgs(this.filters);
      const scaledXfade = Math.max(0.5, xfadeDuration * rate).toFixed(2);
      let filterComplex = `[0:a][1:a]acrossfade=d=${scaledXfade}:c1=qsin:c2=qsin[xfaded]`;
      if (filterArgs.length > 0) {
        filterComplex += `;[xfaded]${filterArgs[1]}[out]`;
        ffmpegArgs.push('-filter_complex', filterComplex, '-map', '[out]');
      } else {
        ffmpegArgs.push('-filter_complex', filterComplex, '-map', '[xfaded]');
      }

      ffmpegArgs.push(
        '-vn',
        '-c:a',
        'libopus',
        '-b:a',
        '128k',
        '-ar',
        '48000',
        '-ac',
        '2',
        '-f',
        'ogg',
        'pipe:1'
      );

      const crossFfmpeg = spawn(getFfmpegBinary(), ffmpegArgs, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });

      if (crossFfmpeg?.pid) {
        try {
          os.setPriority(crossFfmpeg.pid, os.constants.priority.PRIORITY_ABOVE_NORMAL);
        } catch {}
      }

      let started = false;
      const timeoutId = setTimeout(() => {
        if (!started) {
          killFfmpegProcess(crossFfmpeg);
          reject(new Error('Crossfade startup timed out'));
        }
      }, 8000);
      timeoutId.unref?.();

      crossFfmpeg.stderr.on('data', (data) => {
        const message = data.toString().trim();
        if (message && this.ffmpeg === crossFfmpeg && !this.skipRequested && !this.destroyed) {
          console.warn(`[Crossfade FFmpeg] ${message}`);
        }
      });

      crossFfmpeg.once('error', (err) => {
        clearTimeout(timeoutId);
        if (!started) {
          reject(err);
        } else if (this.ffmpeg === crossFfmpeg) {
          console.error('[Crossfade FFmpeg] Process error:', err);
          this.player.stop(true);
        }
      });

      crossFfmpeg.stdout.once('data', (firstChunk) => {
        clearTimeout(timeoutId);
        if (this.destroyed || !this.isCrossfading) {
          killFfmpegProcess(crossFfmpeg);
          reject(new Error('Crossfade cancelled'));
          return;
        }
        started = true;

        const oldFfmpeg = this.ffmpeg;
        this.ffmpeg = crossFfmpeg;

        const bridge = new PassThrough();
        bridge.write(firstChunk);
        crossFfmpeg.stdout.pipe(bridge);

        const resource = createAudioResource(bridge, {
          inputType: StreamType.OggOpus
        });

        if (this.current) {
          const finishedKey = getStreamCacheKey(this.current);
          if (finishedKey) audioCache.unpin(finishedKey, this.guildId);
          this.pushHistory(this.current);
          this.rememberAutoplayTrack(this.current);
          this.updateSessionContext(this.current);
        }

        this.current = nextTrack;
        nextTrack.startedAt = Date.now();
        nextTrack.pausedDurationMs = 0;
        nextTrack.playbackPositionSec = 0;
        this.pausedAt = null;

        this.isTransitioningPlayer = true;
        try {
          this.player.play(resource);
        } finally {
          this.isTransitioningPlayer = false;
        }

        killFfmpegProcess(oldFfmpeg);
        console.log(`[Crossfade] "${currentTrack.title}" -> "${nextTrack.title}"`);
        void recordPlayedTrack(this.guildId, nextTrack).catch(() => {});
        void this.primeUpcomingTracks(true);
        void this.sendNowPlaying(nextTrack);
        this.scheduleCrossfade(nextTrack, 0);
        resolve();
      });
    });
  }

  toggleFilter(filterName) {
    if (filterName === 'slowed') {
      this.filters.slowed = !this.filters.slowed;
      if (this.filters.slowed) {
        this.filters.speedup = false;
      }
    } else if (filterName === 'speedup') {
      this.filters.speedup = !this.filters.speedup;
      if (this.filters.speedup) {
        this.filters.slowed = false;
      }
    } else if (filterName === 'bassboost') {
      this.filters.bassboost = !this.filters.bassboost;
    } else if (filterName === 'eightD') {
      this.filters.eightD = !this.filters.eightD;
    }

    void this.applyCurrentFiltersLive();
    return this.filters[filterName];
  }

  toggleCrossfade() {
    this.crossfadeEnabled = !this.crossfadeEnabled;
    if (!this.crossfadeEnabled) {
      this.clearCrossfadeTimer();
    } else if (this.current) {
      this.scheduleCrossfade(this.current, Math.floor(this.getCurrentPlaybackPositionSec(this.current)));
    }
    return this.crossfadeEnabled;
  }

  async applyCurrentFiltersLive() {
    if (!this.current || this.player.state.status === AudioPlayerStatus.Idle) {
      void this.updateNowPlayingControls();
      return;
    }

    const item = this.current;
    if (!item.localPlaybackUrl && !item.streamUrl) {
      try {
        const info = await this.prepareStream(item);
        const prepared = await audioCache.prepareForPlayback(
          getStreamCacheKey(item),
          info,
          (srcUrl) => getStreamInfo(srcUrl, { timeoutMs: playbackStreamExtractTimeoutMs }),
          this.guildId
        );
        item.streamInfo = info;
        item.streamUrl = info.streamUrl;
        item.localPlaybackUrl = prepared.isLocal ? prepared.playbackUrl : null;
      } catch (err) {
        console.error('[MusicQueue] Failed to prepare stream for live filter:', err?.message || err);
        void this.updateNowPlayingControls();
        return;
      }
    }

    const currentPositionSec = Math.floor(this.getCurrentPlaybackPositionSec(item));
    const wasPaused = this.isPaused();

    this.isApplyingFilter = true;
    try {
      this.spawnFfmpegAndPlay(item, currentPositionSec);
      if (wasPaused) {
        this.player.pause();
        this.pausedAt = Date.now();
        this.clearCrossfadeTimer();
      }
    } catch (err) {
      console.error('[MusicQueue] Failed to apply filter live:', err?.message || err);
    } finally {
      this.isApplyingFilter = false;
    }

    void this.updateNowPlayingControls();
  }

  shouldStartPlayback() {
    return !this.current && !this.isStarting && this.player.state.status !== AudioPlayerStatus.Playing;
  }

  isPreparingPlayback() {
    return this.isStarting || (!this.current && this.items.some((item) => (
      item?.state === trackStates.queued || item?.state === trackStates.resolving
    )));
  }

  skip() {
    if (this.current?.isAutoplay && this.current.startedAt) {
      const playedSec = (Date.now() - this.current.startedAt - (this.current.pausedDurationMs || 0)) / 1000;
      if (playedSec < 25 && (!this.current.duration || this.current.duration > 40)) {
        this.autoplayEngine.recordQuickSkip(this.current);
        this.items = this.items.filter((queued) => !(queued.isAutoplay && this.autoplayEngine.isArtistDisliked(queued.artist)));
      }
    }

    this.isCrossfading = false;
    this.isApplyingFilter = false;
    this.isTransitioningPlayer = false;
    this.skipRequested = true;
    this.pausedAt = null;
    this.clearCrossfadeTimer();
    this.cleanupFfmpeg();
    this.playRequestId += 1;

    if (this.player.state.status !== AudioPlayerStatus.Idle) {
      this.player.stop(true);
    } else {
      if (this.current && !this.current.startedAt) {
        this.current = null;
      }
      if (this.loopCurrent && this.current) {
        this.current = null;
      }
      this.skipRequested = false;
      this.isStarting = false;
      void this.playNext();
    }
  }

  previous() {
    const previousItem = this.history.pop();
    if (!previousItem) {
      return false;
    }

    if (this.current) {
      this.items.unshift({
        ...this.current,
        playbackPositionSec: 0,
        pausedDurationMs: 0,
        startedAt: null
      });
    }

    this.items.unshift({
      ...previousItem,
      playbackPositionSec: 0,
      pausedDurationMs: 0,
      startedAt: null
    });
    this.current = null;
    this.isCrossfading = false;
    this.isApplyingFilter = false;
    this.isTransitioningPlayer = false;
    this.skipRequested = true;
    this.pausedAt = null;
    this.clearCrossfadeTimer();
    this.cleanupFfmpeg();
    this.playRequestId += 1;

    if (this.player.state.status !== AudioPlayerStatus.Idle) {
      this.player.stop(true);
    } else {
      this.skipRequested = false;
      this.isStarting = false;
      void this.playNext();
    }
    return true;
  }

  stop() {
    this.destroyed = true;
    if (this.prefetchDebounceTimer) {
      clearTimeout(this.prefetchDebounceTimer);
      this.prefetchDebounceTimer = null;
    }
    this.prefetchAbortController?.abort();
    this.prefetchAbortController = null;
    this.prefetchGeneration += 1;
    this.playRequestId += 1;
    this.clearDisconnectTimer();
    this.clearEmptyChannelTimer();
    this.clearCrossfadeTimer();

    audioCache.unpinAllForOwner(this.guildId);

    this.items = [];
    this.history = [];
    this.current = null;
    this.loopCurrent = false;
    this.autoplayEnabled = false;
    this.hasPlaybackError = false;
    this.autoplayHistory = [];
    this.sessionContext = [];
    this.sessionArtists.clear();
    this.activePlaylistTitle = null;
    this.lastManualSeed = null;
    this.autoplayEngine.reset();
    this.isCrossfading = false;
    this.isApplyingFilter = false;
    this.isTransitioningPlayer = false;
    this.skipRequested = true;
    this.isStarting = false;
    this.pausedAt = null;
    this.cleanupFfmpeg();
    void this.deleteNowPlayingMessage();
    try {
      this.player.stop(true);
    } catch {}
    try {
      this.connection?.destroy();
    } catch {}
    this.connection = null;
    queues.delete(this.guildId);
  }

  pause() {
    const ok = this.player.pause();
    if (ok && !this.pausedAt) {
      this.pausedAt = Date.now();
      this.clearCrossfadeTimer();
    }
    return ok;
  }

  resume() {
    const ok = this.player.unpause();
    if (ok && this.pausedAt) {
      if (this.current) {
        this.current.pausedDurationMs = (this.current.pausedDurationMs || 0) + (Date.now() - this.pausedAt);
        this.pausedAt = null;
        this.scheduleCrossfade(this.current, Math.floor(this.getCurrentPlaybackPositionSec(this.current)));
      } else {
        this.pausedAt = null;
      }
    }
    return ok;
  }

  isPaused() {
    return this.player.state.status === AudioPlayerStatus.Paused;
  }

  toggleLoop() {
    this.loopCurrent = !this.loopCurrent;
    return this.loopCurrent;
  }

  toggleAutoplay() {
    this.autoplayEnabled = !this.autoplayEnabled;
    if (this.autoplayEnabled && this.items.length < maxPrefetchTracks && (this.current || this.lastManualSeed)) {
      void this.primeUpcomingTracks(true);
    } else if (!this.autoplayEnabled) {
      this.items = this.items.filter((item) => !item.isAutoplay);
    }
    return this.autoplayEnabled;
  }

  replay() {
    if (!this.current) {
      return false;
    }

    this.items.unshift({
      ...this.current,
      playbackPositionSec: 0,
      pausedDurationMs: 0,
      startedAt: null
    });
    this.current = null;
    this.isCrossfading = false;
    this.isApplyingFilter = false;
    this.isTransitioningPlayer = false;
    this.skipRequested = true;
    this.pausedAt = null;
    this.clearCrossfadeTimer();
    this.cleanupFfmpeg();
    this.playRequestId += 1;

    if (this.player.state.status !== AudioPlayerStatus.Idle) {
      this.player.stop(true);
    } else {
      this.skipRequested = false;
      this.isStarting = false;
      void this.playNext();
    }
    return true;
  }

  clear() {
    if (this.prefetchDebounceTimer) {
      clearTimeout(this.prefetchDebounceTimer);
      this.prefetchDebounceTimer = null;
    }
    this.prefetchAbortController?.abort();
    this.prefetchGeneration += 1;
    for (const item of this.items) {
      const key = getStreamCacheKey(item);
      if (key) audioCache.unpin(key, this.guildId);
    }
    const removedCount = this.items.length;
    this.items = [];
    return removedCount;
  }

  shuffle() {
    for (let index = this.items.length - 1; index > 0; index -= 1) {
      const randomIndex = Math.floor(Math.random() * (index + 1));
      [this.items[index], this.items[randomIndex]] = [this.items[randomIndex], this.items[index]];
    }
    void this.primeUpcomingTracks(true);
  }

  cleanupFfmpeg() {
    this.clearCrossfadeTimer();
    if (this.ffmpeg) {
      killFfmpegProcess(this.ffmpeg);
      this.ffmpeg = null;
    }
  }

  ensureTrackCandidates(item) {
    const candidates = [];
    const primaryCandidate = toTrackCandidate(item);

    if (primaryCandidate) {
      candidates.push(primaryCandidate);
    }

    if (Array.isArray(item.candidates)) {
      candidates.push(...item.candidates.filter((c) => Boolean(c?.url && isUrl(c.url))));
    }

    item.candidates = dedupeTrackCandidates(candidates).slice(0, maxFallbackCandidates);
    return item.candidates;
  }

  async hydrateTrackMetadata(item) {
    if (!item?.url || item.metadataPromise || !needsTrackMetadata(item)) {
      return item;
    }

    item.metadataPromise = (async () => {
      try {
        const [hydrated] = await resolveYoutubeItems(item.url, item.requestedBy, {
          timeoutMs: metadataResolveTimeoutMs
        });

        if (hydrated?.url) {
          mergeTrackData(item, hydrated);
          this.ensureTrackCandidates(item);
        }
      } catch (error) {
        if (!isRecoverableTrackError(error) && !isTimeoutError(error) && !isNetworkAccessError(error)) {
          console.warn(`Metadata hydration failed for ${item.url}: ${error instanceof Error ? error.message : String(error)}`);
        }
      } finally {
        item.metadataPromise = null;
      }

      return item;
    })();

    return item.metadataPromise;
  }

  async resolveTrack(item, options = {}) {
    if (!item) {
      return item;
    }

    const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : searchResolveTimeoutMs;
    const background = options.background === true;

    if (item.state === trackStates.failed) {
      if (!background && (isTimeoutError(item.lastError) || !item.url)) {
        item.state = trackStates.queued;
        item.lastError = null;
      } else {
        throw new Error(item.lastError || 'Track is marked as failed');
      }
    }

    if (!item.resolvePromise && item.state !== trackStates.ready && item.state !== trackStates.fallbackReady) {
      item.state = trackStates.resolving;
      item.resolvePromise = (async () => {
        if (item.searchQuery && !item.url && (!Array.isArray(item.candidates) || item.candidates.length === 0)) {
          const candidateLimit = item.spotifyTitle ? 5 : Math.min(3, maxFallbackCandidates);
          const candidates = await resolveYoutubeItems(item.searchQuery, item.requestedBy, {
            limit: candidateLimit,
            preferMusic: Boolean(item.spotifyTitle),
            timeoutMs
          });

          let rankedCandidates = rankTrackCandidates(candidates, item)
            .filter((candidate) => candidate?.url && isUrl(candidate.url))
            .slice(0, maxFallbackCandidates);

          if (rankedCandidates.length === 0 && candidates.length > 0) {
            rankedCandidates = candidates.filter((candidate) => candidate?.url && isUrl(candidate.url)).slice(0, 1);
          }

          if (rankedCandidates.length === 0) {
            throw new Error(`No matching track found for: ${item.spotifyArtists?.join(', ') || item.title}`);
          }

          item.candidates = rankedCandidates.map((candidate) => ({
            title: candidate.title,
            url: candidate.url,
            duration: candidate.duration,
            thumbnail: candidate.thumbnail,
            artist: candidate.artist,
            httpHeaders: candidate.httpHeaders
          }));
          mergeTrackData(item, item.candidates[0]);
        } else {
          this.ensureTrackCandidates(item);
        }

        if (!item.url) {
          throw new Error('No matching track found for queued item');
        }

        item.state = item.candidates.length > 1 ? trackStates.fallbackReady : trackStates.ready;
        void this.hydrateTrackMetadata(item);
        return item;
      })().catch((error) => {
        item.lastError = error instanceof Error ? error.message : String(error);

        if (background) {
          item.state = trackStates.queued;
          return item;
        }

        item.state = trackStates.failed;
        throw error;
      }).finally(() => {
        item.resolvePromise = null;
      });
    }

    if (item.resolvePromise) {
      await item.resolvePromise;
    }

    if (!background && !item.url && (!Array.isArray(item.candidates) || item.candidates.length === 0)) {
      item.resolvePromise = null;
      item.state = trackStates.queued;
      return this.resolveTrack(item, options);
    }

    return item;
  }

  async prepareTrack(item) {
    await this.resolveTrack(item, { timeoutMs: playbackResolveTimeoutMs, background: false });
    return item;
  }

  getPlaybackCandidates(item) {
    this.ensureTrackCandidates(item);

    return item.candidates
      .filter((candidate) => candidate?.url && isUrl(candidate.url) && !item.failedCandidates.includes(candidate.url))
      .slice(0, maxFallbackCandidates);
  }

  async prepareStream(item, options = {}) {
    if (item.streamInfo?.streamUrl && (!item.streamInfo.expiresAt || Date.now() < item.streamInfo.expiresAt)) {
      return item.streamInfo;
    }

    const candidates = this.getPlaybackCandidates(item);
    const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : playbackStreamExtractTimeoutMs;
    let lastError = null;
    let lastNetworkError = null;

    if (item.streamPrefetchPromise) {
      const prefetched = await item.streamPrefetchPromise;
      item.streamPrefetchPromise = null;

      if (prefetched?.streamInfo?.streamUrl) {
        item.streamInfo = prefetched.streamInfo;
        item.prefetchedStreamUrl = prefetched.streamInfo.streamUrl;
        return prefetched.streamInfo;
      }

      lastError = prefetched?.error;
      if (isNetworkAccessError(prefetched?.error)) {
        lastNetworkError = prefetched.error;
      }
    }

    for (const candidate of candidates) {
      try {
        const info = await getStreamInfo(candidate.url, { timeoutMs });

        if (!info?.streamUrl) {
          throw new Error('Could not extract stream URL');
        }

        mergeTrackData(item, candidate);
        item.streamInfo = info;
        item.prefetchedStreamUrl = info.streamUrl;
        item.failedCandidates = item.failedCandidates.filter((url) => url !== candidate.url);
        void this.hydrateTrackMetadata(item);
        return info;
      } catch (error) {
        lastError = error;
        item.failedCandidates = [...new Set([...item.failedCandidates, candidate.url])];
        if (isNetworkAccessError(error)) {
          lastNetworkError = error;
        }
      }
    }

    item.state = trackStates.failed;
    item.lastError = lastError instanceof Error ? lastError.message : String(lastError || item.lastError || '');
    const finalError = lastNetworkError
      ?? lastError
      ?? (item.lastError ? new Error(item.lastError) : new Error('No playable source found'));
    throw finalError;
  }

  describeTrackFailure(item, error) {
    const title = item?.title || item?.searchQuery || item?.url || 'этот трек';
    const message = error instanceof Error ? error.message : String(error);

    if (message.includes('timed out')) {
      return `Не удалось быстро подготовить **${title}**. Пробую следующий трек.`;
    }

    if (message.includes('No matching track found') || message.includes('No playable source found')) {
      return `Не удалось найти воспроизводимый источник для **${title}**. Пробую следующий трек.`;
    }

    if (message.includes('EACCES') || message.includes('WinError 10013') || message.includes('Unable to download API page')) {
      return `YouTube недоступен для процесса бота (блокировка сети/фаервол). Проверьте доступ для **${title}**.`;
    }

    return `Не удалось запустить **${title}**. Пробую следующий трек.`;
  }

  primeUpcomingTracks(force = false) {
    if (this.destroyed) return;

    if (force) {
      this.prefetchGeneration += 1;
      this.prefetchAbortController?.abort();
      this.prefetchAbortController = null;
    }

    if (this.prefetchDebounceTimer) {
      clearTimeout(this.prefetchDebounceTimer);
      this.prefetchDebounceTimer = null;
    }

    if (this.backgroundPreparationPromise) {
      return;
    }

    const run = () => {
      if (this.destroyed || this.backgroundPreparationPromise) return;
      const currentGen = this.prefetchGeneration;
      const controller = new AbortController();
      this.prefetchAbortController = controller;

      this.backgroundPreparationPromise = (async () => {
        try {
          await this.runPrefetchPipeline(currentGen, controller.signal);
        } catch (error) {
          if (!controller.signal.aborted) {
            console.warn('[Prefetch] Pipeline error:', error?.message || error);
          }
        } finally {
          this.backgroundPreparationPromise = null;
          if (this.prefetchAbortController === controller) {
            this.prefetchAbortController = null;
          }
          if (!this.destroyed && this.prefetchGeneration !== currentGen && (this.items.length > 0 || (this.autoplayEnabled && this.current))) {
            void this.primeUpcomingTracks(true);
          }
        }
      })();
    };

    if (force) {
      run();
    } else {
      this.prefetchDebounceTimer = setTimeout(() => {
        this.prefetchDebounceTimer = null;
        run();
      }, 100);
      this.prefetchDebounceTimer.unref?.();
    }
  }

  async runPrefetchPipeline(gen, signal) {
    const isStale = () => this.destroyed || this.prefetchGeneration !== gen || signal?.aborted;

    // 1. Resolve search/Spotify metadata for up to 10 upcoming tracks in parallel
    const unresolvedSlice = this.items
      .slice(0, maxMetadataPrefetchTracks)
      .filter((item) => item && !item.url && (item.state === trackStates.queued || item.state === trackStates.resolving));

    if (unresolvedSlice.length > 0) {
      await runWithConcurrency(unresolvedSlice, prefetchConcurrency, async (item) => {
        if (isStale()) return;
        try {
          await this.resolveTrack(item, {
            timeoutMs: searchResolveTimeoutMs,
            background: true
          });
        } catch {
          // Handled during playback
        }
      });
    }

    if (isStale()) return;

    // 2. If Autoplay is enabled and buffer < 5 tracks, pick diverse batch in one step
    if (this.autoplayEnabled && this.items.length < maxPrefetchTracks && (this.current || this.lastManualSeed || this.items.length > 0)) {
      const needed = maxPrefetchTracks - this.items.length;
      try {
        const picked = await this.autoplayEngine.pickRecommendations(needed, this.getAutoplayContext());
        if (isStale() || !this.autoplayEnabled) return;

        for (const rec of picked) {
          if (this.items.length >= maxPrefetchTracks) break;
          const queuedAutoplay = createQueueItem(rec);
          this.items.push(queuedAutoplay);
          console.log(`[Autoplay] + "${queuedAutoplay.title}" (score ${rec.autoplayScore ?? '-'})`);
        }
      } catch (error) {
        console.warn('[Autoplay] Prefetch failed:', error?.message || error);
      }
    }

    if (isStale()) return;

    // 3. Extract stream info + pre-download audio into RAM + warm accent color for up to 5 tracks in parallel
    const streamTargets = this.items.slice(0, maxPrefetchTracks).filter((item) => Boolean(item?.url));
    const refreshFn = (srcUrl) => getStreamInfo(srcUrl, { timeoutMs: playbackStreamExtractTimeoutMs });

    await runWithConcurrency(streamTargets, prefetchConcurrency, async (item) => {
      if (isStale()) return;

      const cacheKey = getStreamCacheKey(item);
      if (cacheKey) audioCache.pin(cacheKey, this.guildId);

      if (!item.streamInfo || (item.streamInfo.expiresAt && Date.now() >= item.streamInfo.expiresAt)) {
        if (!item.streamPrefetchPromise) {
          item.streamPrefetchPromise = getStreamInfo(item.url, { timeoutMs: playbackStreamExtractTimeoutMs })
            .then((streamInfo) => {
              item.streamInfo = streamInfo;
              item.prefetchedStreamUrl = streamInfo.streamUrl;
              return { streamUrl: streamInfo.streamUrl, streamInfo };
            })
            .catch((error) => ({ error }));
        }
        await item.streamPrefetchPromise.catch(() => null);
      }

      if (isStale()) return;

      if (item.streamInfo?.streamUrl && cacheKey && !audioCache.isTrackFullyCached(cacheKey)) {
        await audioCache.prefetchTrack(cacheKey, item.streamInfo, refreshFn, signal).catch(() => false);
      }

      if (!isStale()) {
        void getTrackAccentColor(item);
      }
    });
  }

  rememberAutoplayTrack(track) {
    if (!track) return;
    const url = track.url || null;
    const title = track.title || track.searchQuery || '';
    const canon = getCanonicalTitle(title);
    const artist = track.artist ? track.artist.toLowerCase().trim() : '';

    this.autoplayHistory = [
      { url, canon, artist, title },
      ...this.autoplayHistory.filter((entry) => {
        if (typeof entry === 'string') return entry !== url;
        return entry.url !== url && (!canon || entry.canon !== canon);
      })
    ].slice(0, maxAutoplayMemorySize);
  }

  isRecentlyPlayed(track) {
    if (!track) return false;
    const url = track.url;
    const title = track.title || track.searchQuery || '';
    const canon = getCanonicalTitle(title);

    for (const entry of this.autoplayHistory) {
      if (typeof entry === 'string') {
        if (url && entry === url) return true;
        continue;
      }
      if (url && entry.url && entry.url === url) return true;
      if (canon && entry.canon && isSameSong(canon, entry.canon)) return true;
    }
    return false;
  }

  updateSessionContext(track) {
    if (!track) return;
    this.sessionContext = [track, ...this.sessionContext.filter((t) => t.url !== track.url)]
      .slice(0, maxSessionContextSize);

    if (!track.isAutoplay) {
      this.lastManualSeed = track;
    }

    const { artist } = extractCleanArtistAndSong(track);
    if (artist) {
      this.sessionArtists.add(artist.toLowerCase().trim());
    }
    if (track.sourcePlaylistTitle) {
      this.activePlaylistTitle = track.sourcePlaylistTitle;
    }
  }

  async sendNowPlaying(item) {
    if (!this.textChannel) return;
    this.nowPlayingItem = item;

    const componentsV2 = await this.createNowPlayingComponents(item);

    if (this.nowPlayingMessage) {
      try {
        if (componentsV2) {
          await this.nowPlayingMessage.edit({
            flags: MessageFlags.IsComponentsV2,
            components: componentsV2,
            content: null,
            allowedMentions: { users: [] }
          });
          return;
        }

        const duration = formatDuration(item.duration);
        const requester = formatRequester(item.requestedBy);
        const artist = item.artist || 'Unknown';
        const lines = [
          `Сейчас играет: **${item.title}**`,
          duration ? `Длительность: ${duration}` : null,
          requester ? `Поставил: ${requester}` : null,
          artist ? `Song By: ${artist}` : null
        ].filter(Boolean);

        await this.nowPlayingMessage.edit({
          content: lines.join('\n'),
          components: createPlayerControls(this.isPaused(), this.loopCurrent, this.autoplayEnabled, this.filters),
          allowedMentions: { users: [] }
        });
        return;
      } catch {
        this.nowPlayingMessage = null;
      }
    }

    if (componentsV2) {
      try {
        this.nowPlayingMessage = await this.textChannel.send({
          flags: MessageFlags.IsComponentsV2,
          components: componentsV2,
          allowedMentions: { users: [] }
        });
        return;
      } catch {
        // Fallback to standard message
      }
    }

    const duration = formatDuration(item.duration);
    const requester = formatRequester(item.requestedBy);
    const artist = item.artist || 'Unknown';
    const lines = [
      `Сейчас играет: **${item.title}**`,
      duration ? `Длительность: ${duration}` : null,
      requester ? `Поставил: ${requester}` : null,
      artist ? `Song By: ${artist}` : null
    ].filter(Boolean);

    this.nowPlayingMessage = await this.textChannel.send({
      content: lines.join('\n'),
      components: createPlayerControls(this.isPaused(), this.loopCurrent, this.autoplayEnabled, this.filters),
      allowedMentions: { users: [] }
    }).catch(() => null);
  }

  async updateNowPlayingControls() {
    if (!this.nowPlayingMessage) return;

    const displayTrack = this.current || this.nowPlayingItem;

    if (displayTrack) {
      const componentsV2 = await this.createNowPlayingComponents(displayTrack);
      if (componentsV2) {
        try {
          await this.nowPlayingMessage.edit({
            flags: MessageFlags.IsComponentsV2,
            components: componentsV2,
            allowedMentions: { users: [] }
          });
          return;
        } catch {
          // Fallback
        }
      }
    }

    const duration = displayTrack ? formatDuration(displayTrack.duration) : null;
    const requester = displayTrack ? formatRequester(displayTrack.requestedBy) : null;
    const artist = displayTrack?.artist || 'Unknown';
    const lines = displayTrack ? [
      `Сейчас играет: **${displayTrack.title}**`,
      duration ? `Длительность: ${duration}` : null,
      requester ? `Поставил: ${requester}` : null,
      artist ? `Song By: ${artist}` : null
    ].filter(Boolean) : [];

    await this.nowPlayingMessage.edit({
      content: lines.length > 0 ? lines.join('\n') : null,
      components: createPlayerControls(this.isPaused(), this.loopCurrent, this.autoplayEnabled, this.filters),
      allowedMentions: { users: [] }
    }).catch(() => {});
  }

  async createNowPlayingComponents(item) {
    try {
      const duration = formatDuration(item.duration) || '?:??';
      const requester = formatRequester(item.requestedBy);
      const artist = item.artist || 'Unknown';
      const status = this.isPaused() ? 'Paused' : 'Playing';
      const loopStatus = this.loopCurrent ? 'Loop on' : 'Loop off';
      const autoplayStatus = this.autoplayEnabled ? 'Autoplay on' : 'Autoplay off';

      const eqIcon = this.isPaused() ? '<:Kach:1172572415239401542>' : '<:Varvar:1172573027217702974>';
      const header = this.isPaused() ? `# ${eqIcon} Сейчас на паузе` : `# ${eqIcon} Сейчас играет`;

      const sourceBadge = item.spotifyTitle ? '**Spotify**' : '**YouTube Music**';
      const audioBadge = '`4K ultraHD`';

      const autoplayNote = item.isAutoplay
        ? `\n> *Рекомендация Autoplay • Похоже на «${item.autoplaySeedTitle || 'предыдущий трек'}»*`
        : '';

      const body = [
        header,
        '',
        `### ${formatTrackTitle(item)}`,
        `**${artist}** • \`${duration}\` • ${sourceBadge} • ${audioBadge}`,
        `Заказал: ${requester}${autoplayNote}`
      ].join('\n');

      const filterLabels = [];
      if (this.filters.bassboost || this.filters.bassboostHard) filterLabels.push('Bassboost Hard');
      if (this.filters.slowed) filterLabels.push('Slowed + Reverb');
      if (this.filters.speedup) filterLabels.push('Speed UP');
      if (this.filters.eightD) filterLabels.push('8D Audio');
      const filterText = filterLabels.length > 0 ? ` • Filters: ${filterLabels.join(', ')}` : '';
      const crossfadeText = this.crossfadeEnabled ? ` • Crossfade: ${this.crossfadeDuration}s` : '';

      const footer = `${status} • Queue: ${this.items.length} • ${loopStatus} • ${autoplayStatus}${crossfadeText}${filterText} • ${formatDiscordTimestamp()}`;

      const accentColor = await getTrackAccentColor(item);
      const container = new ContainerBuilder().setAccentColor(accentColor);

      if (item.thumbnail) {
        container.addSectionComponents(
          new SectionBuilder()
            .addTextDisplayComponents(new TextDisplayBuilder().setContent(body))
            .setThumbnailAccessory(
              new ThumbnailBuilder()
                .setURL(item.thumbnail)
                .setDescription(item.title || 'Track cover')
            )
        );
      } else {
        container.addTextDisplayComponents(new TextDisplayBuilder().setContent(body));
      }

      const controls = createPlayerControls(this.isPaused(), this.loopCurrent, this.autoplayEnabled, this.filters);

      container
        .addSeparatorComponents(
          new SeparatorBuilder()
            .setDivider(true)
            .setSpacing(SeparatorSpacingSize.Small)
        )
        .addActionRowComponents(controls[0], controls[1])
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(footer))
        .addSeparatorComponents(
          new SeparatorBuilder()
            .setDivider(false)
            .setSpacing(SeparatorSpacingSize.Small)
        )
        .addActionRowComponents(controls[2]);

      return [container];
    } catch {
      return null;
    }
  }

  async deleteNowPlayingMessage() {
    if (!this.nowPlayingMessage) return;

    const message = this.nowPlayingMessage;
    this.nowPlayingMessage = null;
    await message.delete().catch(() => {});
  }

  scheduleEmptyChannelLeave(delayMs = 60_000) {
    if (this.emptyChannelTimer || this.destroyed) return;
    this.emptyChannelTimer = setTimeout(() => {
      this.emptyChannelTimer = null;
      if (!this.destroyed) {
        this.textChannel?.send('В голосовом канале никого не осталось — отключаюсь.').catch(() => {});
        this.stop();
      }
    }, delayMs);
    this.emptyChannelTimer.unref?.();
  }

  clearEmptyChannelTimer() {
    if (this.emptyChannelTimer) {
      clearTimeout(this.emptyChannelTimer);
      this.emptyChannelTimer = null;
    }
  }

  scheduleDisconnect() {
    this.clearDisconnectTimer();
    this.disconnectTimer = setTimeout(() => {
      this.disconnectTimer = null;
      if (!this.current && this.items.length === 0) {
        this.destroyed = true;
        this.clearEmptyChannelTimer();
        audioCache.unpinAllForOwner(this.guildId);
        this.prefetchAbortController?.abort();
        void this.deleteNowPlayingMessage();
        this.connection?.destroy();
        this.connection = null;
        queues.delete(this.guildId);
      }
    }, 120_000);
    this.disconnectTimer.unref?.();
  }

  clearDisconnectTimer() {
    if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
  }
}
