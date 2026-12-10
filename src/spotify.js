// Discord Music Bot
import spotifyUrlInfo from 'spotify-url-info';

const SPOTIFY_TIMEOUT_MS = 12_000;

function fetchWithTimeout(input, init = {}) {
  const signal = init.signal || AbortSignal.timeout(SPOTIFY_TIMEOUT_MS);
  return fetch(input, { ...init, signal });
}

const { getData, getTracks } = spotifyUrlInfo(fetchWithTimeout);

export function isSpotifyUrl(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^www\./, '');
    return host === 'open.spotify.com' || host === 'spotify.link' || host === 'spoti.fi';
  } catch {
    return false;
  }
}

export function isSpotifyPlaylistOrAlbumUrl(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^www\./, '');
    return host === 'open.spotify.com' && /^\/(?:intl-[a-z-]+\/)?(playlist|album)\//.test(url.pathname);
  } catch {
    return false;
  }
}

async function resolveSpotifyUrl(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^www\./, '');
    if (host === 'spotify.link' || host === 'spoti.fi') {
      const res = await fetchWithTimeout(value, { method: 'GET', redirect: 'follow' });
      return res.url || value;
    }
    // Strip /intl-xx prefix so spotify-url-info parses localized URLs reliably
    if (host === 'open.spotify.com' && /^\/intl-[a-z-]+\//.test(url.pathname)) {
      url.pathname = url.pathname.replace(/^\/intl-[a-z-]+/, '');
      return url.toString();
    }
  } catch {}
  return value;
}

export async function getSpotifyCollectionTitle(url) {
  try {
    const resolvedUrl = await resolveSpotifyUrl(url);
    const data = await getData(resolvedUrl);
    return (data?.type === 'playlist' || data?.type === 'album') && data?.name
      ? String(data.name)
      : null;
  } catch {
    return null;
  }
}

function getArtistNames(artists) {
  if (!Array.isArray(artists)) return [];
  return artists
    .map((artist) => (typeof artist === 'string' ? artist.trim() : artist?.name?.trim()))
    .filter(Boolean);
}

export async function spotifyToSearchQueries(url) {
  const resolvedUrl = await resolveSpotifyUrl(url);
  const data = await getData(resolvedUrl);
  const type = data?.type;

  const buildTrack = (rawTrack, fallbackUrl) => {
    const track = rawTrack?.track || rawTrack;
    const title = track?.name;
    const rawArtists = track?.artists || (track?.artist ? [track.artist] : []);
    const artistNames = getArtistNames(rawArtists);
    const artistsString = artistNames.join(' ');
    const allArtistsDisplay = artistNames.join(', ');

    if (!title) return null;

    // Clean edition/remaster suffixes
    const cleanTitle = title
      .replace(/\s*-\s*(Remastered|Remaster|Live|Radio Edit|Bonus Track).*$/i, '')
      .replace(/\s*\((Remastered|Remaster|Live|Radio Edit|Bonus Track).*\)/i, '')
      .trim();

    const searchQuery = artistsString ? `${artistsString} ${cleanTitle}` : cleanTitle;

    const thumbnail = track?.album?.images?.[0]?.url
      || rawTrack?.album?.images?.[0]?.url
      || data?.coverArt?.sources?.[0]?.url
      || data?.images?.[0]?.url
      || null;

    return {
      title: allArtistsDisplay ? `${allArtistsDisplay} - ${title}` : title,
      query: searchQuery,
      searchQuery,
      url: track?.external_urls?.spotify || fallbackUrl,
      thumbnail,
      spotifyTitle: cleanTitle,
      spotifyArtists: artistNames,
      spotifyDurationMs: track?.duration || track?.duration_ms || null
    };
  };

  if (type === 'track') {
    const built = buildTrack(data, resolvedUrl);
    return built ? [built] : [];
  }

  if (type === 'playlist' || type === 'album') {
    const tracks = await getTracks(resolvedUrl);
    if (!Array.isArray(tracks)) return [];

    return tracks
      .map((track) => {
        const result = buildTrack(track, resolvedUrl);
        return result ? { ...result, sourcePlaylistTitle: data?.name || null } : null;
      })
      .filter(Boolean);
  }

  throw new Error(`Unsupported Spotify URL type: ${type || 'unknown'}`);
}
