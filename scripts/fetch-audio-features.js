import fs from 'node:fs/promises'
import path from 'node:path'
import readline from 'node:readline'
import { createReadStream, createWriteStream } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { execSync } from 'node:child_process'
import {
  log, warn, sleep, ensureDir,
  writePlaylistFile, readPlaylistsIndex, writePlaylistsIndex, buildIndexEntry,
} from './spotify-lib.js'

const __dirname  = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR   = path.resolve(__dirname, '../src/data')
const CACHE_DIR  = path.resolve(__dirname, 'cache')
const MBID_FILE  = path.join(CACHE_DIR, 'isrc-to-mbid.json')
const AB_FILE    = path.join(CACHE_DIR, 'ab-features-cache.json')
const RECCO_FILE = path.join(CACHE_DIR, 'recco-features-cache.json') // written by fetch-reccobeats.js

const AB_BASE   = 'https://acousticbrainz.org/api/v1'
const RATE_MS   = 1000
const SAVE_EVERY = 50

// Maps AcousticBrainz key strings to Spotify-style 0-11 integers
const KEY_MAP = {
  C: 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4,
  F: 5, 'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11,
}

// ---------------------------------------------------------------------------
// AcousticBrainz API fetchers
// ---------------------------------------------------------------------------

async function fetchAbJson(url) {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 5000)
  try {
    const res = await fetch(url, { signal: controller.signal })
    if (res.status === 404) return null
    if (!res.ok) return null
    return res.json()
  } catch (err) {
    if (err.name === 'AbortError') return null  // timed out — treat as missing
    throw err
  } finally {
    clearTimeout(timeout)
  }
}

function extractHighLevel(hl) {
  if (!hl?.highlevel) return null
  const h = hl.highlevel
  return {
    danceability:     h.danceability?.all?.danceable         ?? null,
    energy:           h.mood_aggressive?.all?.aggressive     ?? null,
    valence:          h.mood_happy?.all?.happy               ?? null,
    acousticness:     h.mood_acoustic?.all?.acoustic         ?? null,
    instrumentalness: h.voice_instrumental?.all?.instrumental ?? null,
    timbre:           h.timbre?.value                        ?? null,
    moodHappy:        h.mood_happy?.all?.happy               ?? null,
    moodSad:          h.mood_sad?.all?.sad                   ?? null,
    moodAggressive:   h.mood_aggressive?.all?.aggressive     ?? null,
    moodRelaxed:      h.mood_relaxed?.all?.relaxed           ?? null,
    moodParty:        h.mood_party?.all?.party               ?? null,
    moodElectronic:   h.mood_electronic?.all?.electronic     ?? null,
    moodAcoustic:     h.mood_acoustic?.all?.acoustic         ?? null,
  }
}

function extractLowLevel(ll) {
  if (!ll?.rhythm) return null
  const keyStr = ll.tonal?.key_key ?? null
  return {
    tempo:    ll.rhythm?.bpm                           ?? null,
    loudness: ll.lowlevel?.average_loudness            ?? null,
    key:      keyStr !== null ? (KEY_MAP[keyStr] ?? null) : null,
    mode:     ll.tonal?.key_scale === 'major' ? 1 : ll.tonal?.key_scale === 'minor' ? 0 : null,
  }
}

// ---------------------------------------------------------------------------
// CSV stream parsing (fallback when API is offline)
// ---------------------------------------------------------------------------

async function parseCsvStream(filePath, mbidSet) {
  const results = new Map()
  const rl = readline.createInterface({
    input: createReadStream(filePath),
    crlfDelay: Infinity,
  })
  let headers = null
  for await (const line of rl) {
    if (!headers) { headers = line.split(','); continue }
    const cols = line.split(',')
    const row = Object.fromEntries(headers.map((h, i) => [h, cols[i]]))
    if (mbidSet.has(row.mbid)) {
      if (!results.has(row.mbid)) results.set(row.mbid, row)
    }
  }
  return results
}

const AB_DUMP_BASE = 'https://data.metabrainz.org/pub/musicbrainz/acousticbrainz/dumps/acousticbrainz-lowlevel-features-20220623'

const CSV_FILES = [
  {
    csv:     'acousticbrainz-lowlevel-features-20220623-rhythm.csv',
    archive: 'acousticbrainz-lowlevel-features-20220623-rhythm.tar.zst',
    sizeMb:  1024,
  },
  {
    csv:     'acousticbrainz-lowlevel-features-20220623-tonal.csv',
    archive: 'acousticbrainz-lowlevel-features-20220623-tonal.tar.zst',
    sizeMb:  843,
  },
]

