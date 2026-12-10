// Discord Music Bot — Spotify / Yandex.Music-style Autoplay Engine
import {
  extractArtistFromTitle,
  extractYoutubeVideoId,
  fetchYoutubeMusicRadio,
  fetchYoutubeNextRelated,
  isUrl,
  resolveYoutubeItems,
  searchYoutubeMusicHttp
} from './youtube.js';

const CYRILLIC_TO_LATIN_MAP = {
  'а':'a','б':'b','в':'v','г':'g','д':'d','е':'e','ё':'e','ж':'zh','з':'z','и':'i','й':'y',
  'к':'k','л':'l','м':'m','н':'n','о':'o','п':'p','р':'r','с':'s','т':'t','у':'u','ф':'f',
  'х':'kh','ц':'ts','ч':'ch','ш':'sh','щ':'shch','ъ':'','ы':'y','ь':'','э':'e','ю':'yu','я':'ya'
};

export function toLatin(text) {
  return String(text || '')
    .toLowerCase()
    .split('')
    .map((char) => CYRILLIC_TO_LATIN_MAP[char] || char)
    .join('');
}

export function normalizeMatchText(value) {
  return String(value || '')
    .normalize('NFKD')
    .replaceAll(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replaceAll(/[\[\]\(\)\-_,.!?'"`~:;\\/|]+/g, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim();
}

export function hasCyrillic(text) {
  return /[а-яё]/i.test(String(text || ''));
}

export function cleanTokens(text) {
  return normalizeMatchText(text)
    .replace(/\b(feat|ft|featuring|official|audio|video|lyrics|remastered|remaster|topic)\b/gi, '')
    .split(/\s+/)
    .filter((word) => word.length > 1);
}

export function getCanonicalTitle(raw) {
  if (!raw) return '';
  return String(raw)
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\s*-\s*topic/gi, '')
    .replace(/\s*\[[^\]]*\]/g, ' ')
    .replace(/\s*\([^)]*\)/g, ' ')
    .replace(/\b(feat|ft|featuring|official|audio|video|music video|lyric|lyrics|клип|премьера|remaster|remastered|hd|4k|slowed|speed up|sped up|remix|edit)\b/gi, ' ')
    .replace(/[^\p{L}\p{N}]/gu, '')
    .trim();
}

export function isSameSong(titleA, titleB) {
  const normA = getCanonicalTitle(titleA);
  const normB = getCanonicalTitle(titleB);
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  if (normA.length >= 6 && normB.length >= 6) {
    if (normA.includes(normB) || normB.includes(normA)) return true;
  }
  return false;
}

export function cleanChannelOrArtistName(name) {
  if (!name) return '';
  return String(name)
    .replace(/\s*-\s*topic$/i, '')
    .replace(/\s+(?:for\s+discord|official(?:\s+channel)?|music|vevo|records|beats|tv)\b/gi, '')
    .trim();
}

export function extractCleanArtistAndSong(track) {
  let artist = track?.artist ? String(track.artist).trim() : '';
  const title = track?.title
    ? String(track.title).trim()
    : (track?.searchQuery ? String(track.searchQuery).trim() : '');

  artist = cleanChannelOrArtistName(artist);

  const titleArtist = extractArtistFromTitle(title);
  if (titleArtist) {
    const looksLikeUploader = !artist || /\b(records|music|vevo|channel|tv|beats|edits|sound|sounds|prod|label)\b/i.test(artist);
    if (looksLikeUploader || !artist || titleArtist.toLowerCase() === artist.toLowerCase() || (artist.length > 25 && titleArtist.length < 25)) {
      artist = titleArtist;
    }
  }

  if (!artist && track?.searchQuery) {
    const queryArtist = extractArtistFromTitle(track.searchQuery);
    if (queryArtist) {
      artist = queryArtist;
    }
  }

  artist = cleanChannelOrArtistName(artist);

  const cleanTitle = title
    .replace(/^([^\n]+?)\s+[\-\—\–\|]\s+/i, '')
    .replace(/\s*\[[^\]]*\]/g, ' ')
    .replace(/\s*\([^)]*\)/g, ' ')
    .replace(/\b(official|audio|video|music video|lyric|lyrics|клип|премьера|remaster|remastered|hd|4k)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return { artist, cleanTitle };
}

