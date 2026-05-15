import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SRC  = path.resolve(__dirname, '../src/data/playlists')
const DEST = path.resolve(__dirname, '../public/data/playlists')

await fs.mkdir(DEST, { recursive: true })
const files = (await fs.readdir(SRC)).filter(f => f.endsWith('.json'))
for (const f of files) {
  await fs.copyFile(path.join(SRC, f), path.join(DEST, f))
}
console.log(`Copied ${files.length} playlist files to public/data/playlists/`)