function downloadFile(url, destPath, sizeMb) {
  log(`Downloading ${path.basename(destPath)} (~${sizeMb}MB)...`)
  // curl -C - resumes partial downloads; --retry handles transient failures
  execSync(
    `curl -L --progress-bar -C - --retry 5 --retry-delay 3 -o "${destPath}" "${url}"`,
    { stdio: 'inherit' },
  )
}

async function ensureCsv({ csv, archive, sizeMb }) {
  const csvPath     = path.join(CACHE_DIR, csv)
  const archivePath = path.join(CACHE_DIR, archive)

  // Already extracted
  try { await fs.access(csvPath); return csvPath } catch {}

  // Download archive if needed
  try { await fs.access(archivePath) } catch {
    await downloadFile(`${AB_DUMP_BASE}/${archive}`, archivePath, sizeMb)
  }

  // Find zstd — check Homebrew locations
  log(`Extracting ${archive}...`)
  const zstdPaths = ['/opt/homebrew/bin/zstd', '/usr/local/bin/zstd', 'zstd']
  const zstdBin = zstdPaths.find(p => { try { execSync(`"${p}" --version`, { stdio: 'ignore' }); return true } catch { return false } })
  if (!zstdBin) {
    console.error('[ab] zstd not found. Run: brew install zstd')
    process.exit(1)
  }
  // Two-step: decompress .tar.zst → .tar, then extract .tar
  const tarPath = archivePath.replace('.zst', '')
  execSync(`"${zstdBin}" -d "${archivePath}" -o "${tarPath}" --force`, { stdio: 'inherit' })
  execSync(`tar -xf "${tarPath}" -C "${CACHE_DIR}" --strip-components=1`, { stdio: 'inherit' })
  await fs.unlink(tarPath)

  // Verify extraction worked
  try { await fs.access(csvPath) } catch {
    console.error(`[ab] Extraction completed but ${csv} not found. Check the archive contents.`)
    process.exit(1)
  }

  // Clean up archive to save disk space
  await fs.unlink(archivePath)
  log(`Deleted archive (CSV retained at scripts/cache/${csv})`)

  return csvPath
}

async function phaseACsv(mbids) {
  const rhythmPath = await ensureCsv(CSV_FILES[0])
  const tonalPath  = await ensureCsv(CSV_FILES[1])

  const mbidSet = new Set(mbids)
  log('Streaming rhythm CSV...')
  const rhythm = await parseCsvStream(rhythmPath, mbidSet)
  log(`  Matched ${rhythm.size} MBIDs in rhythm CSV`)

  log('Streaming tonal CSV...')
  const tonal  = await parseCsvStream(tonalPath, mbidSet)
  log(`  Matched ${tonal.size} MBIDs in tonal CSV`)

  const features = {}
  for (const mbid of mbids) {
    const r = rhythm.get(mbid)
    const t = tonal.get(mbid)
    if (!r && !t) { features[mbid] = null; continue }
    const keyStr = t?.key_key ?? null
    features[mbid] = {
      tempo:    r ? parseFloat(r.bpm)   : null,
      danceability: r ? parseFloat(r.danceability) : null,
      loudness: null,
      key:      keyStr !== null ? (KEY_MAP[keyStr] ?? null) : null,
      mode:     t?.key_scale === 'major' ? 1 : t?.key_scale === 'minor' ? 0 : null,
      // Mood fields unavailable from CSV alone
      energy: null, valence: null, acousticness: null, instrumentalness: null,
      timbre: null,
      moodHappy: null, moodSad: null, moodAggressive: null, moodRelaxed: null,
      moodParty: null, moodElectronic: null, moodAcoustic: null,
    }
  }
  return features
}

// ---------------------------------------------------------------------------
// Phase A — Query AcousticBrainz API
// ---------------------------------------------------------------------------