// Always non-music / unusable YouTube clutter
const ALWAYS_JUNK_TERMS = [
  'karaoke', 'караоке', 'минусовка',
  'reaction', 'реакция',
  '1 hour', '10 hours', '1 час', '10 часов', 'loop', 'зациклен',
  'full album', 'весь альбом', 'megamix',
  '8d audio', '8d',
  'tutorial', 'guide', 'гайд', 'полный гайд', 'обзор', 'review',
  'how to', 'how to setup', 'как настроить', 'как добавить', 'как искать',
  'discord bot', 'дискорд бот', 'дискорд сервер', 'discord server', 'jockie music',
  'разбор', 'разбор клипа', 'разбор трека', 'подкаст', 'podcast', 'интервью', 'interview'
];

function detectSeedStyle(track, playlistTitle = '') {
  const combined = `${track?.title || ''} ${track?.rawTitle || ''} ${track?.searchQuery || ''} ${playlistTitle || ''}`.toLowerCase();
  return {
    wantsRemix: /\b(remix|rmx|club\s*edit|club\s*mix|techno|hardstyle|bootleg|flip|vip\s*mix|mashup)\b|ремикс|техно|клуб/.test(combined),
    wantsPhonk: /\b(phonk|memphis|drift)\b|фонк/.test(combined),
    wantsSlowed: /\b(slowed|reverb)\b|замедлен/.test(combined),
    wantsSpeedup: /\b(sped\s*up|speed\s*up|speedup|nightcore)\b|ускорен/.test(combined),
    wantsLive: /\b(live|concert|unplugged|acoustic)\b|лайв|концерт|акуст/.test(combined),
    wantsCover: /\b(cover|instrumental)\b|кавер|минус/.test(combined),
    wantsOst: /\b(ost|soundtrack)\b|саундтрек/.test(combined)
  };
}

function isCandidateStyleMismatch(title, style) {
  if (!title) return false;
  const lower = String(title).toLowerCase();

  if (ALWAYS_JUNK_TERMS.some((term) => lower.includes(term))) {
    return true;
  }

  if (!style.wantsSlowed && /\b(slowed|reverb)\b|замедлен/.test(lower)) return true;
  if (!style.wantsSpeedup && /\b(sped\s*up|speed\s*up|speedup|nightcore)\b|ускорен/.test(lower)) return true;
  if (!style.wantsLive && /\b(live\s+at|live\s+session|live\s+performance|концерт|авторадио)\b|\((?:[^)]*\blive\b[^)]*)\)|\[(?:[^\]]*\blive\b[^\]]*)\]/i.test(lower)) return true;
  if (!style.wantsCover && /\b(cover\s+by|piano\s+cover|guitar\s+cover|acoustic\s+cover|vocal\s+cover|кавер|instrumental\s+version)\b|\((?:[^)]*\b(?:cover|кавер|instrumental)\b[^)]*)\)|\[(?:[^\]]*\b(?:cover|кавер|instrumental)\b[^\]]*)\]/i.test(lower)) return true;

  if (!style.wantsRemix && !style.wantsPhonk) {
    if (/\b(remix|rmx|bootleg|mashup|hardstyle|bass\s*boost|bassboost)\b|ремикс|мэшап|мешап|хардстайл/.test(lower)) {
      return true;
    }
  }

  return false;
}

// Shared short-lived cache for Deezer artist graph across queues
const deezerArtistCache = new Map();
const DEEZER_CACHE_TTL_MS = 30 * 60 * 1_000;
const MAX_DEEZER_CACHE_SIZE = 150;

