// Builds results/dashboard.html: one self-contained page (no network) from
// every results/*.json run.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

export function loadRuns(dir) {
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json'))
    .map((f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) } catch { return null } })
    .filter((r) => r && r.tool === 'mbperf')
    .sort((a, b) => String(a.startedAt || a.samples?.[0]?.t).localeCompare(String(b.startedAt || b.samples?.[0]?.t)))
}

export function writeReport(dir) {
  const runs = loadRuns(dir)
  const template = fs.readFileSync(path.join(here, 'dashboard.html'), 'utf8')
  const data = JSON.stringify(runs).replace(/</g, '\\u003c')
  const html = template.replace('/*__MBPERF_DATA__*/[]', data)
  const file = path.join(dir, 'dashboard.html')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(file, html)
  return file
}
