#!/usr/bin/env node
// mbperf: performance and bottleneck monitor for MathBoard. See README.md.
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { serveDist } from '../lib/serve.mjs'
import { runBrowser, PROBE_SOURCE } from '../lib/runner.mjs'
import { runDesktop } from '../lib/desktop.mjs'
import { writeReport } from '../lib/report.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const [cmd, ...rest] = process.argv.slice(2)

const common = {
  out: { type: 'string', default: path.join(root, 'results') },
  label: { type: 'string' },
  sizes: { type: 'string', default: '0,400,1500' },
  strokes: { type: 'string', default: '10' },
  points: { type: 'string', default: '60' },
  scenarios: { type: 'string', default: 'draw,pan,zoom,erase,select,shapes,text,matrix,formula,idle' },
  top: { type: 'string', default: '25' },
  width: { type: 'string', default: '1600' },
  height: { type: 'string', default: '900' },
  dpr: { type: 'string', default: '1' },
  commit: { type: 'string' },
  'no-report': { type: 'boolean', default: false },
}

function usage() {
  console.log(`mbperf - MathBoard performance and bottleneck monitor

  mbperf run      [--url URL | --dist DIR | --repo PATH] [options]   benchmark in a browser
  mbperf desktop  --app /usr/bin/mathboard [options]                 benchmark the desktop app (tauri-driver)
  mbperf report   [--out results]                                     rebuild results/dashboard.html
  mbperf hud                                                          write the live HUD bookmarklet page
  mbperf import   FILE.json [--out results]                           add a HUD recording to the dashboard

run options:
  --browser chromium|firefox|webkit   (default chromium; CPU profiles need chromium)
  --headed                            real window and GPU instead of headless
  --channel chrome|msedge             use an installed Chrome instead of Playwright's
  --sizes 0,400,1500                  board sizes (strokes) to measure at
  --strokes 10 --points 60            strokes drawn per size, points per stroke
  --scenarios draw,pan,zoom,erase,select,shapes,text,matrix,formula,idle
  --trace                             also save Chrome traces (open in https://ui.perfetto.dev)
  --label NAME                        name shown in the dashboard
  --repo PATH                         build PATH with source maps first (best function names)
`)
}

function num(list) { return list.split(',').map((x) => Number(x.trim())).filter((x) => Number.isFinite(x)) }

function prepare(values) {
  const id = new Date().toISOString().replace(/[:.]/g, '-').replace('Z', '') + '-' + (values.label || values.browser || 'desktop').replace(/[^a-z0-9-]+/gi, '-')
  const dir = path.join(values.out, id)
  fs.mkdirSync(dir, { recursive: true })
  return {
    id, dir,
    sizes: num(values.sizes).sort((a, b) => a - b),
    strokes: Number(values.strokes), points: Number(values.points),
    scenarios: values.scenarios.split(','), top: Number(values.top),
    width: Number(values.width), height: Number(values.height), dpr: Number(values.dpr),
  }
}

function save(values, prep, result) {
  result.id = prep.id
  const file = path.join(values.out, prep.id + '.json')
  fs.writeFileSync(file, JSON.stringify(result, null, 1))
  console.error('[mbperf] saved ' + file)
  if (!values['no-report']) console.error('[mbperf] dashboard ' + writeReport(values.out))
}