async function fetchDeezerGraph(artistName, songTitle = '') {
  const cleanArtist = cleanChannelOrArtistName(artistName);
  if (!cleanArtist && !songTitle) {
    return { artistId: null, relatedArtists: [], radioTracks: [] };
  }

  const cacheKey = normalizeMatchText(cleanArtist || songTitle);
  const cached = deezerArtistCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < DEEZER_CACHE_TTL_MS) {
    return cached.data;
  }

  try {
    let artistId = null;

    if (cleanArtist) {
      const res = await fetch(`https://api.deezer.com/search/artist?q=${encodeURIComponent(cleanArtist)}&limit=1`, {
        signal: AbortSignal.timeout(1800)
      });
      if (res.ok) {
        const json = await res.json().catch(() => null);
        artistId = json?.data?.[0]?.id || null;
      }
    }

    if (!artistId && songTitle) {
      const q = cleanArtist ? `${cleanArtist} ${songTitle}` : songTitle;
      const res = await fetch(`https://api.deezer.com/search/track?q=${encodeURIComponent(q)}&limit=1`, {
        signal: AbortSignal.timeout(1800)
      });
      if (res.ok) {
        const json = await res.json().catch(() => null);
        artistId = json?.data?.[0]?.artist?.id || null;
      }
    }

    if (!artistId) {
      return { artistId: null, relatedArtists: [], radioTracks: [] };
    }

    const [relRes, radRes] = await Promise.allSettled([
      fetch(`https://api.deezer.com/artist/${artistId}/related?limit=12`, { signal: AbortSignal.timeout(1800) }),
      fetch(`https://api.deezer.com/artist/${artistId}/radio?limit=20`, { signal: AbortSignal.timeout(1800) })
    ]);

    const relatedArtists = [];
    if (relRes.status === 'fulfilled' && relRes.value?.ok) {
      const relJson = await relRes.value.json().catch(() => null);
      for (const a of relJson?.data || []) {
        if (a?.name) relatedArtists.push(a.name.trim());
      }
    }

    const radioTracks = [];
    if (radRes.status === 'fulfilled' && radRes.value?.ok) {
      const radJson = await radRes.value.json().catch(() => null);
      for (const t of radJson?.data || []) {
        if (t?.title && t?.artist?.name) {
          radioTracks.push({
            title: `${t.artist.name.trim()} - ${t.title.trim()}`,
            rawTitle: t.title.trim(),
            artist: t.artist.name.trim(),
            duration: Number.isFinite(t.duration) ? t.duration : null
          });
        }
      }
    }

    const result = { artistId, relatedArtists, radioTracks };
    if (deezerArtistCache.size >= MAX_DEEZER_CACHE_SIZE) {
      deezerArtistCache.delete(deezerArtistCache.keys().next().value);
    }
    deezerArtistCache.set(cacheKey, { timestamp: Date.now(), data: result });
    return result;
  } catch {
    return { artistId: null, relatedArtists: [], radioTracks: [] };
  }
}

function splitArtistTokens(artistString) {
  if (!artistString) return [];
  return String(artistString)
    .split(/,|&|\bfeat\.?\b|\bft\.?\b|\bи\b|\bx\b/i)
    .map((part) => normalizeMatchText(cleanChannelOrArtistName(part)))
    .filter((part) => part.length >= 2);
}

function artistsOverlap(artistA, artistB) {
  const tokensA = splitArtistTokens(artistA);
  const tokensB = splitArtistTokens(artistB);
  if (tokensA.length === 0 || tokensB.length === 0) return false;

  for (const a of tokensA) {
    for (const b of tokensB) {
      if (a === b) return true;
      if (a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a))) {
        return true;
      }
    }
  }
  return false;
}

const POOL_TTL_MS = 15 * 60 * 1_000;
const DISLIKE_TTL_MS = 30 * 60 * 1_000;

export class AutoplayEngine {
  constructor() {
    this.pool = null; // { anchorKey, candidates, relatedArtists, seedStyle, seedYear, seedIsCyrillic, createdAt }
    this.dislikedArtists = new Map(); // normArtist -> expiresAt
    this.dislikedUrls = new Set();
    this.inFlightPoolPromise = null;
  }

  reset() {
    this.pool = null;
    this.dislikedArtists.clear();
    this.dislikedUrls.clear();
    this.inFlightPoolPromise = null;
  }

  invalidatePool() {
    this.pool = null;
  }

  /**
   * Called when user skips an autoplay track quickly (< 25s) to steer recommendations away.
   */
  recordQuickSkip(track) {
    if (!track) return;
    if (track.url) this.dislikedUrls.add(track.url);
    const { artist } = extractCleanArtistAndSong(track);
    const normArtist = normalizeMatchText(artist);
    if (normArtist && normArtist.length >= 2) {
      this.dislikedArtists.set(normArtist, Date.now() + DISLIKE_TTL_MS);
    }
    if (this.pool) {
      this.pool.candidates = this.pool.candidates.filter((c) => {
        if (track.url && c.url === track.url) return false;
        if (normArtist && artistsOverlap(c.artist, normArtist)) return false;
        return true;
      });
    }
  }

