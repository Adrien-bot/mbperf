// Turns a V8 CPU profile (Chrome DevTools Protocol) into "where did the time go":
// self and total time per function, and per source group (app folder or npm
// package), with minified names mapped back through the build's source maps.
import fs from 'node:fs'
import path from 'node:path'
import { SourceMapConsumer } from 'source-map-js'

export class SourceMaps {
  constructor({ distDir = null, baseUrl = null } = {}) {
    this.distDir = distDir
    this.baseUrl = baseUrl
    this.cache = new Map()
  }

  async consumerFor(url) {
    if (!url || !/^https?:/.test(url) || !url.endsWith('.js')) return null
    if (this.cache.has(url)) return this.cache.get(url)
    let raw = null
    try {
      if (this.distDir && this.baseUrl && url.startsWith(this.baseUrl)) {
        const file = path.join(this.distDir, decodeURIComponent(new URL(url).pathname)) + '.map'
        if (fs.existsSync(file)) raw = fs.readFileSync(file, 'utf8')
      }
      if (!raw) {
        const res = await fetch(url + '.map')
        if (res.ok) raw = await res.text()
      }
    } catch { raw = null }
    let consumer = null
    try { if (raw) consumer = new SourceMapConsumer(JSON.parse(raw)) } catch { consumer = null }
    this.cache.set(url, consumer)
    return consumer
  }
}

function cleanSource(src) {
  if (!src) return src
  src = src.replace(/^(\.\.\/)+/, '').replace(/^webpack:\/\/\//, '').replace(/^\/?@fs\//, '')
  // Drop the machine-specific part of absolute paths.
  const nm = src.lastIndexOf('node_modules/')
  if (nm >= 0) return src.slice(nm)
  const m = src.match(/(?:^|\/)((?:src|worker|agent)\/.*)$/)
  return m ? m[1] : src
}

// "src/live/liveDiff.js" -> "src/live", "node_modules/fabric/dist/x.mjs" -> "fabric"
export function groupOf(source, url) {
  if (!source) {
    if (!url) return '(browser)'
    if (/^https?:/.test(url)) return '(unmapped) ' + path.basename(new URL(url).pathname)
    return '(browser)'
  }
  const nm = source.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/)
  if (nm) return nm[1]
  const parts = source.split('/')
  const i = parts.indexOf('src')
  if (i >= 0) return parts.slice(i, Math.min(parts.length - 1, i + 3)).join('/')
  return parts.slice(0, 2).join('/')
}

const SPECIAL = new Set(['(program)', '(idle)', '(garbage collector)', '(root)', '(mbperf probe)'])
export const PROBE_URL = 'mbperf-probe.js'

