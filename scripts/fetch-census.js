import { fileURLToPath } from 'node:url'
import path from 'node:path'
import fs from 'node:fs/promises'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const OUT_DIR = path.resolve(__dirname, '../public/data/neighborhoods')

const API_KEY = process.env.CENSUS_API_KEY
const STATE = '06'   // California
const COUNTY = '075' // San Francisco

const YEARS = [2010, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023]

// Core variables available in all years 2010+
const ACS_VARS_CORE = [
  'B19013_001E',  // median household income
  'B25071_001E',  // median gross rent as % of income (already a %)
  'B01003_001E',  // total population
  'B25001_001E',  // total housing units
  'B17001_002E',  // population below poverty level (numerator)
  'B17001_001E',  // total for poverty rate denominator
  'B25077_001E',  // median home value
  'B25003_002E',  // owner-occupied housing units
  'B25003_001E',  // total occupied housing units (homeownership denominator)
  'B02001_002E',  // white alone
  'B02001_005E',  // Asian alone
  'B02001_003E',  // Black or African American alone
  'B03002_012E',  // Hispanic or Latino
]

// Education: B15003 introduced in ACS 2012; 2010-2011 use B15002 (sex by education)
const EDU_VARS_B15003 = ['B15003_022E', 'B15003_023E', 'B15003_024E', 'B15003_025E', 'B15003_001E']
const EDU_VARS_B15002 = [
  'B15002_015E', 'B15002_016E', 'B15002_017E', 'B15002_018E', // male bach/master/prof/doc
  'B15002_032E', 'B15002_033E', 'B15002_034E', 'B15002_035E', // female
  'B15002_001E', // total 25+
]

function acsVars(year) {
  return year <= 2011
    ? [...ACS_VARS_CORE, ...EDU_VARS_B15002]
    : [...ACS_VARS_CORE, ...EDU_VARS_B15003]
}

function extractBachelorsPlus(row, col, year) {
  if (year <= 2011) {
    const vals = ['B15002_015E','B15002_016E','B15002_017E','B15002_018E',
                  'B15002_032E','B15002_033E','B15002_034E','B15002_035E']
      .map(v => nullIfSuppressed(row[col(v)]))
    if (vals.some(v => v === null)) return { bachPlus: null, eduDen: null }
    return {
      bachPlus: vals.reduce((s, v) => s + v, 0),
      eduDen: nullIfSuppressed(row[col('B15002_001E')]),
    }
  } else {
    const b = nullIfSuppressed(row[col('B15003_022E')])
    const m = nullIfSuppressed(row[col('B15003_023E')])
    const p = nullIfSuppressed(row[col('B15003_024E')])
    const d = nullIfSuppressed(row[col('B15003_025E')])
    return {
      bachPlus: (b !== null && m !== null && p !== null && d !== null) ? b + m + p + d : null,
      eduDen: nullIfSuppressed(row[col('B15003_001E')]),
    }
  }
}

function nullIfSuppressed(val) {
  const n = Number(val)
  if (isNaN(n) || n < -100000) return null
  return n
}

function pct(num, den) {
  if (num === null || den === null || den === 0) return null
  return Math.round((num / den) * 1000) / 10
}

function log(msg) { console.log(`[census] ${msg}`) }

async function fetchGeoJSON(vintage) {
  const { service, layer } = vintage === 2010
    ? { service: 'tigerWMS_Census2010', layer: 14 }
    : { service: 'tigerWMS_Census2020', layer: 6 }

  log(`Downloading SF tract geometries (${vintage}) from TIGERweb...`)
  const url =
    `https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/${service}/MapServer/${layer}/query` +
    `?where=STATE%3D%27${STATE}%27+AND+COUNTY%3D%27${COUNTY}%27` +
    '&outFields=GEOID%2CNAME' +
    '&outSR=4326' +
    '&f=geojson' +
    '&returnGeometry=true' +
    '&resultRecordCount=500'

  const res = await fetch(url)
  if (!res.ok) throw new Error(`TIGERweb ${vintage} query failed: ${res.status} ${res.statusText}`)
  const raw = await res.json()
  log(`  Got ${raw.features.length} tracts`)

  const features = raw.features.map(f => ({
    ...f,
    properties: {
      GEOID: String(f.properties.GEOID).padStart(11, '0'),
      name: `Tract ${f.properties.NAME}`,
    },
  }))

  return { type: 'FeatureCollection', features }
}