  isArtistDisliked(artist) {
    const norm = normalizeMatchText(cleanChannelOrArtistName(artist));
    if (!norm) return false;
    const now = Date.now();
    for (const [disliked, expiresAt] of this.dislikedArtists.entries()) {
      if (expiresAt <= now) {
        this.dislikedArtists.delete(disliked);
        continue;
      }
      if (artistsOverlap(norm, disliked)) return true;
    }
    return false;
  }

  /**
   * Selects up to `count` diverse, Spotify/Yandex.Music-style recommended tracks.
   */
  async pickRecommendations(count, context) {
    const {
      seedTrack,
      secondarySeedTrack = null,
      sessionArtists = [],
      activePlaylistTitle = null,
      recentTracks = [],
      queuedTracks = [],
      currentTrack = null,
      isPlayedRecentlyFn = () => false
    } = context;

    if (!seedTrack) return [];

    await this.ensurePool({
      seedTrack,
      secondarySeedTrack,
      sessionArtists,
      activePlaylistTitle,
      recentTracks,
      queuedTracks,
      currentTrack,
      isPlayedRecentlyFn
    });

    if (!this.pool || this.pool.candidates.length === 0) {
      return [];
    }

    const picked = [];
    // Rolling window of recent artists (most recent first) to enforce natural radio pacing
    const rollingArtists = [
      ...[...queuedTracks].reverse(),
      currentTrack,
      ...[...recentTracks].reverse()
    ]
      .filter(Boolean)
      .slice(0, 8)
      .map((t) => cleanChannelOrArtistName(extractCleanArtistAndSong(t).artist || t.artist || ''))
      .filter(Boolean);

    for (let slot = 0; slot < count; slot += 1) {
      const available = this.pool.candidates.filter((cand) => {
        if (!cand?.url || !isUrl(cand.url)) return false;
        if (this.dislikedUrls.has(cand.url)) return false;
        if (this.isDuplicateCandidate(cand, seedTrack, currentTrack, [...queuedTracks, ...picked], recentTracks, isPlayedRecentlyFn)) {
          return false;
        }
        return true;
      });

      if (available.length === 0) break;

      const scored = available.map((cand) => ({
        candidate: cand,
        score: this.scoreCandidate(cand, {
          seedTrack,
          relatedArtists: this.pool.relatedArtists,
          sessionArtists,
          seedStyle: this.pool.seedStyle,
          seedYear: this.pool.seedYear,
          seedIsCyrillic: this.pool.seedIsCyrillic,
          rollingArtists
        })
      }));

      scored.sort((a, b) => b.score - a.score);

      const best = scored[0].candidate;
      const bestScore = scored[0].score;
      const fallbacks = scored.slice(1, 4).map((s) => s.candidate);

      // Remove chosen + same-song clones from pool
      this.pool.candidates = this.pool.candidates.filter(
        (c) => c.url !== best.url && !isSameSong(c.rawTitle || c.title, best.rawTitle || best.title)
      );

      const bestArtist = cleanChannelOrArtistName(extractCleanArtistAndSong(best).artist || best.artist || '');
      if (bestArtist) {
        rollingArtists.unshift(bestArtist);
        if (rollingArtists.length > 8) rollingArtists.pop();
      }

      picked.push({
        ...best,
        candidates: fallbacks,
        isAutoplay: true,
        autoplaySeedTitle: seedTrack.title || seedTrack.searchQuery,
        autoplayScore: Math.round(bestScore)
      });
    }

    return picked;
  }

  async ensurePool(context) {
    const { seedTrack } = context;
    const anchorKey = seedTrack.url || seedTrack.title || seedTrack.searchQuery || '';

    const poolValid = this.pool
      && this.pool.anchorKey === anchorKey
      && Date.now() - this.pool.createdAt < POOL_TTL_MS
      && this.pool.candidates.length >= 4;

    if (poolValid) return;

    if (this.inFlightPoolPromise) {
      return this.inFlightPoolPromise;
    }

    this.inFlightPoolPromise = this.buildPool(context, anchorKey).finally(() => {
      this.inFlightPoolPromise = null;
    });

    return this.inFlightPoolPromise;
  }

