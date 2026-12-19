// Runs the benchmark scenarios in a Playwright browser (Chromium, Firefox or
// WebKit). In Chromium it also records a CPU profile and DevTools metrics per
// scenario so the report can name the slow functions.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { analyzeProfile, SourceMaps } from './profile.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
export const PROBE_SOURCE = fs.readFileSync(path.join(here, 'probe.js'), 'utf8') + '\n//# sourceURL=mbperf-probe.js\n'

const CDP_KEYS = ['TaskDuration', 'ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration', 'JSHeapUsedSize', 'Nodes', 'LayoutCount', 'RecalcStyleCount']

// Tool scenarios, in the order they run (after draw, pan and zoom).
export const TOOL_SCENARIOS = ['erase', 'select', 'shapes', 'text', 'matrix', 'formula']

function log(...a) { console.error('[mbperf]', ...a) }

export async function runBrowser(opts) {
  const pw = await import('playwright')
  const type = pw[opts.browser]
  if (!type) throw new Error('Unknown browser ' + opts.browser)
  const launch = { headless: !opts.headed }
  // Real (unrounded) JS heap numbers in performance.memory.
  if (opts.browser === 'chromium') launch.args = ['--enable-precise-memory-info']
  if (opts.executable) launch.executablePath = opts.executable
  if (opts.channel) launch.channel = opts.channel
  const browser = await type.launch(launch)
  const context = await browser.newContext({ viewport: { width: opts.width, height: opts.height }, deviceScaleFactor: opts.dpr })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.addInitScript({ content: PROBE_SOURCE })

  const isChromium = opts.browser === 'chromium'
  let cdp = null
  if (isChromium) {
    cdp = await context.newCDPSession(page)
    await cdp.send('Performance.enable', { timeDomain: 'threadTicks' })
    await cdp.send('Profiler.enable')
    await cdp.send('Profiler.setSamplingInterval', { interval: 250 })
  }
  const maps = new SourceMaps({ distDir: opts.distDir, baseUrl: opts.url })

  async function metrics() {
    if (!cdp) return null
    const { metrics } = await cdp.send('Performance.getMetrics')
    return Object.fromEntries(metrics.filter((m) => CDP_KEYS.includes(m.name)).map((m) => [m.name, m.value]))
  }
  function diff(a, b) {
    if (!a || !b) return null
    const ms = (k) => Math.round((b[k] - a[k]) * 100000) / 100
    const task = ms('TaskDuration'), script = ms('ScriptDuration'), layout = ms('LayoutDuration'), style = ms('RecalcStyleDuration')
    return {
      taskMs: task, scriptMs: script, layoutMs: layout, styleMs: style,
      // Main-thread work that is neither JS nor layout/style: painting,
      // canvas rasterisation, garbage collection, event dispatch.
      otherMs: Math.round((task - script - layout - style) * 100) / 100,
      layoutCount: b.LayoutCount - a.LayoutCount,
      heapMB: Math.round(b.JSHeapUsedSize / 1048576 * 10) / 10,
      domNodes: b.Nodes,
    }
  }

  // Runs one scenario with profiling around it.
  async function scenario(name, expr, { trace = false } = {}) {
    log('  ' + name)
    const m0 = await metrics()
    if (cdp) await cdp.send('Profiler.start')
    let traceFile = null
    if (trace && isChromium && opts.traceDir) {
      traceFile = path.join(opts.traceDir, `${name.replace(/[^a-z0-9@]+/gi, '_')}.trace.json`)
      await browser.startTracing(page, { path: traceFile, screenshots: false })
    }
    let result
    try {
      result = await page.evaluate(expr)
    } catch (e) {
      // A tool flow that no longer matches the app should not end the run.
      result = { error: String(e?.message || e).split('\n')[0] }
      errors.push(`${name}: ${result.error}`)
      log('    failed: ' + result.error)
    }
    if (traceFile) await browser.stopTracing()
    let profile = null
    if (cdp) {
      const { profile: p } = await cdp.send('Profiler.stop')
      profile = await analyzeProfile(p, maps, { top: opts.top })
      if (opts.profileDir) fs.writeFileSync(path.join(opts.profileDir, `${name.replace(/[^a-z0-9@]+/gi, '_')}.cpuprofile`), JSON.stringify(p))
    }
    const m1 = await metrics()
    return { name, result, devtools: diff(m0, m1), profile, traceFile: traceFile ? path.basename(traceFile) : null }
  }

  const out = {
    tool: 'mbperf', version: 1,
    startedAt: new Date().toISOString(),
    label: opts.label,
    target: { url: opts.url, commit: opts.commit || null },
    env: {
      runner: 'playwright', browser: opts.browser, browserVersion: browser.version(),
      headless: !opts.headed, viewport: `${opts.width}x${opts.height}@${opts.dpr}x`,
      platform: process.platform,
    },
    load: null, scenarios: [], sizes: [], errors,
  }

  log(`${opts.browser} ${browser.version()} -> ${opts.url}`)
  // ---- load ----
  const m0 = await metrics()
  if (cdp) await cdp.send('Profiler.start')
  const t0 = Date.now()
  await page.goto(opts.url, { waitUntil: 'load' })
  await page.evaluate(() => window.__mbperf.waitForBoard())
  const boardReadyMs = Date.now() - t0
  let loadProfile = null
  if (cdp) loadProfile = await analyzeProfile((await cdp.send('Profiler.stop')).profile, maps, { top: opts.top })
  out.load = { ...(await page.evaluate(() => window.__mbperf.load())), boardReadyMs, devtools: diff(m0, await metrics()), profile: loadProfile }
  out.env.userAgent = await page.evaluate(() => navigator.userAgent)

  await runSizes(out, (name, expr, o) => scenario(name, expr, o), (expr) => page.evaluate(expr), opts)

  out.finishedAt = new Date().toISOString()
  if (opts.screenshot) await page.screenshot({ path: opts.screenshot })
  await browser.close()
  return out
}

