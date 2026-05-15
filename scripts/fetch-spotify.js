import { fileURLToPath } from 'node:url'
import path from 'node:path'
import {
  getAccessToken,
  fetchAllPlaylists,
  filterMonthlyPlaylists,
  validateExpectedMonths,
  processPlaylist,
  buildIndexEntry,
  ensureDir,
  writePlaylistFile,
  writePlaylistsIndex,
  log,
  warn,
} from './spotify-lib.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR = path.resolve(__dirname, '../src/data')

async function main() {
  const { SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, SPOTIFY_USER_ID } = process.env
  if (!SPOTIFY_CLIENT_ID || !SPOTIFY_CLIENT_SECRET || !SPOTIFY_USER_ID) {
    console.error(
      'Missing env vars. Run with:\n' +
      '  node --env-file=.env scripts/fetch-spotify.js\n' +
      'Required: SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, SPOTIFY_USER_ID',
    )
    process.exit(1)
  }

  log('Fetching access token...')
  const token = await getAccessToken(SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET)

  log(`Fetching playlists for user ${SPOTIFY_USER_ID}...`)
  const allPlaylists = await fetchAllPlaylists(token, SPOTIFY_USER_ID)
  log(`Found ${allPlaylists.length} total playlists`)

  const monthly = filterMonthlyPlaylists(allPlaylists)
  log(`Matched ${monthly.length} monthly playlists`)

  validateExpectedMonths(monthly)

  await ensureDir(DATA_DIR)
  await ensureDir(path.join(DATA_DIR, 'playlists'))

  const indexEntries = []
  for (let i = 0; i < monthly.length; i++) {
    const item = monthly[i]
    log(`Processing ${item.slug} — "${item.name}" (${i + 1}/${monthly.length})`)
    const playlist = await processPlaylist(token, item)
    if (!playlist) {
      warn(`Skipped ${item.slug}`)
      continue
    }
    await writePlaylistFile(DATA_DIR, playlist)
    indexEntries.push(buildIndexEntry(playlist))
    log(`  -> src/data/playlists/${item.slug}.json`)
  }

  log(`Writing playlists-index.json (${indexEntries.length} entries)...`)
  await writePlaylistsIndex(DATA_DIR, indexEntries)

  log('Done.')
}

main().catch(err => {
  console.error('[spotify] Fatal:', err.message)
  process.exit(1)
})