async function fetchACSYear(year) {
  const vars = acsVars(year).join(',')
  const url =
    `https://api.census.gov/data/${year}/acs/acs5` +
    `?get=${vars}` +
    `&for=tract:*` +
    `&in=state:${STATE}+county:${COUNTY}` +
    `&key=${API_KEY}`

  const res = await fetch(url)
  if (!res.ok) {
    const text = await res.text()
    throw new Error(`ACS ${year} failed ${res.status}: ${text.slice(0, 300)}`)
  }

  const [header, ...rows] = await res.json()
  const col = k => header.indexOf(k)

  const metrics = {}
  for (const row of rows) {
    const geoid = (row[col('state')] + row[col('county')] + row[col('tract')]).padStart(11, '0')

    const pop       = nullIfSuppressed(row[col('B01003_001E')])
    const povNum    = nullIfSuppressed(row[col('B17001_002E')])
    const povDen    = nullIfSuppressed(row[col('B17001_001E')])
    const ownUnits  = nullIfSuppressed(row[col('B25003_002E')])
    const occUnits  = nullIfSuppressed(row[col('B25003_001E')])
    const white     = nullIfSuppressed(row[col('B02001_002E')])
    const asian     = nullIfSuppressed(row[col('B02001_005E')])
    const black     = nullIfSuppressed(row[col('B02001_003E')])
    const hispanic  = nullIfSuppressed(row[col('B03002_012E')])
    const { bachPlus, eduDen: edu25 } = extractBachelorsPlus(row, col, year)

    metrics[geoid] = {
      income:            nullIfSuppressed(row[col('B19013_001E')]),
      rent_burden:       nullIfSuppressed(row[col('B25071_001E')]),
      home_value:        nullIfSuppressed(row[col('B25077_001E')]),
      homeownership:     pct(ownUnits, occUnits),
      poverty:           pct(povNum, povDen),
      population:        pop,
      units:             nullIfSuppressed(row[col('B25001_001E')]),
      pct_white:         pct(white, pop),
      pct_asian:         pct(asian, pop),
      pct_black:         pct(black, pop),
      pct_hispanic:      pct(hispanic, pop),
      pct_bachelors_plus: pct(bachPlus, edu25),
    }
  }

  return metrics
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms))
}

// ─── Neighborhood join ──────────────────────────────────────────────────────

async function fetchNeighborhoods() {
  log('Fetching SF neighborhoods...')
  const url = 'https://raw.githubusercontent.com/codeforamerica/click_that_hood/master/public/data/san-francisco.geojson'
  const res = await fetch(url)
  if (!res.ok) throw new Error(`Neighborhoods fetch failed: ${res.status}`)
  const data = await res.json()
  log(`  Got ${data.features.length} neighborhood polygons`)
  return data.features
}

function polygonCentroid(ring) {
  const x = ring.reduce((s, c) => s + c[0], 0) / ring.length
  const y = ring.reduce((s, c) => s + c[1], 0) / ring.length
  return [x, y]
}

function tractCentroid(geometry) {
  if (geometry.type === 'Polygon') return polygonCentroid(geometry.coordinates[0])
  // MultiPolygon: use the ring with the most vertices (largest polygon)
  const rings = geometry.coordinates.map(poly => poly[0])
  const biggest = rings.reduce((a, b) => b.length > a.length ? b : a)
  return polygonCentroid(biggest)
}

function pointInRing(px, py, ring) {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j]
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
      inside = !inside
    }
  }
  return inside
}

function pointInNeighborhood(point, geom) {
  const [px, py] = point
  const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates
  return polys.some(poly => pointInRing(px, py, poly[0]))
}

