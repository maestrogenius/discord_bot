// Discord Music Bot — In-Memory Audio Cache & Localhost Range Proxy
import http from 'node:http';
import crypto from 'node:crypto';

const CHUNK_SIZE = 512 * 1024; // 512 KB chunks for fast parallel range fetching
const MAX_FULL_TRACK_BYTES = 24 * 1024 * 1024; // Cache full tracks up to 24 MB (~25 min Opus)
const MAX_TOTAL_RAM_BYTES = 180 * 1024 * 1024; // Global 180 MB RAM budget (~50 full songs)
const GIANT_WINDOW_CHUNKS = 12; // Sliding window (~6 MB) for mixes/10h videos > 24 MB
const CHUNK_FETCH_TIMEOUT_MS = 8_000;
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

function parseTotalFromContentRange(header) {
  if (!header) return null;
  const match = String(header).match(/\/(\d+)$/);
  if (!match) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function parseRangeHeader(rangeHeader, totalBytes) {
  if (!rangeHeader || typeof rangeHeader !== 'string') return null;
  const match = rangeHeader.match(/bytes=(\d*)-(\d*)/);
  if (!match) return null;

  let start = match[1] ? Number.parseInt(match[1], 10) : 0;
  let end = match[2] ? Number.parseInt(match[2], 10) : totalBytes - 1;

  if (!match[1] && match[2]) {
    const suffixLength = Number.parseInt(match[2], 10);
    start = Math.max(0, totalBytes - suffixLength);
    end = totalBytes - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalBytes) {
    return { invalid: true };
  }

  end = Math.min(end, totalBytes - 1);
  if (end < start) {
    return { invalid: true };
  }

  return { start, end, invalid: false };
}

class AudioMemoryCache {
  constructor() {
    this.entries = new Map(); // cacheKey -> entry
    this.activePins = new Map(); // cacheKey -> Set<ownerId>
    this.totalBytes = 0;
    this.server = null;
    this.serverPort = null;
    this.serverStartPromise = null;
    this.sessionToken = crypto.randomBytes(12).toString('hex');
  }

  async ensureServer() {
    if (this.server && this.serverPort) {
      return this.serverPort;
    }
    if (this.serverStartPromise) {
      return this.serverStartPromise;
    }

    this.serverStartPromise = new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });

      server.on('error', (err) => {
        if (!this.serverPort) {
          this.serverStartPromise = null;
          reject(err);
        }
      });

      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        this.server = server;
        this.serverPort = typeof address === 'object' && address ? address.port : null;
        server.unref();
        resolve(this.serverPort);
      });
    });

    return this.serverStartPromise;
  }

  buildLocalUrl(cacheKey) {
    if (!this.serverPort) return null;
    return `http://127.0.0.1:${this.serverPort}/${this.sessionToken}/stream?key=${encodeURIComponent(cacheKey)}`;
  }

  pin(cacheKey, ownerId = 'default') {
    if (!cacheKey) return;
    let owners = this.activePins.get(cacheKey);
    if (!owners) {
      owners = new Set();
      this.activePins.set(cacheKey, owners);
    }
    owners.add(ownerId);
  }

  unpin(cacheKey, ownerId = 'default') {
    if (!cacheKey) return;
    const owners = this.activePins.get(cacheKey);
    if (!owners) return;
    owners.delete(ownerId);
    if (owners.size === 0) {
      this.activePins.delete(cacheKey);
    }
  }

  unpinAllForOwner(ownerId) {
    if (!ownerId) return;
    for (const [key, owners] of this.activePins.entries()) {
      owners.delete(ownerId);
      if (owners.size === 0) {
        this.activePins.delete(key);
      }
    }
  }

  isTrackBuffered(cacheKey) {
    const entry = this.entries.get(cacheKey);
    return Boolean(entry && !entry.passthrough && entry.chunks.has(0));
  }

  isTrackFullyCached(cacheKey) {
    const entry = this.entries.get(cacheKey);
    return Boolean(entry && entry.fullyCached);
  }

  invalidate(cacheKey) {
    const entry = this.entries.get(cacheKey);
    if (!entry) return;
    this.totalBytes = Math.max(0, this.totalBytes - entry.storedBytes);
    entry.chunks.clear();
    entry.inFlightChunks.clear();
    this.entries.delete(cacheKey);
  }

  touchEntry(entry) {
    entry.lastUsedAt = Date.now();
    this.entries.delete(entry.key);
    this.entries.set(entry.key, entry);
  }

  evictIfNeeded(reserveBytes = 0) {
    while (this.totalBytes + reserveBytes > MAX_TOTAL_RAM_BYTES && this.entries.size > 0) {
      let victimKey = null;
      for (const [key] of this.entries) {
        if (!this.activePins.has(key)) {
          victimKey = key;
          break;
        }
      }

      if (!victimKey) {
        // Fallback: evict oldest even if pinned, except never evict if only 1 entry
        if (this.entries.size <= 1) break;
        victimKey = this.entries.keys().next().value;
      }

      if (!victimKey) break;
      this.invalidate(victimKey);
    }
  }

  getOrCreateEntry(cacheKey, streamInfo, refreshStreamFn = null) {
    let entry = this.entries.get(cacheKey);
    if (entry) {
      if (streamInfo?.streamUrl && entry.streamUrl !== streamInfo.streamUrl) {
        entry.streamUrl = streamInfo.streamUrl;
        entry.streamExpiresAt = streamInfo.expiresAt || entry.streamExpiresAt;
        if (streamInfo.httpHeaders) entry.httpHeaders = streamInfo.httpHeaders;
      }
      if (refreshStreamFn) {
        entry.refreshStreamFn = refreshStreamFn;
      }
      this.touchEntry(entry);
      return entry;
    }

    const isHlsOrManifest = (streamInfo.streamUrl || '').includes('.m3u8')
      || (streamInfo.mimeType || '').toLowerCase().includes('mpegurl');

    entry = {
      key: cacheKey,
      sourceUrl: streamInfo.sourceUrl || cacheKey,
      streamUrl: streamInfo.streamUrl,
      streamExpiresAt: streamInfo.expiresAt || (Date.now() + 3 * 3600_000),
      httpHeaders: streamInfo.httpHeaders || null,
      contentType: streamInfo.mimeType ? streamInfo.mimeType.split(';')[0].trim() : 'audio/webm',
      totalBytes: Number.isFinite(streamInfo.contentLength) && streamInfo.contentLength > 0
        ? streamInfo.contentLength
        : null,
      passthrough: isHlsOrManifest,
      fullyCached: false,
      chunks: new Map(),
      inFlightChunks: new Map(),
      storedBytes: 0,
      lastUsedAt: Date.now(),
      refreshStreamFn,
      refreshPromise: null,
      fullDownloadPromise: null
    };

    this.entries.set(cacheKey, entry);
    return entry;
  }

  storeChunk(entry, chunkIndex, buf) {
    if (!buf || buf.length === 0) return;

    const existing = entry.chunks.get(chunkIndex);
    if (existing) {
      this.totalBytes = Math.max(0, this.totalBytes - existing.length);
      entry.storedBytes = Math.max(0, entry.storedBytes - existing.length);
    }

    this.evictIfNeeded(buf.length);
    entry.chunks.set(chunkIndex, buf);
    entry.storedBytes += buf.length;
    this.totalBytes += buf.length;

    // Trim sliding window for giant streams (> 24 MB)
    if (entry.totalBytes && entry.totalBytes > MAX_FULL_TRACK_BYTES && entry.chunks.size > GIANT_WINDOW_CHUNKS) {
      for (const oldIdx of entry.chunks.keys()) {
        if (entry.chunks.size <= GIANT_WINDOW_CHUNKS) break;
        if (Math.abs(oldIdx - chunkIndex) > 3) {
          const oldBuf = entry.chunks.get(oldIdx);
          if (oldBuf) {
            entry.chunks.delete(oldIdx);
            entry.storedBytes = Math.max(0, entry.storedBytes - oldBuf.length);
            this.totalBytes = Math.max(0, this.totalBytes - oldBuf.length);
          }
        }
      }
    }

    if (entry.totalBytes && entry.totalBytes <= MAX_FULL_TRACK_BYTES) {
      const totalChunks = Math.ceil(entry.totalBytes / CHUNK_SIZE);
      if (entry.chunks.size >= totalChunks) {
        entry.fullyCached = true;
      }
    }
  }

  async refreshEntryUrl(entry) {
    if (!entry.refreshStreamFn) return false;
    if (entry.refreshPromise) return entry.refreshPromise;

    entry.refreshPromise = (async () => {
      try {
        const fresh = await entry.refreshStreamFn(entry.sourceUrl);
        if (fresh?.streamUrl) {
          entry.streamUrl = fresh.streamUrl;
          entry.streamExpiresAt = fresh.expiresAt || (Date.now() + 3 * 3600_000);
          if (fresh.httpHeaders) entry.httpHeaders = fresh.httpHeaders;
          return true;
        }
        return false;
      } catch {
        return false;
      } finally {
        entry.refreshPromise = null;
      }
    })();

    return entry.refreshPromise;
  }

  async fetchChunk(entry, chunkIndex, signal = null, allowRefresh = true) {
    if (entry.passthrough) return null;

    const cached = entry.chunks.get(chunkIndex);
    if (cached) {
      this.touchEntry(entry);
      return cached;
    }

    if (entry.inFlightChunks.has(chunkIndex)) {
      return entry.inFlightChunks.get(chunkIndex);
    }

    const promise = (async () => {
      if (entry.streamExpiresAt && Date.now() > entry.streamExpiresAt - 30_000) {
        await this.refreshEntryUrl(entry);
      }

      const start = chunkIndex * CHUNK_SIZE;
      if (entry.totalBytes && start >= entry.totalBytes) {
        return Buffer.alloc(0);
      }
      const end = entry.totalBytes
        ? Math.min(start + CHUNK_SIZE - 1, entry.totalBytes - 1)
        : start + CHUNK_SIZE - 1;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), CHUNK_FETCH_TIMEOUT_MS);
      timer.unref?.();

      const onAbort = () => controller.abort();
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          throw new Error('Aborted');
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      try {
        const headers = {
          'User-Agent': DEFAULT_USER_AGENT,
          ...(entry.httpHeaders || {}),
          Range: `bytes=${start}-${end}`
        };

        const res = await fetch(entry.streamUrl, {
          headers,
          signal: controller.signal
        });

        if ((res.status === 403 || res.status === 410 || res.status === 404) && allowRefresh) {
          const refreshed = await this.refreshEntryUrl(entry);
          if (refreshed) {
            entry.inFlightChunks.delete(chunkIndex);
            return this.fetchChunk(entry, chunkIndex, signal, false);
          }
        }

        if (res.status !== 206 && res.status !== 200) {
          throw new Error(`HTTP ${res.status} fetching range`);
        }

        const respType = (res.headers.get('content-type') || '').toLowerCase();
        if (respType.includes('mpegurl') || respType.startsWith('text/')) {
          entry.passthrough = true;
          try { await res.body?.cancel(); } catch {}
          return null;
        }

        // If server ignored Range and returned 200 without knowing size (or HLS), mark passthrough
        if (res.status === 200) {
          const contentLen = Number.parseInt(res.headers.get('content-length') || '', 10);
          if (!Number.isFinite(contentLen) || contentLen <= 0 || chunkIndex > 0) {
            entry.passthrough = true;
            try { await res.body?.cancel(); } catch {}
            return null;
          }
          entry.totalBytes = contentLen;
          if (contentLen <= MAX_FULL_TRACK_BYTES) {
            const fullBuf = Buffer.from(await res.arrayBuffer());
            for (let idx = 0; idx * CHUNK_SIZE < fullBuf.length; idx += 1) {
              const slice = fullBuf.subarray(idx * CHUNK_SIZE, Math.min((idx + 1) * CHUNK_SIZE, fullBuf.length));
              this.storeChunk(entry, idx, slice);
            }
            return entry.chunks.get(chunkIndex) || null;
          }
          entry.passthrough = true;
          try { await res.body?.cancel(); } catch {}
          return null;
        }

        const total = parseTotalFromContentRange(res.headers.get('content-range'));
        if (total && !entry.totalBytes) {
          entry.totalBytes = total;
        }
        if (respType && !respType.includes('octet-stream')) {
          entry.contentType = respType.split(';')[0].trim();
        }

        const buf = Buffer.from(await res.arrayBuffer());
        if (!entry.totalBytes && buf.length < CHUNK_SIZE) {
          entry.totalBytes = start + buf.length;
        }

        this.storeChunk(entry, chunkIndex, buf);
        return buf;
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        entry.inFlightChunks.delete(chunkIndex);
      }
    })();

    entry.inFlightChunks.set(chunkIndex, promise);
    return promise;
  }

  startBackgroundFullDownload(entry, signal = null) {
    if (entry.passthrough || entry.fullyCached || entry.fullDownloadPromise) {
      return entry.fullDownloadPromise || Promise.resolve();
    }

    if (!entry.totalBytes || entry.totalBytes > MAX_FULL_TRACK_BYTES) {
      return Promise.resolve();
    }

    const totalChunks = Math.ceil(entry.totalBytes / CHUNK_SIZE);
    const pendingIndices = [];
    for (let idx = 0; idx < totalChunks; idx += 1) {
      if (!entry.chunks.has(idx)) {
        pendingIndices.push(idx);
      }
    }

    if (pendingIndices.length === 0) {
      entry.fullyCached = true;
      return Promise.resolve();
    }

    entry.fullDownloadPromise = (async () => {
      try {
        let cursor = 0;
        const concurrency = Math.min(3, pendingIndices.length);
        await Promise.all(
          Array.from({ length: concurrency }, async () => {
            while (cursor < pendingIndices.length) {
              if (signal?.aborted || entry.passthrough) return;
              const idx = pendingIndices[cursor++];
              await this.fetchChunk(entry, idx, signal).catch(() => null);
            }
          })
        );
      } finally {
        entry.fullDownloadPromise = null;
      }
    })();

    return entry.fullDownloadPromise;
  }

  /**
   * Prefetch track audio into RAM (full track if <= 24MB, or head chunks if giant stream).
   */
  async prefetchTrack(cacheKey, streamInfo, refreshStreamFn = null, signal = null) {
    if (!cacheKey || !streamInfo?.streamUrl) return false;
    await this.ensureServer();

    const entry = this.getOrCreateEntry(cacheKey, streamInfo, refreshStreamFn);
    if (entry.passthrough) return false;
    if (entry.fullyCached) return true;

    const headChunk = await this.fetchChunk(entry, 0, signal).catch(() => null);
    if (!headChunk || entry.passthrough) return false;

    if (entry.totalBytes && entry.totalBytes <= MAX_FULL_TRACK_BYTES) {
      await this.startBackgroundFullDownload(entry, signal);
    } else if (entry.totalBytes && entry.totalBytes > CHUNK_SIZE) {
      // Giant stream (> 24MB): pre-buffer second chunk (1MB head) only
      await this.fetchChunk(entry, 1, signal).catch(() => null);
    }

    return true;
  }

  /**
   * Ensure chunk 0 is ready in RAM, kick off background download of rest of track,
   * and return localhost Range URL (or fallback remote URL if passthrough).
   */
  async prepareForPlayback(cacheKey, streamInfo, refreshStreamFn = null, ownerId = 'default') {
    if (!cacheKey || !streamInfo?.streamUrl) {
      return { playbackUrl: streamInfo?.streamUrl || null, isLocal: false };
    }

    try {
      await this.ensureServer();
      const entry = this.getOrCreateEntry(cacheKey, streamInfo, refreshStreamFn);
      this.pin(cacheKey, ownerId);

      if (!entry.passthrough) {
        const head = await this.fetchChunk(entry, 0).catch(() => null);
        if (head && !entry.passthrough && entry.totalBytes) {
          // Kick off background full download without blocking playback start!
          if (entry.totalBytes <= MAX_FULL_TRACK_BYTES && !entry.fullyCached) {
            void this.startBackgroundFullDownload(entry);
          } else if (entry.totalBytes > CHUNK_SIZE && !entry.chunks.has(1)) {
            void this.fetchChunk(entry, 1).catch(() => {});
          }

          const localUrl = this.buildLocalUrl(cacheKey);
          if (localUrl) {
            return { playbackUrl: localUrl, isLocal: true, entry };
          }
        }
      }
    } catch {
      // Fall back to remote URL cleanly
    }

    return { playbackUrl: streamInfo.streamUrl, isLocal: false };
  }

  async handleHttpRequest(req, res) {
    try {
      const reqUrl = new URL(req.url, 'http://127.0.0.1');
      if (!reqUrl.pathname.startsWith(`/${this.sessionToken}/stream`)) {
        res.writeHead(404).end();
        return;
      }

      const cacheKey = reqUrl.searchParams.get('key');
      const entry = cacheKey ? this.entries.get(cacheKey) : null;
      if (!entry || entry.passthrough) {
        res.writeHead(404).end();
        return;
      }

      this.touchEntry(entry);

      if (!entry.totalBytes) {
        const head = await this.fetchChunk(entry, 0).catch(() => null);
        if (!head || !entry.totalBytes) {
          res.writeHead(502).end();
          return;
        }
      }

      const total = entry.totalBytes;
      const rangeHeader = req.headers.range;

      if (rangeHeader) {
        const parsed = parseRangeHeader(rangeHeader, total);
        if (parsed?.invalid) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` }).end();
          return;
        }
        if (parsed) {
          const { start, end } = parsed;
          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${total}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': String(end - start + 1),
            'Content-Type': entry.contentType || 'audio/webm'
          });
          if (req.method === 'HEAD') {
            res.end();
            return;
          }
          await this.streamByteRange(entry, start, end, req, res);
          return;
        }
      }

      res.writeHead(200, {
        'Accept-Ranges': 'bytes',
        'Content-Length': String(total),
        'Content-Type': entry.contentType || 'audio/webm'
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      await this.streamByteRange(entry, 0, total - 1, req, res);
    } catch {
      if (!res.headersSent) {
        res.writeHead(500).end();
      } else {
        res.destroy();
      }
    }
  }

  async streamByteRange(entry, start, end, req, res) {
    let closed = false;
    const abortController = new AbortController();
    const onClose = () => {
      closed = true;
      abortController.abort();
    };
    req.once('close', onClose);
    res.once('close', onClose);

    try {
      let pos = start;
      const isGiant = entry.totalBytes > MAX_FULL_TRACK_BYTES;

      while (pos <= end && !closed && !res.destroyed) {
        const chunkIdx = Math.floor(pos / CHUNK_SIZE);

        // Lookahead 2 chunks for giant streams so FFmpeg never pauses between chunks
        if (isGiant) {
          const maxChunk = Math.floor(end / CHUNK_SIZE);
          for (let ahead = 1; ahead <= 2; ahead += 1) {
            if (chunkIdx + ahead <= maxChunk && !entry.chunks.has(chunkIdx + ahead)) {
              void this.fetchChunk(entry, chunkIdx + ahead).catch(() => {});
            }
          }
        }

        const chunkBuf = await this.fetchChunk(entry, chunkIdx, abortController.signal);
        if (closed || res.destroyed) return;
        if (!chunkBuf || chunkBuf.length === 0) {
          res.end();
          return;
        }

        const chunkStartOffset = chunkIdx * CHUNK_SIZE;
        const sliceStart = pos - chunkStartOffset;
        const sliceEnd = Math.min(chunkBuf.length, end - chunkStartOffset + 1);

        if (sliceStart >= sliceEnd) {
          res.end();
          return;
        }

        const outSlice = chunkBuf.subarray(sliceStart, sliceEnd);
        const canContinue = res.write(outSlice);
        pos += outSlice.length;

        if (!canContinue && !closed && !res.destroyed) {
          await new Promise((resolve) => {
            const onDone = () => {
              res.removeListener('drain', onDone);
              res.removeListener('close', onDone);
              res.removeListener('error', onDone);
              resolve();
            };
            res.once('drain', onDone);
            res.once('close', onDone);
            res.once('error', onDone);
          });
        }
      }

      if (!closed && !res.destroyed) {
        res.end();
      }
    } catch {
      if (!res.destroyed) {
        res.destroy();
      }
    } finally {
      req.removeListener('close', onClose);
      res.removeListener('close', onClose);
    }
  }
}

export const audioCache = new AudioMemoryCache();
