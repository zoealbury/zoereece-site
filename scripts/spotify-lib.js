import fs from 'node:fs/promises'
import path from 'node:path'

export const RATE_LIMIT_MS = 150

const MONTH_NAMES = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
]

export const MONTH_REGEX = /^(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{4})$/i

// Expected archive range (inclusive)
const RANGE_START = { year: 2016, month: 11 } // December 2016 (0-indexed)
const RANGE_END   = { year: 2026, month: 4  } // May 2026 (0-indexed)

// Priority-ordered macro genre map — first match wins
const GENRE_MAP = [
  ['hip-hop',      ['hip hop', 'rap', 'trap']],
  ['r&b/soul',     ['r&b', 'soul', 'neo soul']],
  ['jazz',         ['jazz']],
  ['classical',    ['classical', 'orchestral']],
  ['electronic',   ['electronic', 'ambient', 'techno', 'house', 'chillwave', 'lo-fi', 'synthwave', 'edm']],
  ['folk/country', ['folk', 'country', 'americana', 'bluegrass']],
  ['rock',         ['rock', 'punk', 'metal', 'grunge', 'emo', 'shoegaze']],
  ['pop',          ['pop']],
  ['indie/alt',    ['indie', 'alternative']],
  ['other',        []],
]

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

export function log(msg) {
  console.log(`[spotify] ${msg}`)
}

export function warn(msg) {
  console.warn(`[spotify] WARN ${msg}`)
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

export async function getAccessToken(clientId, clientSecret) {
  const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${credentials}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  })
  if (!res.ok) throw new Error(`Token request failed: ${res.status} ${res.statusText}`)
  const data = await res.json()
  return data.access_token
}

// ---------------------------------------------------------------------------
// Rate-limited fetch wrapper
// Returns parsed JSON on success.
// Returns null on 403 (caller checks).
// Throws on other non-2xx.
// ---------------------------------------------------------------------------

export async function spotifyFetch(url, token) {
  await sleep(RATE_LIMIT_MS)
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  })
  if (res.status === 403) return null
  if (!res.ok) throw new Error(`Spotify API error ${res.status} at ${url}`)
  return res.json()
}

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

// ---------------------------------------------------------------------------
// Playlists
// ---------------------------------------------------------------------------

export async function fetchAllPlaylists(token, userId) {
  const playlists = []
  let url = `https://api.spotify.com/v1/users/${userId}/playlists?limit=50`
  while (url) {
    const data = await spotifyFetch(url, token)
    if (!data) throw new Error(`Could not fetch playlists for user ${userId} (403 — is the profile public?)`)
    playlists.push(...data.items)
    url = data.next
  }
  return playlists
}

export function filterMonthlyPlaylists(playlists) {
  return playlists
    .filter(p => MONTH_REGEX.test(p.name.trim()))
    .map(p => {
      const parsed = parsePlaylistTitle(p.name.trim())
      return { raw: p, ...parsed }
    })
    .sort((a, b) => a.year !== b.year ? a.year - b.year : a.month - b.month)
}

export function parsePlaylistTitle(title) {
  const match = title.trim().match(MONTH_REGEX)
  if (!match) return null
  const month = MONTH_NAMES.indexOf(match[1].toLowerCase()) // 0-indexed
  const year = parseInt(match[2], 10)
  const mm = String(month + 1).padStart(2, '0')
  return { slug: `${year}-${mm}`, year, month, name: title.toLowerCase().trim() }
}

export function validateExpectedMonths(sorted) {
  const found = new Set(sorted.map(p => p.slug))
  const { year: sy, month: sm } = RANGE_START
  const { year: ey, month: em } = RANGE_END
  let y = sy, m = sm
  while (y < ey || (y === ey && m <= em)) {
    const slug = `${y}-${String(m + 1).padStart(2, '0')}`
    if (!found.has(slug)) warn(`no playlist found for ${slug}`)
    m++
    if (m > 11) { m = 0; y++ }
  }
}

// ---------------------------------------------------------------------------
// Tracks
// ---------------------------------------------------------------------------

export async function fetchPlaylistTracks(token, playlistId) {
  const tracks = []
  let url = `https://api.spotify.com/v1/playlists/${playlistId}/tracks?limit=100`
  while (url) {
    const data = await spotifyFetch(url, token)
    if (!data) {
      warn(`Could not fetch tracks for playlist ${playlistId} (403)`)
      break
    }
    for (const item of data.items) {
      // Skip nulls, local files, and podcast episodes
      if (!item.track || item.track.type !== 'track' || !item.track.id) continue
      tracks.push(item)
    }
    url = data.next
  }
  return tracks
}

