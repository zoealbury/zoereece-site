import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { log, warn, sleep, ensureDir } from './spotify-lib.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR   = path.resolve(__dirname, '../src/data')
const CACHE_DIR  = path.resolve(__dirname, 'cache')
const CACHE_FILE = path.join(CACHE_DIR, 'isrc-to-mbid.json')

const MB_USER_AGENT = 'zoereece-playlist-archive/1.0 (zalbury00@gmail.com)'
const RATE_MS = 1000
const SAVE_EVERY = 50

async function fetchMbidByIsrc(isrc) {
  const url = `https://musicbrainz.org/ws/2/isrc/${isrc.toUpperCase()}?fmt=json`
  const res = await fetch(url, { headers: { 'User-Agent': MB_USER_AGENT } })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`MusicBrainz ${res.status} for ISRC ${isrc}`)
  const data = await res.json()
  return data.recordings?.[0]?.id ?? null
}

async function fetchMbidByTitleArtist(name, artist) {
  // Escape Lucene special characters
  const escape = s => s.replace(/[+\-&|!(){}[\]^"~*?:\\/]/g, '\\$&')
  const q = `recording:"${escape(name)}" AND artist:"${escape(artist)}"`
  const url = `https://musicbrainz.org/ws/2/recording/?query=${encodeURIComponent(q)}&limit=1&fmt=json`
  const res = await fetch(url, { headers: { 'User-Agent': MB_USER_AGENT } })
  if (!res.ok) return null
  const data = await res.json()
  // Only accept if score is reasonably confident
  const top = data.recordings?.[0]
  return (top && top.score >= 85) ? top.id : null
}

async function main() {
  await ensureDir(CACHE_DIR)

  // Collect unique ISRCs (normalised to uppercase) + track info for fallback
  const playlistDir = path.join(DATA_DIR, 'playlists')
  const files = (await fs.readdir(playlistDir)).filter(f => f.endsWith('.json'))

  const allIsrcs = new Set()
  const isrcTrackInfo = new Map() // ISRC → { name, artist } for title/artist fallback

  for (const f of files) {
    const playlist = JSON.parse(await fs.readFile(path.join(playlistDir, f), 'utf8'))
    for (const t of playlist.tracks) {
      if (!t.isrc) continue
      const isrc = t.isrc.toUpperCase()
      allIsrcs.add(isrc)
      if (!isrcTrackInfo.has(isrc)) {
        isrcTrackInfo.set(isrc, { name: t.name, artist: t.artists[0] ?? '' })
      }
    }
  }
  log(`Found ${allIsrcs.size} unique ISRCs across ${files.length} playlists`)

  // Load existing cache — migrate any lowercase keys to uppercase
  let cache = {}
  try {
    const raw = JSON.parse(await fs.readFile(CACHE_FILE, 'utf8'))
    for (const [k, v] of Object.entries(raw)) {
      cache[k.toUpperCase()] = v
    }
    log(`Loaded existing cache: ${Object.keys(cache).length} entries (keys normalised to uppercase)`)
  } catch {
    log('No existing cache — starting fresh')
  }

  // Retry nulls too — they may now resolve via uppercase fix or title/artist fallback
  const todo = [...allIsrcs].filter(isrc => !(isrc in cache) || cache[isrc] === null)
  const alreadyDone = allIsrcs.size - todo.length
  log(`${todo.length} ISRCs to look up (${alreadyDone} already resolved)`)

  if (todo.length === 0) {
    log('All ISRCs already resolved.')
  } else {
    let foundIsrc = 0, foundFallback = 0, notFound = 0, done = 0

    for (const isrc of todo) {
      await sleep(RATE_MS)

      let mbid = null
      let method = 'isrc'

      try {
        mbid = await fetchMbidByIsrc(isrc)
        if (mbid) {
          foundIsrc++
        } else {
          // Fallback: search by title + artist
          const info = isrcTrackInfo.get(isrc)
          if (info?.name && info?.artist) {
            await sleep(RATE_MS)
            method = 'title+artist'
            mbid = await fetchMbidByTitleArtist(info.name, info.artist)
            if (mbid) foundFallback++; else notFound++
          } else {
            notFound++
          }
        }
      } catch (err) {
        warn(`Error for ${isrc}: ${err.message} — skipping`)
        notFound++
      }

      cache[isrc] = mbid
      done++

      if (done % SAVE_EVERY === 0) {
        await fs.writeFile(CACHE_FILE, JSON.stringify(cache, null, 2), 'utf8')
        log(`  Progress: ${done}/${todo.length} — ISRC: ${foundIsrc}, title fallback: ${foundFallback}, not found: ${notFound}`)
      }
    }

    await fs.writeFile(CACHE_FILE, JSON.stringify(cache, null, 2), 'utf8')
    log(`Done. ISRC matches: ${foundIsrc}, title/artist fallback: ${foundFallback}, not found: ${notFound}`)
  }

  const total = Object.keys(cache).length
  const totalFound = Object.values(cache).filter(Boolean).length
  log(`Cache total: ${total} ISRCs, ${totalFound} with MBIDs (${Math.round(totalFound / total * 100)}% coverage)`)
  log(`Written to scripts/cache/isrc-to-mbid.json`)
}

main().catch(err => {
  console.error('[mbids] Fatal:', err.message)
  process.exit(1)
})