  async buildPool(context, anchorKey) {
    const {
      seedTrack,
      secondarySeedTrack,
      sessionArtists = [],
      activePlaylistTitle = null,
      recentTracks = [],
      queuedTracks = [],
      currentTrack = null,
      isPlayedRecentlyFn = () => false
    } = context;

    const { artist: primaryArtist, cleanTitle: primaryTitle } = extractCleanArtistAndSong(seedTrack);
    const seedStyle = detectSeedStyle(seedTrack, activePlaylistTitle);
    const seedIsCyrillic = hasCyrillic(seedTrack.title)
      || hasCyrillic(primaryArtist)
      || hasCyrillic(seedTrack.searchQuery || '')
      || hasCyrillic(seedTrack.artist || '');

    let seedVideoId = extractYoutubeVideoId(seedTrack.url);
    if (!seedVideoId && (seedTrack.searchQuery || seedTrack.title)) {
      try {
        const [resolved] = await resolveYoutubeItems(seedTrack.searchQuery || seedTrack.title, 'Autoplay', {
          limit: 1,
          preferMusic: Boolean(seedTrack.spotifyTitle),
          timeoutMs: 5000
        });
        if (resolved?.url) {
          seedVideoId = extractYoutubeVideoId(resolved.url);
        }
      } catch {}
    }

    const secondaryVideoId = secondarySeedTrack?.url
      ? extractYoutubeVideoId(secondarySeedTrack.url)
      : null;

    // Parallel discovery: YTM Track Radio + Secondary Session Radio + Deezer Artist Graph
    const [primaryRadioRes, secondaryRadioRes, deezerRes] = await Promise.allSettled([
      seedVideoId ? fetchYoutubeMusicRadio(seedVideoId, 'Autoplay', { timeoutMs: 4500 }) : Promise.resolve([]),
      secondaryVideoId && secondaryVideoId !== seedVideoId
        ? fetchYoutubeMusicRadio(secondaryVideoId, 'Autoplay', { timeoutMs: 4000 })
        : Promise.resolve([]),
      fetchDeezerGraph(primaryArtist, primaryTitle)
    ]);

    const primaryRadio = primaryRadioRes.status === 'fulfilled' ? primaryRadioRes.value : [];
    const secondaryRadio = secondaryRadioRes.status === 'fulfilled'
      ? secondaryRadioRes.value.map((t) => ({ ...t, source: 'secondary_ytm_radio' }))
      : [];
    const deezer = deezerRes.status === 'fulfilled'
      ? deezerRes.value
      : { artistId: null, relatedArtists: [], radioTracks: [] };

    // Detect seed release year from YTM entry 0 if available
    const seedInRadio = primaryRadio.find((t) => t.videoId === seedVideoId);
    const seedYear = seedTrack.year || seedInRadio?.year || null;

    const combinedRaw = [...primaryRadio, ...secondaryRadio];

    // Blend top 2 diverse Deezer Radio picks (resolved via YTM Songs search) for Spotify/Yandex-style discovery
    if (deezer.radioTracks.length > 0) {
      const existingArtists = new Set(combinedRaw.slice(0, 8).map((t) => normalizeMatchText(t.artist)));
      const deezerPicks = [];
      const seenDeezerArtists = new Set();

      for (const dt of deezer.radioTracks) {
        const normA = normalizeMatchText(dt.artist);
        if (!normA || seenDeezerArtists.has(normA)) continue;
        if (primaryArtist && artistsOverlap(normA, primaryArtist)) continue;
        if (this.isArtistDisliked(normA)) continue;
        if (isSameSong(dt.rawTitle, primaryTitle)) continue;

        // Prefer artists not already dominating top YTM slots
        if (!existingArtists.has(normA) || deezerPicks.length === 0) {
          seenDeezerArtists.add(normA);
          deezerPicks.push(dt);
        }
        if (deezerPicks.length >= 2) break;
      }

      if (deezerPicks.length > 0) {
        const resolvedDeezer = await Promise.allSettled(
          deezerPicks.map(async (dp) => {
            const [ytmMatch] = await searchYoutubeMusicHttp(`${dp.artist} ${dp.rawTitle}`, 1, 'Autoplay', {
              songsOnly: true,
              timeoutMs: 3500
            }).catch(() => []);
            if (ytmMatch?.url && isSameSong(ytmMatch.rawTitle || ytmMatch.title, dp.rawTitle)) {
              return {
                ...ytmMatch,
                source: 'deezer_radio',
                isOfficialMusic: true,
                radioRank: 3
              };
            }
            return null;
          })
        );

        for (const r of resolvedDeezer) {
          if (r.status === 'fulfilled' && r.value) {
            combinedRaw.push(r.value);
          }
        }
      }
    }

    // Fallback if YTM Radio yielded too few items (rare non-music/obscure video)
    if (combinedRaw.length < 8) {
      const fallbackPromises = [];
      if (seedVideoId) {
        fallbackPromises.push(fetchYoutubeNextRelated(seedVideoId, 'Autoplay', { timeoutMs: 4000 }));
      }
      const searchQueries = [];
      if (primaryArtist) {
        searchQueries.push(`${primaryArtist} ${seedIsCyrillic ? 'популярные песни' : 'popular tracks'}`);
      }
      for (const rel of deezer.relatedArtists.slice(0, 2)) {
        searchQueries.push(rel);
      }
      for (const q of searchQueries.slice(0, 3)) {
        fallbackPromises.push(
          searchYoutubeMusicHttp(q, 6, 'Autoplay', { timeoutMs: 3500 })
            .catch(() => resolveYoutubeItems(q, 'Autoplay', { limit: 6, timeoutMs: 4500 }).catch(() => []))
        );
      }

      const fallbackResults = await Promise.allSettled(fallbackPromises);
      for (const res of fallbackResults) {
        if (res.status === 'fulfilled' && Array.isArray(res.value)) {
          combinedRaw.push(...res.value);
        }
      }
    }

    // Deduplicate & filter
    const seenUrls = new Set();
    const seenTitles = new Set();
    const cleanCandidates = [];
    const maxAllowedDuration = seedTrack.duration && seedTrack.duration > 540 ? seedTrack.duration * 1.4 : 540;

    for (const cand of combinedRaw) {
      if (!cand?.url || !isUrl(cand.url)) continue;
      if (seenUrls.has(cand.url)) continue;

      const candKeyTitle = getCanonicalTitle(cand.rawTitle || cand.title);
      if (candKeyTitle && seenTitles.has(candKeyTitle)) continue;

      if (this.isDuplicateCandidate(cand, seedTrack, currentTrack, queuedTracks, recentTracks, isPlayedRecentlyFn)) {
        continue;
      }

      const dur = Number(cand.duration);
      if (Number.isFinite(dur) && (dur < 45 || dur > maxAllowedDuration)) {
        continue;
      }

      if (isCandidateStyleMismatch(cand.rawTitle || cand.title, seedStyle)) {
        continue;
      }

      // Guard non-catalog fallback hits against unrelated script collisions
      if (cand.source !== 'ytm_radio' && cand.source !== 'deezer_radio' && cand.source !== 'secondary_ytm_radio') {
        const candIsCyr = hasCyrillic(cand.title) || hasCyrillic(cand.artist);
        const isKnownArtist = (primaryArtist && artistsOverlap(cand.artist, primaryArtist))
          || deezer.relatedArtists.some((r) => artistsOverlap(cand.artist, r));
        if (seedIsCyrillic !== candIsCyr && !isKnownArtist) {
          continue;
        }
      }

      seenUrls.add(cand.url);
      if (candKeyTitle) seenTitles.add(candKeyTitle);
      cleanCandidates.push(cand);
    }

    this.pool = {
      anchorKey,
      candidates: cleanCandidates,
      relatedArtists: deezer.relatedArtists,
      seedStyle,
      seedYear,
      seedIsCyrillic,
      createdAt: Date.now()
    };
  }

