// Fetches Spotify-style audio features from ReccoBeats (https://reccobeats.com),
// a free API that covers songs released after AcousticBrainz stopped collecting
// data in 2022. Results are cached by ISRC in scripts/cache/recco-features-cache.json
// and applied to the playlist JSONs by `npm run apply-audio-features`.
//
// Usage:
//   node --env-file=.env scripts/fetch-reccobeats.js              # every monthly playlist
//   node --env-file=.env scripts/fetch-reccobeats.js --recent 3   # newest 3 months only
//
// Misses are not cached, so later runs retry songs ReccoBeats hadn't analysed yet.

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  getAccessToken, fetchAllPlaylists, filterMonthlyPlaylists, fetchPlaylistTracks,
  log, warn, sleep, ensureDir,
} from './spotify-lib.js'

const __dirname   = path.dirname(fileURLToPath(import.meta.url))
const CACHE_DIR   = path.resolve(__dirname, 'cache')
const RECCO_FILE  = path.join(CACHE_DIR, 'recco-features-cache.json')

const RECCO_BASE  = 'https://api.reccobeats.com/v1'
const BATCH_SIZE  = 40
const RATE_MS     = 300

async function fetchReccoBatch(ids) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(`${RECCO_BASE}/audio-features?ids=${ids.join(',')}`, {
      headers: { Accept: 'application/json' },
    })
    if (res.status === 429) {
      const wait = (parseInt(res.headers.get('retry-after') ?? '0', 10) || 2 ** attempt) * 1000
      warn(`ReccoBeats rate limited, waiting ${wait / 1000}s`)
      await sleep(wait)
      continue
    }
    if (!res.ok) {
      warn(`ReccoBeats returned ${res.status} for a batch of ${ids.length}`)
      return []
    }
    return (await res.json()).content ?? []
  }
  warn('ReccoBeats still rate limited after retries, skipping batch')
  return []
}

function pickFeatures(f) {
  return {
    tempo:            f.tempo            ?? null,
    danceability:     f.danceability     ?? null,
    energy:           f.energy           ?? null,
    valence:          f.valence          ?? null,
    acousticness:     f.acousticness     ?? null,
    instrumentalness: f.instrumentalness ?? null,
    speechiness:      f.speechiness      ?? null,
    liveness:         f.liveness         ?? null,
    loudness:         f.loudness         ?? null,
    key:              f.key              ?? null,
    mode:             f.mode             ?? null,
  }
}

async function main() {
  const { SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, SPOTIFY_USER_ID } = process.env
  if (!SPOTIFY_CLIENT_ID || !SPOTIFY_CLIENT_SECRET || !SPOTIFY_USER_ID) {
    console.error('Missing env vars. Run with: node --env-file=.env scripts/fetch-reccobeats.js')
    process.exit(1)
  }

  const recentIdx = process.argv.indexOf('--recent')
  const recent = recentIdx !== -1 ? parseInt(process.argv[recentIdx + 1], 10) : null

  await ensureDir(CACHE_DIR)
  let cache = {}
  try {
    cache = JSON.parse(await fs.readFile(RECCO_FILE, 'utf8'))
    log(`Loaded ReccoBeats cache: ${Object.keys(cache).length} ISRCs`)
  } catch {
    log('No ReccoBeats cache yet, starting fresh')
  }

  const token = await getAccessToken(SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET)
  let months = filterMonthlyPlaylists(await fetchAllPlaylists(token, SPOTIFY_USER_ID))
  if (recent) months = months.slice(-recent)
  log(`Checking ${months.length} monthly playlist(s)`)

  let added = 0, missed = 0
  for (const m of months) {
    const items = await fetchPlaylistTracks(token, m.raw.id)

    // ReccoBeats looks songs up by Spotify ID; the playlist JSONs match on ISRC
    const idToIsrc = new Map()
    for (const it of items) {
      const isrc = it.track.external_ids?.isrc
      if (isrc && !(isrc in cache)) idToIsrc.set(it.track.id, isrc)
    }
    const ids = [...idToIsrc.keys()]

    let monthHits = 0
    for (let i = 0; i < ids.length; i += BATCH_SIZE) {
      const results = await fetchReccoBatch(ids.slice(i, i + BATCH_SIZE))
      for (const f of results) {
        const spotifyId = f.href?.split('/').pop()
        const isrc = idToIsrc.get(spotifyId)
        if (!isrc || f.tempo == null) continue
        cache[isrc] = pickFeatures(f)
        monthHits++
      }
      await sleep(RATE_MS)
    }
    added += monthHits
    missed += ids.length - monthHits
    log(`  ${m.slug}: ${monthHits} new of ${ids.length} uncached songs`)
  }

  await fs.writeFile(RECCO_FILE, JSON.stringify(cache, null, 2), 'utf8')
  log(`Done. ${added} songs added, ${missed} not on ReccoBeats yet. Cache: ${Object.keys(cache).length} ISRCs.`)
}

main().catch(err => {
  console.error('[recco] Fatal:', err.message)
  process.exit(1)
})
