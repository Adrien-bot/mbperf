// Benchmarks the MathBoard desktop app (Tauri, WebKitGTK on Linux) through
// tauri-driver's WebDriver endpoint. Uses plain fetch, no extra packages.
// Needs: `cargo install tauri-driver --locked` and the WebKit driver
// (`sudo apt install webkit2gtk-driver`). Start `tauri-driver` first.
import { PROBE_SOURCE, runSizes } from './runner.mjs'

function log(...a) { console.error('[mbperf]', ...a) }

export async function runDesktop(opts) {
  const base = opts.driver.replace(/\/$/, '')
  async function wd(method, p, body) {
    const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    const json = await res.json().catch(() => ({}))
    if (!res.ok || json.value?.error) throw new Error(`WebDriver ${p}: ${json.value?.message || res.status}`)
    return json.value
  }
  const session = await wd('POST', '/session', {
    capabilities: { alwaysMatch: { 'tauri:options': { application: opts.app } } },
  })
  const sid = session.sessionId
  const s = (p) => `/session/${sid}${p}`
  // Returns the value of a JS expression (awaits promises).
  async function evaluate(expr) {
    const v = await wd('POST', s('/execute/async'), {
      script: `const done = arguments[arguments.length - 1];
        Promise.resolve().then(() => (${expr})).then((v) => done({ ok: v }), (e) => done({ err: String(e && e.stack || e) }))`,
      args: [],
    })
    if (v && v.err) throw new Error(v.err)
    return v ? v.ok : v
  }
  try {
    await wd('POST', s('/timeouts'), { script: 30 * 60 * 1000 })
    const t0 = Date.now()
    // The app may still be starting: retry until the board canvas exists.
    for (let i = 0; i < 100; i++) {
      try { if (await evaluate("!!document.querySelector('canvas.upper-canvas')")) break } catch {}
      await new Promise((r) => setTimeout(r, 200))
    }
    const boardReadyMs = Date.now() - t0
    await wd('POST', s('/execute/sync'), { script: PROBE_SOURCE + '\nreturn true', args: [] })
    const out = {
      tool: 'mbperf', version: 1, startedAt: new Date().toISOString(), label: opts.label,
      target: { url: await evaluate('location.href'), commit: opts.commit || null, app: opts.app },
      env: { runner: 'tauri-driver', browser: 'webkitgtk', userAgent: await evaluate('navigator.userAgent'), platform: process.platform },
      load: { ...(await evaluate('window.__mbperf.load()')), boardReadyMs },
      scenarios: [], sizes: [], errors: [],
    }
    log('desktop app ' + out.env.userAgent)
    await evaluate('window.__mbperf.waitForBoard()')
    const scenario = async (name, expr) => {
      log('  ' + name)
      let result
      try { result = await evaluate(expr) } catch (e) {
        result = { error: String(e?.message || e).split('\n')[0] }
        out.errors.push(`${name}: ${result.error}`)
      }
      return { name, result, devtools: null, profile: null }
    }
    await runSizes(out, scenario, evaluate, opts)
    out.finishedAt = new Date().toISOString()
    return out
  } finally {
    await wd('DELETE', s('')).catch(() => {})
  }
}