  isDuplicateCandidate(cand, seedTrack, currentTrack, queuedTracks, recentTracks, isPlayedRecentlyFn) {
    if (!cand) return true;
    const candTitle = cand.rawTitle || cand.title || '';

    if (seedTrack) {
      if (cand.url && seedTrack.url && cand.url === seedTrack.url) return true;
      if (isSameSong(candTitle, seedTrack.rawTitle || seedTrack.title || seedTrack.searchQuery || '')) return true;
    }

    if (currentTrack) {
      if (cand.url && currentTrack.url && cand.url === currentTrack.url) return true;
      if (isSameSong(candTitle, currentTrack.rawTitle || currentTrack.title || currentTrack.searchQuery || '')) return true;
    }

    for (const item of queuedTracks) {
      if (item?.url && cand.url && item.url === cand.url) return true;
      if (isSameSong(candTitle, item?.rawTitle || item?.title || item?.searchQuery || '')) return true;
    }

    for (const recent of recentTracks) {
      if (recent?.url && cand.url && recent.url === cand.url) return true;
      if (isSameSong(candTitle, recent?.rawTitle || recent?.title || recent?.searchQuery || '')) return true;
    }

    if (isPlayedRecentlyFn(cand)) return true;

    return false;
  }

  scoreCandidate(cand, ctx) {
    const {
      seedTrack,
      relatedArtists = [],
      sessionArtists = [],
      seedStyle,
      seedYear,
      seedIsCyrillic,
      rollingArtists = []
    } = ctx;

    let score = 20;

    // 1. Collaborative / Audio Similarity Rank from source
    const rank = Number.isFinite(cand.radioRank) ? cand.radioRank : 15;
    if (cand.source === 'ytm_radio') {
      score += Math.max(10, 45 - rank * 1.1);
    } else if (cand.source === 'deezer_radio') {
      score += 38;
    } else if (cand.source === 'secondary_ytm_radio') {
      score += Math.max(8, 30 - rank * 0.8);
    } else {
      score += 12;
    }

    // 2. Official music catalog quality
    if (cand.isOfficialMusic) {
      score += 12;
    }

    const candArtist = cleanChannelOrArtistName(cand.artist || '');

    // 3. Multi-source consensus (Deezer related artist graph)
    if (candArtist && relatedArtists.some((rel) => artistsOverlap(candArtist, rel))) {
      score += 24;
    }

    // 4. Session / Playlist artist affinity
    if (candArtist && sessionArtists.some((sa) => artistsOverlap(candArtist, sa))) {
      score += 18;
    }

    // 5. Release era / year proximity
    if (seedYear && cand.year) {
      const yearDiff = Math.abs(seedYear - cand.year);
      if (yearDiff <= 3) score += 12;
      else if (yearDiff <= 7) score += 6;
      else if (yearDiff >= 20 && !(seedTrack.artist && artistsOverlap(candArtist, seedTrack.artist))) {
        score -= 12;
      }
    }

    // 6. Language / script coherence
    const candIsCyrillic = hasCyrillic(cand.title) || hasCyrillic(candArtist);
    if (seedIsCyrillic === candIsCyrillic) {
      score += 12;
    } else if (seedIsCyrillic && !cand.isOfficialMusic) {
      score -= 22;
    }

    // 7. Style / energy alignment (e.g. remix / phonk context)
    const candLower = String(cand.title || '').toLowerCase();
    if (seedStyle?.wantsRemix && /\b(remix|rmx|club|techno|edit)\b|ремикс/.test(candLower)) {
      score += 14;
    }
    if (seedStyle?.wantsPhonk && /\b(phonk|drift|memphis)\b|фонк/.test(candLower)) {
      score += 16;
    }

    // 8. Duration alignment for typical songs
    if (Number.isFinite(cand.duration) && seedTrack.duration && seedTrack.duration <= 360) {
      if (cand.duration > 420) score -= 15;
    }

    // 9. Spotify / Yandex.Music Artist Rotation & Anti-Monopoly Window
    if (candArtist) {
      const lastArtist = rollingArtists[0] || '';
      const countInWindow = rollingArtists.slice(0, 6).filter((a) => artistsOverlap(a, candArtist)).length;

      if (lastArtist && artistsOverlap(lastArtist, candArtist)) {
        score -= 40; // Avoid same artist twice in a row
      } else if (countInWindow >= 2) {
        score -= 55; // Prevent artist dominating the radio session
      } else if (countInWindow === 1) {
        score -= 12; // Allow occasional repeat later, prefer fresh related artists
      } else {
        score += 20; // Reward fresh related artist!
      }
    }

    // 10. Negative feedback from user quick-skips
    if (candArtist && this.isArtistDisliked(candArtist)) {
      score -= 90;
    }

    return score;
  }
}