// ---------------------------------------------------------------------------
// Audio features
// ---------------------------------------------------------------------------

let audioFeaturesBlocked = false

export async function fetchAllAudioFeatures(token, trackIds) {
  const map = new Map()
  if (audioFeaturesBlocked) {
    for (const id of trackIds) map.set(id, null)
    return map
  }

  const chunks = chunkArray(trackIds, 100)
  for (const chunk of chunks) {
    const ids = chunk.join(',')
    const data = await spotifyFetch(
      `https://api.spotify.com/v1/audio-features?ids=${ids}`,
      token,
    )
    if (data === null) {
      audioFeaturesBlocked = true
      warn(
        'Audio features endpoint returned 403 (Forbidden).\n' +
        '  Spotify restricts this endpoint to apps with Extended Access.\n' +
        '  Tracks will be saved with null audio feature fields.\n' +
        '  Apply at: https://developer.spotify.com/documentation/web-api/concepts/quota-modes',
      )
      for (const id of trackIds) map.set(id, null)
      return map
    }
    for (const f of data.audio_features) {
      if (f) map.set(f.id, f)
    }
  }
  return map
}

// ---------------------------------------------------------------------------
// Artists / genres
// ---------------------------------------------------------------------------

export async function fetchArtistGenres(token, artistIds) {
  const map = new Map()
  const chunks = chunkArray(artistIds, 50)
  for (const chunk of chunks) {
    const ids = chunk.join(',')
    const data = await spotifyFetch(
      `https://api.spotify.com/v1/artists?ids=${ids}`,
      token,
    )
    if (!data) {
      warn('Could not fetch artist data (403)')
      break
    }
    for (const artist of data.artists) {
      if (artist) map.set(artist.id, artist.genres ?? [])
    }
  }
  return map
}

export function mapGenre(spotifyGenre) {
  const g = spotifyGenre.toLowerCase()
  for (const [macro, keywords] of GENRE_MAP) {
    if (keywords.length === 0) return macro // 'other' catch-all
    if (keywords.some(kw => g.includes(kw))) return macro
  }
  return 'other'
}

// ---------------------------------------------------------------------------
// Data assembly
// ---------------------------------------------------------------------------

export function buildTrack(item, features) {
  const t = item.track
  const releaseYear = parseInt((t.album?.release_date ?? '0').slice(0, 4), 10) || null
  const decade = releaseYear ? `${Math.floor(releaseYear / 10) * 10}s` : null

  return {
    name: t.name,
    artists: t.artists.map(a => a.name),
    album: t.album?.name ?? null,
    releaseYear,
    decade,
    addedAt: item.added_at,
    durationMs: t.duration_ms,
    explicit: t.explicit,
    popularity: t.popularity,
    previewUrl: t.preview_url ?? null,
    isrc: t.external_ids?.isrc ?? null,
    // Audio features (null if unavailable)
    energy:           features?.energy          ?? null,
    valence:          features?.valence         ?? null,
    tempo:            features?.tempo           ?? null,
    danceability:     features?.danceability    ?? null,
    acousticness:     features?.acousticness    ?? null,
    instrumentalness: features?.instrumentalness ?? null,
    speechiness:      features?.speechiness     ?? null,
    loudness:         features?.loudness        ?? null,
    mode:             features?.mode            ?? null,
    liveness:         features?.liveness        ?? null,
    key:              features?.key             ?? null,
    timeSignature:    features?.time_signature  ?? null,
  }
}