// Shared by the Playwright and desktop (WebDriver) runners.
export async function runSizes(out, scenario, evaluate, opts) {
  let current = 0
  for (const size of opts.sizes) {
    if (size > current) {
      log(`filling board to ${size} strokes`)
      const f = await evaluate(`window.__mbperf.fill(${size - current}, { seed: ${size}, points: ${opts.points} })`)
      current = size
      out.sizes.push({ size, fill: f })
    } else {
      out.sizes.push({ size, fill: null })
    }
    const at = `@${size}`
    const runs = []
    if (opts.scenarios.includes('draw')) runs.push(await scenario('draw' + at, `window.__mbperf.draw(${opts.strokes}, { points: ${opts.points} })`, { trace: opts.trace }))
    if (opts.scenarios.includes('pan')) runs.push(await scenario('pan' + at, 'window.__mbperf.pan()', { trace: opts.trace }))
    if (opts.scenarios.includes('zoom')) runs.push(await scenario('zoom' + at, 'window.__mbperf.zoom()', { trace: opts.trace }))
    for (const tool of TOOL_SCENARIOS) {
      if (opts.scenarios.includes(tool)) runs.push(await scenario(tool + at, `window.__mbperf.${tool}()`, { trace: opts.trace }))
    }
    if (opts.scenarios.includes('idle')) runs.push(await scenario('idle' + at, 'window.__mbperf.idle(4000)'))
    current += opts.scenarios.includes('draw') ? opts.strokes : 0
    const extra = await evaluate('Promise.all([window.__mbperf.memory(), window.__mbperf.storage(), window.__mbperf.inkPixels(), window.__MATHBOARD_PERF__ ? JSON.parse(JSON.stringify({ tiles: window.__MATHBOARD_PERF__.tiles, spatialIndex: window.__MATHBOARD_PERF__.spatialIndex })) : null])')
    for (const r of runs) { r.size = size; out.scenarios.push(r) }
    const s = out.sizes[out.sizes.length - 1]
    s.strokesAfter = current
    s.memory = extra[0]; s.storage = extra[1]; s.inkPct = extra[2]
    // Counters the app exposes about its own caches (MathBoard fork), if any.
    s.appCaches = extra[3]
  }
}
