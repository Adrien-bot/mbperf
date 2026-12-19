/*
 * mbperf in-page probe.
 *
 * Plain browser JavaScript with no dependencies, so the same file runs in
 * Chromium, Firefox, WebKit, the Tauri desktop app (WebKitGTK, via WebDriver)
 * and as a bookmarklet during a real lesson. It never touches MathBoard's
 * code: it drives the board with synthetic pointer/mouse/wheel events (the app
 * does not check event.isTrusted) and measures what the browser exposes.
 *
 * Installs window.__mbperf.
 */
(function () {
  if (window.__mbperf && window.__mbperf.version) return

  const now = () => performance.now()
  const nativeRaf = window.requestAnimationFrame.bind(window)
  const raf = () => new Promise((r) => nativeRaf(r))

  // Time the page's own animation-frame callbacks (Fabric renders the board
  // in one). The browser API is wrapped, the app is not touched. Our own
  // frames use nativeRaf so they are not counted.
  const renderLog = { active: false, perFrame: new Map() }
  window.requestAnimationFrame = function (cb) {
    return nativeRaf(function (ts) {
      if (!renderLog.active) return cb(ts)
      const t = now()
      try { return cb(ts) } finally {
        renderLog.perFrame.set(ts, (renderLog.perFrame.get(ts) || 0) + (now() - t))
      }
    })
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  // ---------- small stats helpers ----------
  function quantile(sorted, q) {
    if (!sorted.length) return null
    const i = Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))
    return sorted[i]
  }
  function summary(values) {
    const v = values.filter((x) => Number.isFinite(x)).slice().sort((a, b) => a - b)
    if (!v.length) return { n: 0 }
    const sum = v.reduce((a, b) => a + b, 0)
    return {
      n: v.length,
      mean: round(sum / v.length),
      p50: round(quantile(v, 0.5)),
      p95: round(quantile(v, 0.95)),
      max: round(v[v.length - 1]),
      sum: round(sum),
    }
  }
  function round(x, d = 2) { return x == null ? null : Math.round(x * 10 ** d) / 10 ** d }

  // Seeded PRNG so every run draws the same strokes.
  function rng(seed) {
    let s = seed >>> 0 || 1
    return () => {
      s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0
      return s / 4294967296
    }
  }

  // ---------- storage writes ----------
  // Counts IndexedDB writes and how many board objects they carry (whole
  // documents or chunks), without measuring sizes (that would cost time).
  const writes = { puts: 0, objects: 0, boardPuts: 0 }
  try {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (value, key) {
      try {
        writes.puts++
        if (Array.isArray(value?.document?.objects)) { writes.objects += value.document.objects.length; writes.boardPuts++ }
        else if (Array.isArray(value?.objects)) writes.objects += value.objects.length
        if (value?.document && Array.isArray(value?.chunks)) writes.boardPuts++
      } catch (e) {}
      return put.call(this, value, key)
    }
  } catch (e) {}
  const writesSince = (w0) => ({
    saves: writes.boardPuts - w0.boardPuts,
    puts: writes.puts - w0.puts,
    objectsWritten: writes.objects - w0.objects,
    objectsPerSave: writes.boardPuts > w0.boardPuts ? round((writes.objects - w0.objects) / (writes.boardPuts - w0.boardPuts), 1) : null,
  })

  // ---------- monitor: frames, blocked main thread, long tasks, memory ----------
  class Monitor {
    constructor() { this.reset() }
    reset() {
      this.frames = []          // rAF deltas (ms)
      this.lags = []            // timer lateness samples (ms)
      this.longTasks = []       // durations (ms), Chromium only
      this.running = false
    }
    start() {
      this.reset()
      this.running = true
      this.t0 = now()
      let last = null
      const onFrame = (t) => {
        if (!this.running) return
        if (last != null) this.frames.push(t - last)
        last = t
        nativeRaf(onFrame)
      }
      nativeRaf(onFrame)
      renderLog.perFrame = new Map()
      renderLog.active = true
      // A 10 ms timer: lateness beyond a small tolerance means the main thread
      // was busy. Works in every engine (Firefox has no Long Tasks API).
      const period = 10
      let expected = now() + period
      const tick = () => {
        if (!this.running) return
        const t = now()
        this.lags.push(Math.max(0, t - expected))
        expected = t + period
        this.timer = setTimeout(tick, period)
      }
      this.timer = setTimeout(tick, period)
      if (typeof PerformanceObserver === 'function' &&
          (PerformanceObserver.supportedEntryTypes || []).includes('longtask')) {
        this.po = new PerformanceObserver((list) => {
          for (const e of list.getEntries()) this.longTasks.push(e.duration)
        })
        this.po.observe({ type: 'longtask' })
      }
    }
    stop() {
      this.running = false
      renderLog.active = false
      const render = [...renderLog.perFrame.values()]
      clearTimeout(this.timer)
      if (this.po) { this.po.disconnect(); this.po = null }
      const wall = now() - this.t0
      const blocked = this.lags.filter((x) => x > 4).reduce((a, b) => a + b, 0)
      const f = this.frames
      const budget = 1000 / 60
      return {
        wallMs: round(wall),
        frames: summary(f),
        fps: f.length ? round(1000 / (f.reduce((a, b) => a + b, 0) / f.length), 1) : null,
        // Frames that took longer than 1.5 x the 60 Hz budget.
        slowFrames: f.filter((x) => x > budget * 1.5).length,
        // Time spent in the page's frame callbacks (board redraws), per frame that had any.
        renderMsPerFrame: summary(render),
        renderFrames: render.length,
        slowFramePct: f.length ? round((100 * f.filter((x) => x > budget * 1.5).length) / f.length, 1) : null,
        blockedMs: round(blocked),
        blockedPct: wall ? round((100 * blocked) / wall, 1) : null,
        longTasks: this.longTasks.length ? summary(this.longTasks) : null,
      }
    }
  }

  function memory() {
    const m = performance.memory
    return m ? { usedJSHeapMB: round(m.usedJSHeapSize / 1048576, 1), totalJSHeapMB: round(m.totalJSHeapSize / 1048576, 1) } : null
  }

  // ---------- the board ----------
  function upper() {
    const el = document.querySelector('canvas.upper-canvas')
    if (!el) throw new Error('MathBoard canvas not found (canvas.upper-canvas)')
    return el
  }
  function lower() { return document.querySelector('canvas.lower-canvas') }

  // Area of the screen that is free of toolbars: the middle of the canvas.
  function drawArea() {
    const r = upper().getBoundingClientRect()
    return { x: r.left + r.width * 0.18, y: r.top + r.height * 0.18, w: r.width * 0.64, h: r.height * 0.64 }
  }

  function pressKey(key, code) {
    const opts = { key, code, bubbles: true, cancelable: true }
    const target = document.activeElement && document.activeElement !== document.body ? document.activeElement : document.body
    target.dispatchEvent(new KeyboardEvent('keydown', opts))
    target.dispatchEvent(new KeyboardEvent('keyup', opts))
  }

  async function waitForBoard(timeoutMs = 20000) {
    const t0 = now()
    while (now() - t0 < timeoutMs) {
      if (document.querySelector('canvas.upper-canvas')) { await sleep(300); return true }
      await sleep(100)
    }
    throw new Error('MathBoard did not show a board within ' + timeoutMs + ' ms')
  }

  async function selectPen() {
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur()
    pressKey('Escape', 'Escape')
    pressKey('p', 'KeyP')
    await raf(); await raf()
  }

  let pointerId = 10
  function pe(type, x, y, buttons, extra = {}) {
    return new PointerEvent(type, {
      bubbles: true, cancelable: true, composed: true, view: window,
      clientX: x, clientY: y, screenX: x, screenY: y,
      pointerId, pointerType: 'pen', isPrimary: true,
      button: type === 'pointermove' ? -1 : 0, buttons,
      pressure: buttons ? 0.5 : 0, width: 1, height: 1, ...extra,
    })
  }

  // Browsers send a pointer event and then a compatibility mouse event for a
  // pen. Fabric (as MathBoard configures it) listens to the mouse events;
  // other tools (laser) listen to pointer events. Send both, like a browser.
  function me(type, x, y, buttons) {
    return new MouseEvent(type, {
      bubbles: true, cancelable: true, composed: true, view: window,
      clientX: x, clientY: y, screenX: x, screenY: y, button: 0, buttons,
    })
  }
  function send(el, type, x, y, buttons) {
    el.dispatchEvent(pe('pointer' + type, x, y, buttons))
    el.dispatchEvent(me('mouse' + type, x, y, buttons))
  }

  // Handwriting-like stroke: a wobbly curve with sub-pixel coordinates.
  function strokePoints(rand, area, nPoints) {
    const len = 40 + rand() * 120
    const x0 = area.x + rand() * Math.max(1, area.w - len)
    const y0 = area.y + rand() * area.h
    const amp = 6 + rand() * 18, freq = 1 + rand() * 3, phase = rand() * 6.28
    const pts = []
    for (let i = 0; i < nPoints; i++) {
      const t = i / (nPoints - 1)
      pts.push([x0 + t * len + Math.sin(t * 9 + phase) * 3, y0 + Math.sin(t * 6.28 * freq + phase) * amp + (rand() - 0.5) * 0.8])
    }
    return pts
  }

  /**
   * Draws one stroke. realtime=true sends one move per animation frame, which
   * is how browsers deliver pen moves to MathBoard (it ignores coalesced
   * events), and records input-to-next-frame latency for every move.
   */
  async function drawStroke(pts, realtime) {
    const el = upper()
    pointerId++
    let handlerMs = 0
    const latencies = []
    let t = now()
    send(el, 'down', pts[0][0], pts[0][1], 1)
    handlerMs += now() - t
    for (let i = 1; i < pts.length; i++) {
      t = now()
      send(el, 'move', pts[i][0], pts[i][1], 1)
      handlerMs += now() - t
      if (realtime) {
        await raf()
        latencies.push(now() - t)
      }
    }
    const last = pts[pts.length - 1]
    t = now()
    send(el, 'up', last[0], last[1], 0)
    const upMs = now() - t
    handlerMs += upMs
    return { handlerMs, upMs, latencies }
  }

  // Waits until the main thread has been quiet for quietMs (catches the
  // debounced autosave, live view diff and sync work after a change).
  async function settle(quietMs = 1500, maxMs = 15000) {
    const t0 = now()
    let lastBusy = now()
    let expected = now() + 10
    while (now() - lastBusy < quietMs && now() - t0 < maxMs) {
      await sleep(10)
      const t = now()
      if (t - expected > 8) lastBusy = t
      expected = t + 10
    }
    return round(now() - t0)
  }

  // ---------- scenarios ----------

  /** Adds strokes quickly (no frame pacing) to grow the board. */
  async function fill(count, { seed = 1, points = 60 } = {}) {
    const rand = rng(seed)
    const area = drawArea()
    await selectPen()
    const t0 = now()
    for (let i = 0; i < count; i++) {
      await drawStroke(strokePoints(rand, area, points), false)
      if (i % 20 === 19) await sleep(0)
    }
    const fillMs = now() - t0
    const settleMs = await settle()
    state.strokes += count
    return { added: count, fillMs: round(fillMs), settleMs }
  }

  /** Draws strokes in real time and measures each one. */
  async function draw(count, { seed = 2, points = 60 } = {}) {
    const rand = rng(seed + state.strokes)
    const area = drawArea()
    await selectPen()
    await settle(600)
    const w0 = { ...writes }
    const mon = new Monitor()
    mon.start()
    const handler = [], up = [], latency = []
    for (let i = 0; i < count; i++) {
      const r = await drawStroke(strokePoints(rand, area, points), true)
      handler.push(r.handlerMs); up.push(r.upMs); latency.push(...r.latencies)
      await raf()
    }
    // Include the autosave/live/sync work triggered by these strokes.
    await settle()
    const m = mon.stop()
    state.strokes += count
    return {
      strokes: count,
      pointsPerStroke: points,
      handlerMsPerStroke: summary(handler),
      pointerUpMs: summary(up),
      inputToFrameMs: summary(latency),
      blockedMsPerStroke: round(m.blockedMs / count),
      storageWrites: writesSince(w0),
      monitor: m,
    }
  }

  /** Middle-button pan, one mouse move per frame, there and back. */
  async function pan({ steps = 90, dx = 6, dy = 2 } = {}) {
    const el = upper()
    const r = el.getBoundingClientRect()
    let x = r.left + r.width / 2, y = r.top + r.height / 2
    await settle(600)
    const mon = new Monitor()
    mon.start()
    const handler = []
    const opts = (bt) => ({ bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 1, buttons: bt })
    el.dispatchEvent(new MouseEvent('mousedown', opts(4)))
    for (let i = 0; i < steps * 2; i++) {
      const s = i < steps ? 1 : -1
      x += dx * s; y += dy * s
      const t = now()
      window.dispatchEvent(new MouseEvent('mousemove', { ...opts(4), button: 0 }))
      handler.push(now() - t)
      await raf()
    }
    window.dispatchEvent(new MouseEvent('mouseup', opts(0)))
    await raf(); await raf()
    const m = mon.stop()
    return { moves: steps * 2, handlerMsPerMove: summary(handler), monitor: m }
  }

  /** Wheel zoom in and back out around the centre. */
  async function zoom({ steps = 20 } = {}) {
    const el = upper()
    const r = el.getBoundingClientRect()
    const x = r.left + r.width / 2, y = r.top + r.height / 2
    await settle(600)
    const mon = new Monitor()
    mon.start()
    const handler = []
    for (let i = 0; i < steps * 2; i++) {
      const t = now()
      el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: x, clientY: y, deltaY: i < steps ? -50 : 50, deltaMode: 0 }))
      handler.push(now() - t)
      await raf()
    }
    await raf(); await raf()
    const m = mon.stop()
    return { events: steps * 2, handlerMsPerEvent: summary(handler), monitor: m }
  }

  /** CPU used while doing nothing. */
  async function idle(ms = 5000) {
    await settle(600)
    const mon = new Monitor()
    mon.start()
    await sleep(ms)
    const m = mon.stop()
    return { ms, monitor: m }
  }

  // ---------- other tools ----------

  function pressKeyMod(key, code, mods = {}, target) {
    const opts = { key, code, bubbles: true, cancelable: true, ...mods }
    const el = target || (document.activeElement && document.activeElement !== document.body ? document.activeElement : document.body)
    el.dispatchEvent(new KeyboardEvent('keydown', opts))
    el.dispatchEvent(new KeyboardEvent('keyup', opts))
  }

  async function selectTool(key) {
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur()
    pressKey('Escape', 'Escape')
    await raf()
    pressKey(key, 'Key' + key.toUpperCase())
    await raf(); await raf()
  }

  // Mouse-like pointer (buttons: 1 left, 0 none).
  function mouse(type, x, y, buttons) {
    const el = upper()
    el.dispatchEvent(pe('pointer' + type, x, y, buttons, { pointerType: 'mouse', pressure: buttons ? 0.5 : 0 }))
    el.dispatchEvent(me('mouse' + type, x, y, buttons))
  }

  async function click(x, y) {
    pointerId++
    mouse('down', x, y, 1)
    await raf()
    mouse('up', x, y, 0)
    upper().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 0 }))
  }

  /** Drags in `steps` moves, one per frame. Returns the time spent in the handlers. */
  async function drag(x1, y1, x2, y2, steps = 20) {
    pointerId++
    let handler = 0
    let t = now()
    mouse('down', x1, y1, 1)
    handler += now() - t
    for (let i = 1; i <= steps; i++) {
      const k = i / steps
      t = now()
      mouse('move', x1 + (x2 - x1) * k, y1 + (y2 - y1) * k, 1)
      handler += now() - t
      await raf()
    }
    t = now()
    mouse('up', x2, y2, 0)
    handler += now() - t
    return handler
  }

  function setValue(el, value) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value)
    el.dispatchEvent(new InputEvent('input', { bubbles: true, data: value, inputType: 'insertText' }))
  }

  async function waitFor(fn, what, timeoutMs = 8000) {
    const t0 = now()
    while (now() - t0 < timeoutMs) {
      const v = fn()
      if (v) return v
      await sleep(16)
    }
    throw new Error('mbperf: ' + what + ' did not appear within ' + timeoutMs + ' ms')
  }

  const visible = (el) => el && el.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden'
  function byLabel(text) {
    for (const el of document.querySelectorAll('[aria-label]')) if (el.getAttribute('aria-label') === text && visible(el)) return el
    for (const label of document.querySelectorAll('label')) {
      if (!label.textContent.trim().startsWith(text)) continue
      const el = label.htmlFor ? document.getElementById(label.htmlFor) : label.querySelector('input,textarea')
      if (visible(el)) return el
    }
    return null
  }
  function button(name) {
    for (const el of document.querySelectorAll('button')) {
      if ((el.getAttribute('aria-label') === name || el.textContent.trim() === name) && visible(el) && !el.disabled) return el
    }
    return null
  }

  // Spots on a grid over the draw area, so inserted objects never overlap
  // (insert tools ignore clicks that land on an existing object).
  function spot(i, area, w = 200, h = 120) {
    const cols = Math.max(1, Math.floor(area.w / w))
    return [area.x + 20 + (i % cols) * w, area.y + 20 + (Math.floor(i / cols) % Math.max(1, Math.floor(area.h / h))) * h]
  }

  // Middle-button pan by (dx, dy) screen pixels.
  async function panBy(dx, dy, steps = 8) {
    const el = upper()
    const r = el.getBoundingClientRect()
    let x = r.left + r.width / 2, y = r.top + r.height / 2
    const opts = (bt) => ({ bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 1, buttons: bt })
    el.dispatchEvent(new MouseEvent('mousedown', opts(4)))
    for (let i = 0; i < steps; i++) {
      x += dx / steps; y += dy / steps
      window.dispatchEvent(new MouseEvent('mousemove', { ...opts(4), button: 0 }))
      await raf()
    }
    window.dispatchEvent(new MouseEvent('mouseup', opts(0)))
    await raf()
  }

  // Insert scenarios work in an empty part of the board (like moving on to
  // fresh space during a lesson): each one gets its own screen below the ink.
  let freshAreas = 0
  async function inFreshArea(fn) {
    const h = upper().getBoundingClientRect().height
    const dy = -(++freshAreas) * h * 1.2
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur()
    pressKey('Escape', 'Escape')
    await panBy(0, dy)
    try { return await fn() } finally {
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur()
      pressKey('Escape', 'Escape')
      await panBy(0, -dy)
    }
  }

  /**
   * Runs `count` operations of one tool and measures them like draw():
   * time in event handlers, main-thread blocked time and frames, including
   * the autosave work that follows.
   */
  async function measureOps(count, op) {
    await settle(600)
    const w0 = { ...writes }
    const mon = new Monitor()
    mon.start()
    const handler = [], wall = []
    for (let i = 0; i < count; i++) {
      const t0 = now()
      const h = await op(i)
      wall.push(now() - t0)
      if (typeof h === 'number') handler.push(h)
      await raf()
    }
    await settle()
    const m = mon.stop()
    return { ops: count, handlerMsPerOp: summary(handler), wallMsPerOp: summary(wall), blockedMsPerOp: round(m.blockedMs / count), storageWrites: writesSince(w0), monitor: m }
  }

  /** Rectangles, ellipses, lines and arrows drawn with the Shapes tool. */
  async function shapes(count = 8, { seed = 3 } = {}) {
    const rand = rng(seed + state.objects)
    const area = drawArea()
    const keys = ['r', 'c', 'l', 'a']
    const r = await inFreshArea(() => measureOps(count, async (i) => {
      await selectTool(keys[i % keys.length])
      const [x, y] = spot(i, area)
      return drag(x, y, x + 60 + rand() * 60, y + 40 + rand() * 40, 16)
    }))
    state.objects += count
    return r
  }

  /** Text boxes typed with the Text tool. */
  async function text(count = 4, { seed = 4 } = {}) {
    const area = drawArea()
    const r = await inFreshArea(() => measureOps(count, async (i) => {
      await selectTool('t')
      const [x, y] = spot(i, area)
      const t = now()
      await click(x, y)
      const box = await waitFor(() => { const a = document.activeElement; return a && a.tagName === 'TEXTAREA' ? a : null }, 'text box')
      setValue(box, 'Let x = ' + (i + 1))
      await raf()
      pressKeyMod('Escape', 'Escape', {}, box)
      return now() - t
    }))
    state.objects += count
    return r
  }

  /** 2x2 matrices inserted with the Matrix tool, every cell typed. */
  async function matrix(count = 3, { seed = 5 } = {}) {
    const area = drawArea()
    const r = await inFreshArea(() => measureOps(count, async (i) => {
      await selectTool('m')
      const [x, y] = spot(i, area)
      const t = now()
      await click(x, y)
      const cell = await waitFor(() => byLabel('Matrix cell'), 'matrix cell editor')
      const values = ['1', 'a', 'x^2', '0']
      for (let k = 0; k < values.length; k++) {
        setValue(cell, values[k])
        pressKeyMod(k < 3 ? 'Tab' : 'Enter', k < 3 ? 'Tab' : 'Enter', {}, cell)
        await raf()
      }
      await waitFor(() => !visible(cell), 'matrix editor to close')
      return now() - t
    }))
    state.objects += count
    return r
  }

  /** Formulas inserted through the Formula tool dialog. */
  async function formula(count = 3, { seed = 6 } = {}) {
    const area = drawArea()
    const latex = ['x^2+\\frac{1}{2}', '\\int_0^1 f(x)\\,dx', '\\sum_{k=1}^n k^2']
    const r = await inFreshArea(() => measureOps(count, async (i) => {
      await selectTool('f')
      const [x, y] = spot(i, area)
      const t = now()
      await click(x, y)
      const input = await waitFor(() => byLabel('LaTeX Formula:'), 'formula dialog')
      setValue(input, latex[i % latex.length])
      await raf()
      const insert = await waitFor(() => button('Insert'), 'Insert button')
      insert.click()
      await waitFor(() => !visible(input), 'formula dialog to close')
      return now() - t
    }))
    state.objects += count
    return r
  }

  /** Eraser drags across the ink (cuts pen strokes), each undone afterwards. */
  async function erase(count = 4, { moves = 40 } = {}) {
    const area = drawArea()
    const undo = []
    const moveMs = []
    const r = await measureOps(count, async (i) => {
      await selectTool('e')
      const y = area.y + area.h * (0.2 + 0.6 * (i / Math.max(1, count - 1)))
      const h = await drag(area.x, y, area.x + area.w, y + area.h * 0.1, moves)
      moveMs.push(h / (moves + 2))
      await raf()
      const t = now()
      pressKeyMod('z', 'KeyZ', { ctrlKey: true })
      await raf()
      undo.push(now() - t)
      return h
    })
    return { ...r, handlerMsPerMove: summary(moveMs), undoMs: summary(undo) }
  }

  /** Select tool: hover over ink, marquee-select a region, move it, undo. */
  async function select({ hoverMoves = 120 } = {}) {
    const area = drawArea()
    const r = upper().getBoundingClientRect()
    await selectTool('v')
    await settle(600)
    const mon = new Monitor()
    mon.start()
    // Hover: Fabric looks for the object under the pointer on every move.
    const hover = []
    for (let i = 0; i < hoverMoves; i++) {
      const k = i / hoverMoves
      const t = now()
      mouse('move', area.x + area.w * k, area.y + area.h * (0.5 + 0.4 * Math.sin(k * 12)), 0)
      hover.push(now() - t)
      await raf()
    }
    // Marquee from the empty margin over the top-left part of the ink.
    const x0 = r.left + r.width * 0.12, y0 = r.top + r.height * 0.12
    let t = now()
    const marqueeHandler = await drag(x0, y0, area.x + area.w * 0.45, area.y + area.h * 0.45, 20)
    await raf()
    const marqueeMs = now() - t
    // Drag the selection by its middle.
    const cx = (x0 + area.x + area.w * 0.45) / 2, cy = (y0 + area.y + area.h * 0.45) / 2
    t = now()
    const moveHandler = await drag(cx, cy, cx + 80, cy + 40, 30)
    await raf()
    const moveMs = now() - t
    t = now()
    pressKeyMod('z', 'KeyZ', { ctrlKey: true })
    await raf()
    const undoMs = now() - t
    pressKey('Escape', 'Escape')
    await settle()
    const m = mon.stop()
    return {
      hoverMsPerMove: summary(hover),
      marqueeHandlerMs: round(marqueeHandler), marqueeMs: round(marqueeMs),
      moveHandlerMsPerFrame: round(moveHandler / 32), moveMs: round(moveMs),
      undoMs: round(undoMs),
      monitor: m,
    }
  }

  /** Load metrics from Navigation and Resource Timing. */
  function load() {
    const nav = performance.getEntriesByType('navigation')[0]
    const paints = Object.fromEntries(performance.getEntriesByType('paint').map((p) => [p.name, round(p.startTime)]))
    const res = performance.getEntriesByType('resource')
    const byType = {}
    for (const r of res) {
      const k = r.initiatorType || 'other'
      byType[k] = byType[k] || { count: 0, transferKB: 0, decodedKB: 0 }
      byType[k].count++
      byType[k].transferKB = round(byType[k].transferKB + (r.transferSize || 0) / 1024, 1)
      byType[k].decodedKB = round(byType[k].decodedKB + (r.decodedBodySize || 0) / 1024, 1)
    }
    const biggest = res
      .map((r) => ({ name: r.name.replace(location.origin, ''), decodedKB: round((r.decodedBodySize || 0) / 1024, 1), ms: round(r.duration) }))
      .sort((a, b) => b.decodedKB - a.decodedKB).slice(0, 8)
    return {
      domContentLoadedMs: nav ? round(nav.domContentLoadedEventEnd) : null,
      loadMs: nav ? round(nav.loadEventEnd) : null,
      firstPaintMs: paints['first-paint'] ?? null,
      firstContentfulPaintMs: paints['first-contentful-paint'] ?? null,
      resources: byType,
      biggest,
    }
  }

  /** Share of canvas pixels with ink: sanity check that strokes landed. */
  function inkPixels() {
    const c = lower()
    if (!c) return null
    try {
      const ctx = c.getContext('2d')
      const d = ctx.getImageData(0, 0, c.width, c.height).data
      let ink = 0
      for (let i = 0; i < d.length; i += 16) if (d[i + 3] > 0 && (d[i] < 200 || d[i + 1] < 200 || d[i + 2] < 200)) ink++
      return round((100 * ink) / (d.length / 16), 2)
    } catch (e) { return null }
  }

  /** Size of what the app saved locally (localStorage + IndexedDB estimate). */
  async function storage() {
    let ls = 0
    try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); ls += k.length + (localStorage.getItem(k) || '').length } } catch (e) {}
    let est = null
    try { if (navigator.storage && navigator.storage.estimate) est = await navigator.storage.estimate() } catch (e) {}
    return { localStorageKB: round((ls * 2) / 1024, 1), originUsageKB: est ? round(est.usage / 1024, 1) : null }
  }

  const state = { strokes: 0, objects: 0 }

  // ---------- live HUD for real lessons (bookmarklet) ----------
  function hud() {
    if (document.getElementById('mbperf-hud')) return
    const box = document.createElement('div')
    box.id = 'mbperf-hud'
    box.style.cssText = 'position:fixed;right:8px;bottom:8px;z-index:2147483647;font:12px/1.4 ui-monospace,monospace;' +
      'background:rgba(20,20,24,.88);color:#eee;padding:8px 10px;border-radius:8px;min-width:210px;pointer-events:auto'
    box.innerHTML = '<b>mbperf</b> <span id="mbperf-hud-rec"></span><pre id="mbperf-hud-txt" style="margin:4px 0"></pre>' +
      '<button id="mbperf-hud-save">Save JSON</button> <button id="mbperf-hud-close">Close</button>'
    document.body.appendChild(box)
    const txt = box.querySelector('#mbperf-hud-txt')
    const samples = []
    let mon = new Monitor()
    mon.start()
    // Count real pen moves to report the pen's event rate.
    let moves = 0, coalesced = 0
    const onMove = (e) => { if (e.buttons) { moves++; coalesced += e.getCoalescedEvents ? e.getCoalescedEvents().length : 1 } }
    window.addEventListener('pointermove', onMove, true)
    const iv = setInterval(() => {
      const m = mon.stop()
      const s = { t: new Date().toISOString(), ...m, penMovesPerSec: moves / 2, penSamplesPerSec: coalesced / 2, memory: memory(), canvasObjectsHint: null }
      moves = 0; coalesced = 0
      samples.push(s)
      txt.textContent =
        `fps        ${s.fps ?? '-'}\n` +
        `slow frames ${s.slowFramePct ?? '-'} %\n` +
        `busy       ${s.blockedPct ?? '-'} %\n` +
        `worst frame ${s.frames.max ?? '-'} ms\n` +
        `pen moves  ${s.penMovesPerSec}/s (${s.penSamplesPerSec} samples)\n` +
        (s.memory ? `JS heap    ${s.memory.usedJSHeapMB} MB\n` : '') +
        `samples    ${samples.length}`
      mon = new Monitor(); mon.start()
    }, 2000)
    box.querySelector('#mbperf-hud-save').onclick = () => {
      const blob = new Blob([JSON.stringify({ kind: 'mbperf-hud', userAgent: navigator.userAgent, url: location.href.split('#')[0], samples }, null, 1)], { type: 'application/json' })
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = 'mbperf-hud-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json'
      a.click()
    }
    box.querySelector('#mbperf-hud-close').onclick = () => {
      clearInterval(iv); mon.stop(); window.removeEventListener('pointermove', onMove, true); box.remove()
    }
  }

  window.__mbperf = {
    version: 1,
    waitForBoard, selectPen, fill, draw, pan, zoom, idle, shapes, text, matrix, formula, erase, select, load, inkPixels, storage, memory, settle, hud, state,
  }
})()