function joinNeighborhoods(geojson, neighborhoods) {
  let matched = 0
  const features = geojson.features.map(f => {
    const centroid = tractCentroid(f.geometry)
    const hood = neighborhoods.find(n => pointInNeighborhood(centroid, n.geometry))
    if (hood) matched++
    return {
      ...f,
      properties: { ...f.properties, neighborhood: hood?.properties?.name ?? null },
    }
  })
  log(`  Neighborhood match: ${matched}/${features.length} tracts`)
  return { ...geojson, features }
}

// ─── Metrics meta (fixed-range color scale bounds) ─────────────────────────

const METRIC_KEYS = [
  'income','rent_burden','home_value','homeownership','poverty',
  'population','units','pct_white','pct_asian','pct_black','pct_hispanic','pct_bachelors_plus',
]

async function computeMetricsMeta() {
  log('Computing metrics-meta.json (global percentile bounds)...')
  const allValues = Object.fromEntries(METRIC_KEYS.map(k => [k, []]))

  for (const year of YEARS) {
    const data = JSON.parse(await fs.readFile(path.join(OUT_DIR, `metrics-${year}.json`), 'utf8'))
    for (const tract of Object.values(data)) {
      for (const key of METRIC_KEYS) {
        const v = tract[key]
        if (v !== null) allValues[key].push(v)
      }
    }
  }

  const meta = {}
  for (const key of METRIC_KEYS) {
    const sorted = allValues[key].sort((a, b) => a - b)
    const n = sorted.length
    meta[key] = {
      min: sorted[Math.floor(0.02 * n)] ?? sorted[0],
      max: sorted[Math.floor(0.98 * n)] ?? sorted[n - 1],
    }
  }

  await fs.writeFile(path.join(OUT_DIR, 'metrics-meta.json'), JSON.stringify(meta))
  log(`  Wrote metrics-meta.json`)
  return meta
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main() {
  if (!API_KEY) {
    console.error('Missing CENSUS_API_KEY. Run: node --env-file=.env scripts/fetch-census.js')
    process.exit(1)
  }

  await fs.mkdir(OUT_DIR, { recursive: true })

  // Fetch neighborhoods once; used to enrich both tract GeoJSON files
  const neighborhoods = await fetchNeighborhoods()

  for (const vintage of [2010, 2020]) {
    const geojsonPath = path.join(OUT_DIR, `tracts-${vintage}.geojson`)
    let needsRegen = true
    try {
      const existing = JSON.parse(await fs.readFile(geojsonPath, 'utf8'))
      // Skip if already has neighborhood field
      if (existing.features[0]?.properties?.neighborhood !== undefined) {
        log(`tracts-${vintage}.geojson already has neighborhood field, skipping`)
        needsRegen = false
      }
    } catch { /* file doesn't exist */ }

    if (needsRegen) {
      const geojson = await fetchGeoJSON(vintage)
      const enriched = joinNeighborhoods(geojson, neighborhoods)
      await fs.writeFile(geojsonPath, JSON.stringify(enriched))
      log(`Wrote tracts-${vintage}.geojson (${enriched.features.length} features)`)
      await sleep(500)
    }
  }

  for (const year of YEARS) {
    const metricsPath = path.join(OUT_DIR, `metrics-${year}.json`)
    try {
      await fs.access(metricsPath)
      log(`metrics-${year}.json already exists, skipping`)
      continue
    } catch { /* file doesn't exist, fetch it */ }

    log(`Fetching ACS ${year}...`)
    try {
      const metrics = await fetchACSYear(year)
      await fs.writeFile(metricsPath, JSON.stringify(metrics))
      log(`  Wrote metrics-${year}.json (${Object.keys(metrics).length} tracts)`)
    } catch (err) {
      console.error(`  ERROR year ${year}:`, err.message)
    }
    await sleep(200)
  }

  await computeMetricsMeta()

  log('All done.')
}

main().catch(err => { console.error(err); process.exit(1) })