async function phaseAApi(mbids, existingCache) {
  const todo = mbids.filter(m => !(m in existingCache))
  log(`${todo.length} MBIDs to query (${mbids.length - todo.length} already cached)`)

  if (todo.length === 0) return existingCache

  const cache = { ...existingCache }
  let done = 0, found = 0, notFound = 0
  let apiHealthChecked = false

  for (const mbid of todo) {
    await sleep(RATE_MS)
    const hl = await fetchAbJson(`${AB_BASE}/${mbid}/high-level`)
    await sleep(RATE_MS)
    const ll = await fetchAbJson(`${AB_BASE}/${mbid}/low-level`)

    if (hl === null && ll === null) {
      cache[mbid] = null
      notFound++
    } else {
      cache[mbid] = { ...extractHighLevel(hl), ...extractLowLevel(ll) }
      found++
    }

    done++

    // Early health check after 20 requests
    if (!apiHealthChecked && done >= 20) {
      apiHealthChecked = true
      const pct = Math.round(found / done * 100)
      log(`API health check after ${done} requests: ${pct}% found`)
      if (pct === 0) {
        warn(
          'AcousticBrainz API appears to be offline (0% of requests returned data).\n' +
          '  Fallback option: download the CSV dumps and re-run with --csv flag.\n' +
          '  Download from:\n' +
          '    https://data.metabrainz.org/pub/musicbrainz/acousticbrainz/dumps/acousticbrainz-lowlevel-features-20220623/\n' +
          '  Files needed:\n' +
          '    acousticbrainz-lowlevel-features-20220623-rhythm.csv\n' +
          '    acousticbrainz-lowlevel-features-20220623-tonal.csv\n' +
          '  Place them in scripts/cache/ then run:\n' +
          '    node --env-file=.env scripts/fetch-audio-features.js --csv',
        )
        await fs.writeFile(AB_FILE, JSON.stringify(cache, null, 2), 'utf8')
        process.exit(1)
      }
    }

    if (done % SAVE_EVERY === 0) {
      await fs.writeFile(AB_FILE, JSON.stringify(cache, null, 2), 'utf8')
      log(`  Progress: ${done}/${todo.length} (${found} found, ${notFound} not found)`)
    }
  }

  await fs.writeFile(AB_FILE, JSON.stringify(cache, null, 2), 'utf8')
  log(`AB query done. ${found} found, ${notFound} not found out of ${todo.length}.`)
  return cache
}

// ---------------------------------------------------------------------------
// Phase B — Apply features to playlist JSONs
// ---------------------------------------------------------------------------

function recomputeAudioAverages(tracks) {
  const withFeatures = tracks.filter(t => t.energy !== null || t.tempo !== null)
  const avg = field => {
    const vals = tracks.map(t => t[field]).filter(v => v !== null)
    return vals.length ? Math.round(vals.reduce((s, v) => s + v, 0) / vals.length * 10000) / 10000 : null
  }
  const majorTracks = tracks.filter(t => t.mode !== null)
  return {
    avgEnergy:           avg('energy'),
    avgValence:          avg('valence'),
    avgTempo:            avg('tempo'),
    avgDanceability:     avg('danceability'),
    avgAcousticness:     avg('acousticness'),
    avgInstrumentalness: avg('instrumentalness'),
    avgLoudness:         avg('loudness'),
    majorPercentage:     majorTracks.length
      ? Math.round(majorTracks.filter(t => t.mode === 1).length / majorTracks.length * 10000) / 10000
      : null,
  }
}

