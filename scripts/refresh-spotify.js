import { fileURLToPath } from 'node:url'
import path from 'node:path'
import {
  getAccessToken,
  fetchAllPlaylists,
  filterMonthlyPlaylists,
  processPlaylist,
  buildIndexEntry,
  ensureDir,
  writePlaylistFile,
  readPlaylistsIndex,
  writePlaylistsIndex,
  log,
  warn,
} from './spotify-lib.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR = path.resolve(__dirname, '../src/data')

function upsertIndexEntry(entries, newEntry) {
  const idx = entries.findIndex(e => e.slug === newEntry.slug)
  if (idx === -1) return [...entries, newEntry]
  const updated = [...entries]
  updated[idx] = newEntry
  return updated
}

async function main() {
  const { SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, SPOTIFY_USER_ID } = process.env
  if (!SPOTIFY_CLIENT_ID || !SPOTIFY_CLIENT_SECRET || !SPOTIFY_USER_ID) {
    console.error(
      'Missing env vars. Run with:\n' +
      '  node --env-file=.env scripts/refresh-spotify.js\n' +
      'Required: SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, SPOTIFY_USER_ID',
    )
    process.exit(1)
  }

  log('Fetching access token...')
  const token = await getAccessToken(SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET)

  log(`Fetching playlists for user ${SPOTIFY_USER_ID}...`)
  const allPlaylists = await fetchAllPlaylists(token, SPOTIFY_USER_ID)

  const monthly = filterMonthlyPlaylists(allPlaylists)
  if (monthly.length === 0) {
    warn('No monthly playlists found — nothing to refresh.')
    return
  }

  // Support --slug YYYY-MM to target a specific month
  const slugArgIdx = process.argv.indexOf('--slug')
  const slugArg = slugArgIdx !== -1 ? process.argv[slugArgIdx + 1] : null

  let target
  if (slugArg) {
    target = monthly.find(p => p.slug === slugArg)
    if (!target) {
      console.error(`[spotify] No playlist found with slug "${slugArg}". Available: ${monthly.map(p => p.slug).join(', ')}`)
      process.exit(1)
    }
    log(`Targeting specific playlist: ${target.slug} - "${target.name}"`)
  } else {
    target = monthly.sort((a, b) => b.slug.localeCompare(a.slug))[0]
    log(`Latest playlist: ${target.slug} - "${target.name}"`)
  }

  await ensureDir(DATA_DIR)
  await ensureDir(path.join(DATA_DIR, 'playlists'))

  const playlist = await processPlaylist(token, target)
  if (!playlist) {
    warn(`Could not process ${target.slug} - make it public on Spotify and try again.`)
    process.exit(1)
  }

  await writePlaylistFile(DATA_DIR, playlist)
  log(`Written src/data/playlists/${target.slug}.json`)

  const existingIndex = await readPlaylistsIndex(DATA_DIR)
  const updatedIndex = upsertIndexEntry(existingIndex, buildIndexEntry(playlist))
  await writePlaylistsIndex(DATA_DIR, updatedIndex)
  log(`Updated playlists-index.json (${updatedIndex.length} entries)`)

  log('Done.')
}

main().catch(err => {
  console.error('[spotify] Fatal:', err.message)
  process.exit(1)
})