function gitCommit(repo) {
  try { return execFileSync('git', ['-C', repo, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim() } catch { return null }
}

// Uncommitted changes get their own build: "<commit>-dirty-<hash of the changes>".
function gitBuildKey(repo) {
  const commit = gitCommit(repo)
  if (!commit) return null
  try {
    const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', maxBuffer: 256 << 20 })
    if (!git('status', '--porcelain').trim()) return commit
    const hash = createHash('sha1').update(git('diff', 'HEAD'))
    for (const file of git('ls-files', '--others', '--exclude-standard').split('\n').filter(Boolean)) {
      hash.update(file)
      try { hash.update(fs.readFileSync(path.join(repo, file))) } catch {}
    }
    return `${commit}-dirty-${hash.digest('hex').slice(0, 8)}`
  } catch { return commit }
}

async function cmdRun() {
  const { values } = parseArgs({
    args: rest, options: {
      ...common,
      url: { type: 'string' }, dist: { type: 'string' }, repo: { type: 'string' },
      browser: { type: 'string', default: 'chromium' }, headed: { type: 'boolean', default: false },
      channel: { type: 'string' }, executable: { type: 'string' }, trace: { type: 'boolean', default: false },
      screenshot: { type: 'boolean', default: false },
    },
  })
  const prep = prepare(values)
  let url = values.url, distDir = values.dist, server = null, commit = values.commit
  if (values.repo) {
    const repo = path.resolve(values.repo)
    commit = commit || gitBuildKey(repo)
    distDir = path.join(root, '.cache', 'dist-' + (commit || 'local'))
    if (!fs.existsSync(path.join(distDir, 'index.html'))) {
      console.error(`[mbperf] building ${repo} with source maps -> ${distDir}`)
      execFileSync('npx', ['vite', 'build', '--sourcemap', '--outDir', distDir, '--emptyOutDir'], { cwd: repo, stdio: ['ignore', 'ignore', 'inherit'] })
    }
  }
  if (!url && distDir) { server = await serveDist(distDir); url = server.url }
  if (!url) { usage(); process.exit(2) }
  try {
    const result = await runBrowser({
      ...prep, url, distDir: distDir ? path.resolve(distDir) : null, commit,
      browser: values.browser, headed: values.headed, channel: values.channel, executable: values.executable,
      label: values.label || `${values.browser}${values.headed ? ' headed' : ''}`,
      trace: values.trace, traceDir: prep.dir, profileDir: prep.dir,
      screenshot: values.screenshot ? path.join(prep.dir, 'board.png') : null,
    })
    save(values, prep, result)
  } finally { if (server) server.close() }
}

async function cmdDesktop() {
  const { values } = parseArgs({
    args: rest, options: {
      ...common,
      app: { type: 'string', default: '/usr/bin/mathboard' },
      driver: { type: 'string', default: 'http://127.0.0.1:4444' },
    },
  })
  const prep = prepare(values)
  const result = await runDesktop({ ...prep, app: values.app, driver: values.driver, label: values.label || 'desktop app', commit: values.commit })
  save(values, prep, result)
}

function cmdHud() {
  const code = 'javascript:' + encodeURIComponent(`(function(){${PROBE_SOURCE};window.__mbperf.hud()})()`)
  const file = path.join(root, 'hud.html')
  fs.writeFileSync(file, `<!doctype html><meta charset="utf-8"><title>mbperf live HUD</title>
<body style="font:16px system-ui;max-width:40em;margin:3em auto;line-height:1.5">
<h1>mbperf live HUD</h1>
<p>Drag this link to your bookmarks toolbar: <a href="${code.replace(/"/g, '&quot;')}" style="padding:4px 10px;background:#335;color:#fff;border-radius:6px;text-decoration:none">mbperf HUD</a></p>
<ol><li>Open MathBoard (web site) and start your lesson as usual.</li>
<li>Click the bookmark. A small box shows frames per second, slow frames, how busy the page is and the pen's event rate, updated every 2 seconds.</li>
<li>Click <b>Save JSON</b> at the end, then run <code>mbperf import ~/Downloads/mbperf-hud-….json</code> to see it in the dashboard.</li></ol>
<p>It only reads timings; it changes nothing on the board and sends nothing anywhere.</p></body>`)
  console.log(file)
}

function cmdImport() {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { out: common.out } })
  fs.mkdirSync(values.out, { recursive: true })
  for (const f of positionals) {
    const data = JSON.parse(fs.readFileSync(f, 'utf8'))
    if (data.kind !== 'mbperf-hud') throw new Error(f + ' is not an mbperf HUD recording')
    const id = path.basename(f, '.json')
    fs.writeFileSync(path.join(values.out, id + '.json'), JSON.stringify({ ...data, id, tool: 'mbperf' }))
    console.error('[mbperf] imported ' + id)
  }
  console.error('[mbperf] dashboard ' + writeReport(values.out))
}

const commands = { run: cmdRun, desktop: cmdDesktop, report: () => console.log(writeReport(parseArgs({ args: rest, options: { out: common.out } }).values.out)), hud: cmdHud, import: cmdImport }
if (!commands[cmd]) { usage(); process.exit(cmd ? 2 : 0) }
await commands[cmd]()