async function phaseB(isrcToMbid, abCache, reccoCache) {
  // Build ISRC → features lookup
  const isrcFeatures = new Map()
  for (const [isrc, mbid] of Object.entries(isrcToMbid)) {
    if (mbid && abCache[mbid]) isrcFeatures.set(isrc, abCache[mbid])
  }
  log(`Feature lookup ready: ${isrcFeatures.size} AcousticBrainz ISRCs, ${Object.keys(reccoCache).length} ReccoBeats ISRCs`)

  const playlistDir = path.join(DATA_DIR, 'playlists')
  const files = (await fs.readdir(playlistDir)).filter(f => f.endsWith('.json')).sort()
  const updatedIndex = []

  for (const f of files) {
    const playlist = JSON.parse(await fs.readFile(path.join(playlistDir, f), 'utf8'))
    let fromRecco = 0, fromAb = 0

    playlist.tracks = playlist.tracks.map(track => {
      const recco = track.isrc ? reccoCache[track.isrc] : null
      const ab    = track.isrc ? isrcFeatures.get(track.isrc) : null
      if (!recco && !ab) return track

      // AB-specific mood fields are kept whenever AB has the song (unused on the site)
      const abMoods = ab ? {
        timbre:         ab.timbre         ?? null,
        moodHappy:      ab.moodHappy      ?? null,
        moodSad:        ab.moodSad        ?? null,
        moodAggressive: ab.moodAggressive ?? null,
        moodRelaxed:    ab.moodRelaxed    ?? null,
        moodParty:      ab.moodParty      ?? null,
        moodElectronic: ab.moodElectronic ?? null,
        moodAcoustic:   ab.moodAcoustic   ?? null,
      } : {}

      if (recco) {
        fromRecco++
        return { ...track, ...recco, ...abMoods }
      }

      // AB fallback: only tempo and key are comparable to ReccoBeats/Spotify values.
      // AB danceability/mood probabilities measure different things, so leave those null.
      fromAb++
      return {
        ...track,
        tempo: ab.tempo ?? null, mode: ab.mode ?? null, key: ab.key ?? null,
        danceability: null, energy: null, valence: null, acousticness: null,
        instrumentalness: null, loudness: null,
        ...abMoods,
      }
    })

    const enriched = fromRecco + fromAb
    // Field name predates ReccoBeats: share of tracks with audio data from either source
    const abCoverage = playlist.tracks.length
      ? Math.round(enriched / playlist.tracks.length * 10000) / 10000
      : 0

    const audioAverages = recomputeAudioAverages(playlist.tracks)
    const sources = [fromRecco && 'reccobeats', fromAb && 'acousticbrainz'].filter(Boolean)
    Object.assign(playlist, audioAverages, {
      audioFeaturesSource: sources.length ? sources.join('+') : null,
      abCoverage,
    })

    await writePlaylistFile(DATA_DIR, playlist)
    updatedIndex.push(buildIndexEntry(playlist))
    log(`  ${playlist.slug}: ${enriched}/${playlist.tracks.length} tracks enriched (${Math.round(abCoverage * 100)}%; ${fromRecco} recco, ${fromAb} ab)`)
  }

  await writePlaylistsIndex(DATA_DIR, updatedIndex)
  log(`Rebuilt playlists-index.json (${updatedIndex.length} entries)`)
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const useCsv    = process.argv.includes('--csv')
  const applyOnly = process.argv.includes('--apply-only')
  await ensureDir(CACHE_DIR)

  // Load ISRC → MBID map
  let isrcToMbid
  try {
    isrcToMbid = JSON.parse(await fs.readFile(MBID_FILE, 'utf8'))
  } catch {
    console.error('[ab] scripts/cache/isrc-to-mbid.json not found. Run `npm run fetch-mbids` first.')
    process.exit(1)
  }

  const mbids = [...new Set(Object.values(isrcToMbid).filter(Boolean))]
  log(`${mbids.length} unique MBIDs from ISRC cache`)

  // Load existing AB cache
  let abCache = {}
  try {
    abCache = JSON.parse(await fs.readFile(AB_FILE, 'utf8'))
    log(`Loaded existing AB cache: ${Object.keys(abCache).length} entries`)
  } catch {
    log('No existing AB cache — starting fresh')
  }

  // Phase A
  if (applyOnly) {
    log('--- Phase A: skipped (--apply-only mode, using existing cache) ---')
    if (Object.keys(abCache).length === 0) {
      console.error('[ab] No existing AB cache found. Run without --apply-only first to build the cache.')
      process.exit(1)
    }
  } else {
    log('--- Phase A: fetching audio features ---')
    if (useCsv) {
      log('CSV mode: streaming AcousticBrainz CSV dumps')
      const csvFeatures = await phaseACsv(mbids)
      Object.assign(abCache, csvFeatures)
      await fs.writeFile(AB_FILE, JSON.stringify(abCache, null, 2), 'utf8')
      log(`CSV features written to cache (${Object.keys(abCache).length} entries)`)
    } else {
      abCache = await phaseAApi(mbids, abCache)
    }
  }

  let reccoCache = {}
  try {
    reccoCache = JSON.parse(await fs.readFile(RECCO_FILE, 'utf8'))
  } catch {
    warn('No ReccoBeats cache found. Run `npm run fetch-reccobeats` for post-2022 coverage.')
  }

  // Phase B
  log('--- Phase B: applying features to playlist JSONs ---')
  await phaseB(isrcToMbid, abCache, reccoCache)

  log('Done.')
}

main().catch(err => {
  console.error('[ab] Fatal:', err.message)
  process.exit(1)
})