export async function analyzeProfile(profile, maps, { top = 25 } = {}) {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]))
  const parent = new Map()
  for (const n of profile.nodes) for (const c of n.children || []) parent.set(c, n.id)

  // Resolve each node to a readable function key.
  const keyOf = new Map()
  const info = new Map()
  for (const n of profile.nodes) {
    const cf = n.callFrame
    let name = cf.functionName || '(anonymous)'
    let source = null, line = null
    if (SPECIAL.has(name)) {
      keyOf.set(n.id, name)
      info.set(name, { name, source: null, line: null, group: name })
      continue
    }
    // Scripts without a URL but with a position are evaluated code: the
    // probe (injected) and the runner's page.evaluate calls. Builtins have no position.
    if ((cf.url && cf.url.includes(PROBE_URL)) || (!cf.url && cf.lineNumber >= 0 && cf.scriptId && cf.scriptId !== '0')) {
      keyOf.set(n.id, '(mbperf probe)')
      info.set('(mbperf probe)', { name: '(mbperf probe)', source: null, line: null, group: '(mbperf probe)' })
      continue
    }
    const consumer = await maps.consumerFor(cf.url)
    if (consumer && cf.lineNumber >= 0) {
      const pos = consumer.originalPositionFor({ line: cf.lineNumber + 1, column: cf.columnNumber })
      if (pos && pos.source) {
        source = cleanSource(pos.source)
        line = pos.line
        if (pos.name && (name.length <= 2 || name === '(anonymous)')) name = pos.name
      }
    }
    const group = cf.url ? groupOf(source, cf.url) : '(browser)'
    const where = source ? `${source}:${line}` : cf.url ? `${path.basename(cf.url.split('?')[0])}:${cf.lineNumber + 1}` : 'native'
    const key = `${name} @ ${where}`
    keyOf.set(n.id, key)
    if (!info.has(key)) info.set(key, { name, source: source || cf.url || null, line, group })
  }

  // Built-in browser functions (canvas stroke, getImageData, dispatchEvent...)
  // have no URL: charge them to the code that called them.
  for (const n of profile.nodes) {
    const k = keyOf.get(n.id)
    if (!k.endsWith(' @ native')) continue
    let g = null
    for (let cur = parent.get(n.id); cur != null && !g; cur = parent.get(cur)) {
      const gi = info.get(keyOf.get(cur))?.group
      if (gi && gi !== '(browser)' && gi !== '(root)') g = gi
    }
    if (g === '(mbperf probe)') { keyOf.set(n.id, '(mbperf probe)'); continue }
    const nk = `${n.callFrame.functionName || '(native)'} @ browser API (from ${g || 'unknown'})`
    keyOf.set(n.id, nk)
    if (!info.has(nk)) info.set(nk, { name: n.callFrame.functionName || '(native)', source: null, line: null, group: g || '(browser)' })
  }

  // Time per sample.
  const samples = profile.samples || []
  const deltas = profile.timeDeltas || []
  const self = new Map(), total = new Map(), groupSelf = new Map()
  let all = 0
  for (let i = 0; i < samples.length; i++) {
    const dt = (deltas[i + 1] ?? deltas[i] ?? 0) / 1000 // us -> ms
    if (dt <= 0) continue
    const id = samples[i]
    const key = keyOf.get(id)
    all += dt
    self.set(key, (self.get(key) || 0) + dt)
    const g = info.get(key)?.group || '?'
    groupSelf.set(g, (groupSelf.get(g) || 0) + dt)
    const seen = new Set()
    for (let cur = id; cur != null; cur = parent.get(cur)) {
      const k = keyOf.get(cur)
      if (seen.has(k)) continue
      seen.add(k)
      total.set(k, (total.get(k) || 0) + dt)
    }
  }
  const busy = all - (self.get('(idle)') || 0)
  // JavaScript time = busy time minus native browser work, GC and the probe.
  const js = busy - (self.get('(program)') || 0) - (self.get('(garbage collector)') || 0) - (self.get('(mbperf probe)') || 0)
  const r = (x) => Math.round(x * 100) / 100
  const pct = (x) => (busy ? Math.round((1000 * x) / busy) / 10 : 0)
  const pctJs = (x) => (js > 0 ? Math.round((1000 * x) / js) / 10 : 0)
  const row = (k, v) => ({ fn: info.get(k)?.name, where: k.split(' @ ')[1] || '', group: info.get(k)?.group, ms: r(v), pctOfBusy: pct(v), pctOfJs: pctJs(v) })
  return {
    sampledMs: r(all),
    busyMs: r(busy),
    jsMs: r(js),
    nativeMs: r(self.get('(program)') || 0),
    gcMs: r(self.get('(garbage collector)') || 0),
    probeMs: r(self.get('(mbperf probe)') || 0),
    // Top functions by own time: JavaScript only, native browser work is in nativeMs.
    topSelf: [...self].filter(([k]) => !SPECIAL.has(k)).sort((a, b) => b[1] - a[1]).slice(0, top).map(([k, v]) => row(k, v)),
    topTotal: [...total].filter(([k]) => !SPECIAL.has(k)).sort((a, b) => b[1] - a[1]).slice(0, top)
      .map(([k, v]) => ({ ...row(k, v), selfMs: r(self.get(k) || 0) })),
    groups: [...groupSelf].filter(([g]) => !SPECIAL.has(g)).sort((a, b) => b[1] - a[1]).slice(0, 15)
      .map(([g, v]) => ({ group: g, ms: r(v), pctOfBusy: pct(v), pctOfJs: pctJs(v) })),
  }
}