export function computePlaylistStats(tracks, artistGenreMap) {
  const withFeatures = tracks.filter(t => t.energy !== null)

  // Averaged audio features
  const avg = field => withFeatures.length
    ? round(withFeatures.reduce((s, t) => s + t[field], 0) / withFeatures.length, 4)
    : null

  const majorPercentage = withFeatures.length
    ? round(withFeatures.filter(t => t.mode === 1).length / withFeatures.length, 4)
    : null

  // Decade breakdown
  const decadeCounts = {}
  for (const t of tracks) {
    if (t.decade) decadeCounts[t.decade] = (decadeCounts[t.decade] ?? 0) + 1
  }
  const decadeBreakdown = {}
  for (const [k, v] of Object.entries(decadeCounts)) {
    decadeBreakdown[k] = round(v / tracks.length, 4)
  }
  const dominantDecade = Object.entries(decadeCounts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null

  // Top genres — tally macro categories across all artists in this playlist
  const macroCounts = {}
  for (const genres of artistGenreMap.values()) {
    for (const g of genres) {
      const macro = mapGenre(g)
      macroCounts[macro] = (macroCounts[macro] ?? 0) + 1
    }
  }
  const topGenres = Object.entries(macroCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([macro]) => macro)

  // Unique artist count and popularity
  const avgPopularity = tracks.length
    ? Math.round(tracks.reduce((s, t) => s + (t.popularity ?? 0), 0) / tracks.length)
    : null

  return {
    avgEnergy:           avg('energy'),
    avgValence:          avg('valence'),
    avgTempo:            avg('tempo'),
    avgDanceability:     avg('danceability'),
    avgAcousticness:     avg('acousticness'),
    avgInstrumentalness: avg('instrumentalness'),
    avgLoudness:         avg('loudness'),
    majorPercentage,
    decadeBreakdown,
    dominantDecade,
    topGenres,
    avgPopularity,
    uniqueArtistCount: artistGenreMap.size,
  }
}

export function buildPlaylistOutput(playlistDetail, { slug, year, month }, tracks, stats) {
  return {
    slug,
    name: playlistDetail.name.toLowerCase().trim(),
    description: playlistDetail.description ?? '',
    month: month + 1, // 1-indexed for output
    year,
    trackCount: tracks.length,
    imageUrl: playlistDetail.images?.[0]?.url ?? null,
    spotifyUrl: playlistDetail.external_urls?.spotify ?? null,
    ...stats,
    tracks,
  }
}

export function buildIndexEntry(playlist) {
  const { tracks: _tracks, ...summary } = playlist
  return summary
}

// ---------------------------------------------------------------------------
// Full per-playlist pipeline (shared between both scripts)
// ---------------------------------------------------------------------------

export async function processPlaylist(token, { raw, slug, year, month }) {
  // Full playlist detail (description, images, external URL)
  const detail = await spotifyFetch(
    `https://api.spotify.com/v1/playlists/${raw.id}`,
    token,
  )
  if (!detail) {
    warn(`Skipping ${slug} — playlist ${raw.id} returned 403 (make it public on Spotify)`)
    return null
  }

  // Tracks
  log(`  Fetching tracks...`)
  const rawTracks = await fetchPlaylistTracks(token, raw.id)
  log(`  ${rawTracks.length} tracks`)

  const trackIds   = rawTracks.map(i => i.track.id)
  const artistIds  = [...new Set(rawTracks.flatMap(i => i.track.artists.map(a => a.id)))]

  // Audio features
  log(`  Fetching audio features (${Math.ceil(trackIds.length / 100)} batch(es))...`)
  const featuresMap = await fetchAllAudioFeatures(token, trackIds)

  // Artist genres
  log(`  Fetching genres for ${artistIds.length} unique artists...`)
  const artistGenreMap = await fetchArtistGenres(token, artistIds)

  const tracks = rawTracks.map(i => buildTrack(i, featuresMap.get(i.track.id) ?? null))
  const stats  = computePlaylistStats(tracks, artistGenreMap)

  return buildPlaylistOutput(detail, { slug, year, month }, tracks, stats)
}

// ---------------------------------------------------------------------------
// File I/O
// ---------------------------------------------------------------------------

export async function ensureDir(dirPath) {
  await fs.mkdir(dirPath, { recursive: true })
}

export async function writePlaylistFile(dataDir, playlist) {
  const filePath = path.join(dataDir, 'playlists', `${playlist.slug}.json`)
  await fs.writeFile(filePath, JSON.stringify(playlist, null, 2), 'utf8')
}

export async function readPlaylistsIndex(dataDir) {
  const filePath = path.join(dataDir, 'playlists-index.json')
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    return JSON.parse(raw)
  } catch {
    return []
  }
}

export async function writePlaylistsIndex(dataDir, entries) {
  const sorted = [...entries].sort((a, b) => a.slug.localeCompare(b.slug))
  const filePath = path.join(dataDir, 'playlists-index.json')
  await fs.writeFile(filePath, JSON.stringify(sorted, null, 2), 'utf8')
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function chunkArray(arr, size) {
  const chunks = []
  for (let i = 0; i < arr.length; i += size) chunks.push(arr.slice(i, i + size))
  return chunks
}

function round(n, decimals) {
  const factor = 10 ** decimals
  return Math.round(n * factor) / factor
}
