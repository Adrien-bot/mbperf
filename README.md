# mbperf: MathBoard performance and bottleneck monitor

A standalone toolset that measures how fast MathBoard is and **where the time
goes**, without changing the app. It drives the real board (pen strokes, panning,
zooming, idling) on boards of growing size, records frame rates, main-thread
time, memory and storage, and in Chromium a CPU profile mapped back to the
source files. Everything ends up in one offline dashboard page.

Built on free, open-source packages: [Playwright](https://playwright.dev)
(Apache-2.0) to drive browsers, the Chrome DevTools Protocol for profiles and
traces, [source-map-js](https://github.com/7rulnik/source-map-js) (BSD) to name
minified functions, and [tauri-driver](https://v2.tauri.app/develop/tests/webdriver/)
(MIT/Apache) for the desktop app.

## Install on Ubuntu, step by step

Run these in a terminal. Each step says how to check it worked.

1. **Node.js 20 or newer** (standard packages):

   ```bash
   sudo apt install nodejs npm
   node --version            # must print v20 or higher
   ```

   If your Ubuntu's `nodejs` is older than 20, use the snap instead:
   `sudo snap install node --classic --channel=22`.

2. **Get mbperf and its packages** (installed inside the folder only, nothing global):

   ```bash
   cd ~/Desktop/tutoring        # or wherever you keep projects
   git clone https://github.com/Adrien-bot/mbperf
   cd mbperf
   npm install
   ```

3. **Browsers that Playwright drives**, plus the system libraries they need:

   ```bash
   npx playwright install chromium firefox
   npx playwright install-deps chromium firefox   # asks for your password (uses apt)
   ```

   If `install-deps` says your Ubuntu version isn't supported, skip it and use
   your installed Chrome or Chromium instead: add `--channel chrome` or
   `--executable /usr/bin/chromium` to `run`.

4. **A MathBoard checkout to measure** (only for `run --repo`), next to mbperf:

   ```bash
   cd ~/Desktop/tutoring
   git clone https://github.com/Adrien-bot/mathboard   # skip if you already have it
   cd mathboard && npm ci && cd ../mbperf
   ```

5. **Check it all works** with a short run (about 30 seconds):

   ```bash
   node bin/mbperf.mjs run --repo ../mathboard --sizes 0,100 --strokes 3 --label "smoke test"
   xdg-open results/dashboard.html
   ```

6. **Optional, for the desktop app** (MathBoard .deb installed):

   ```bash
   sudo apt install webkit2gtk-driver cargo   # WebKit's WebDriver + Rust's cargo
   cargo install tauri-driver --locked        # installs to ~/.cargo/bin
   ~/.cargo/bin/tauri-driver &                # leave it running
   node bin/mbperf.mjs desktop --app /usr/bin/mathboard --label "desktop"
   ```

To update later: `cd mbperf && git pull && npm install`.

To remove everything: delete the `mbperf` folder, `~/.cache/ms-playwright`
(the browsers) and, if installed, `~/.cargo/bin/tauri-driver`.

## Use

### 1. Benchmark a build (best: names every slow function)

```bash
node bin/mbperf.mjs run --repo ../mathboard --label "main"
```

`--repo` builds the app with source maps into `.cache/` (your checkout is not
modified), serves it locally, runs every scenario at 0, 400 and 1,500 strokes,
and writes `results/<run>.json` plus `results/dashboard.html`. Takes about two
minutes.

Scenarios (each at every board size):

| Scenario | What it does |
|---|---|
| `draw` | 10 pen strokes, one move per frame |
| `pan`, `zoom` | middle-button pan there and back; wheel zoom in and out |
| `erase` | 4 eraser drags across the ink (cutting strokes), each undone |
| `select` | Select tool: hover over ink, marquee a region, drag it, undo |
| `shapes` | rectangles, ellipses, lines and arrows (R, C, L, A) |
| `text` | text boxes typed with the Text tool |
| `matrix` | 2x2 matrices with every cell typed |
| `formula` | formulas through the Formula dialog |
| `idle` | nothing, to see background work |

Insert scenarios work in an empty part of the board (they pan away from the
ink first). Each tool scenario reports time in event handlers, main-thread
blocked time and frames, and `storageWrites`: saves and how many board objects
those saves wrote to IndexedDB. If the app exposes `window.__MATHBOARD_PERF__`
(the Adrien-bot fork does), its cache counters are saved per board size.

### 2. Benchmark the live site or any URL

```bash
node bin/mbperf.mjs run --url https://mathboard.app/ --label "live site"
```

Uses the site's real files. Function names are less readable unless the site
ships source maps.

### 3. Other browsers and real GPU

```bash
node bin/mbperf.mjs run --repo ../mathboard --browser firefox --label "firefox"
node bin/mbperf.mjs run --repo ../mathboard --headed --label "chromium GPU"
```

Headless Chromium draws the canvas in software, so rendering numbers are worse
than on your screen. `--headed` opens a real window and uses your GPU. Firefox
and WebKit give frame, latency and memory numbers but no CPU profile (that is a
Chromium DevTools feature).

### 4. The desktop app

With `tauri-driver` running (install step 6):

```bash
node bin/mbperf.mjs desktop --app /usr/bin/mathboard --label "desktop 1.18"
```

Runs the same scenarios inside the installed `.deb` app (WebKitGTK), so the
dashboard can put desktop and browser numbers side by side.

### 5. Live HUD during a real lesson

```bash
node bin/mbperf.mjs hud    # writes hud.html
```

Open `hud.html` in Firefox and drag the **mbperf HUD** link to your bookmarks
bar. During a lesson on the MathBoard site, click it: a small box shows frames
per second, late frames, how busy the page is, and your Wacom's real event rate,
every 2 seconds. Press **Save JSON** at the end, then:

```bash
node bin/mbperf.mjs import ~/Downloads/mbperf-hud-*.json
```

The HUD only reads timings. It changes nothing on the board and sends nothing
anywhere.

### 6. Dashboard

Open `results/dashboard.html` in any browser (works offline). Rebuild it any
time with `node bin/mbperf.mjs report`.

- **What stands out**: automatic findings (growth per stroke, pan/zoom frame
  rate, rendering versus JavaScript, the slowest app and Fabric functions).
- **How the cost grows**: per-stroke time, pen handling, pan/zoom fps, late
  frames, memory, stored data and idle CPU against board size. Pick a second run
  in **Compare with** to overlay it (before/after a fix, Firefox versus desktop).
- **Where the main thread's time goes**: JavaScript versus browser rendering
  versus layout for every scenario.
- **Bottlenecks**: per scenario, time by code area (`src/board/persistence`,
  `fabric`, ...) and the top functions with file and line.
- **History**: every run in a table and trend lines, to catch regressions.
- **Live recordings**: imported HUD sessions over time.

For a frame-by-frame look, add `--trace` to `run` and open the
`results/<run>/*.trace.json` files in <https://ui.perfetto.dev> or Chrome
DevTools (Performance tab, "Load profile"). The `.cpuprofile` files open in
DevTools or <https://www.speedscope.app>.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `--sizes` | `0,400,1500` | board sizes (strokes) to measure at |
| `--strokes` | `10` | strokes drawn in real time per size |
| `--points` | `60` | points per stroke (about one second of pen at 60 Hz) |
| `--scenarios` | `draw,pan,zoom,erase,select,shapes,text,matrix,formula,idle` | which scenarios to run |
| `--width --height --dpr` | `1600 900 1` | window size and pixel ratio |
| `--label` | browser name | name in the dashboard |
| `--commit` | from `--repo` | app version shown in the dashboard |
| `--out` | `results` | where runs and the dashboard go |
| `--trace` | off | save Chrome traces per scenario |
| `--screenshot` | off | save the final board as `board.png` |

## What each number means

| Scenario | How it is driven | Main numbers |
| --- | --- | --- |
| load | fresh page | first paint, board ready, JS size, start-up profile |
| draw | handwriting-like strokes, one pen move per animation frame (how browsers deliver pen moves to MathBoard), then waits for autosave to finish | main-thread ms per stroke, handler ms per stroke, input-to-frame latency |
| pan | middle-button drag, one move per frame | fps, late frames (> 25 ms), time in board redraws |
| zoom | 40 wheel steps in and out | fps, late frames |
| idle | 4 s doing nothing | busy % (should be ~0) |

"Main-thread time" is measured with a 10 ms timer: whenever it fires late, the
page was busy. This works in every engine. Chromium runs add exact DevTools
numbers (script, layout, style, rendering) and the CPU profile.

## How it works

`lib/probe.js` is plain browser JavaScript injected into the page (Playwright
init script, WebDriver `execute`, or the bookmarklet). It sends synthetic
pointer and mouse events to the board's canvas (MathBoard does not check
`isTrusted`) and wraps `requestAnimationFrame` to time the board's redraws. The
app's code is never modified. `lib/runner.mjs` and `lib/desktop.mjs` run the
scenarios; `lib/profile.mjs` turns CPU profiles into self/total time per
function and per source folder; `lib/report.mjs` fills `lib/dashboard.html`.

## Limits

- Synthetic pen events skip the operating system and the Wacom driver, so they
  show the app's cost, not driver latency. The HUD covers real pen input.
- Headless rendering is software; use `--headed` for GPU numbers.
- Tool scenarios drive the app the way a user would (keyboard shortcuts, clicks,
  the formula dialog, the matrix cell editor), so a renamed control or changed
  shortcut makes that scenario fail; the failure is recorded in the run's
  `errors` and the other scenarios still run.
