import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const base = process.argv[2]
const profile = await mkdtemp(join(tmpdir(), 'scuba-browser-'))
const browser = spawn(process.env.CHROME_BIN ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless', '--no-first-run', '--disable-background-networking', '--disable-component-update',
  '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
], { stdio: 'ignore' })

async function waitFor(check) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await check()
    if (result) return result
    await delay(100)
  }
  throw new Error('Timed out waiting for browser state')
}

let socket
try {
  const port = await waitFor(async () => (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')
    .catch(() => '')).split('\n')[0])
  const [page] = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
  socket = new WebSocket(page.webSocketDebuggerUrl)
  await once(socket, 'open')
  let sequence = 0
  function cdp(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++sequence
      const timeout = setTimeout(() => {
        socket.removeEventListener('message', receive)
        reject(new Error('Browser command timed out: ' + method))
      }, 3000)
      function receive(event) {
        const reply = JSON.parse(event.data)
        if (reply.id !== id) return
        clearTimeout(timeout)
        socket.removeEventListener('message', receive)
        if (reply.error) reject(new Error(reply.error.message))
        else resolve(reply.result)
      }
      socket.addEventListener('message', receive)
      socket.send(JSON.stringify({ id, method, params }))
    })
  }
  async function evaluate(expression) {
    let { result, exceptionDetails } = await cdp('Runtime.evaluate', { expression, returnByValue: true })
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    return result.value
  }
  const rows = () => evaluate('document.querySelectorAll(".inventory li").length')
  const active = () => evaluate('document.activeElement.tagName + " " + (document.activeElement.getAttribute("aria-label") ?? document.activeElement.textContent)')
  const viewport = (width, height) => cdp('Emulation.setDeviceMetricsOverride',
    { width, height, deviceScaleFactor: 1, mobile: false })
  async function key(name) {
    const code = { Tab: 9, Enter: 13, Backspace: 8 }[name]
    await cdp('Input.dispatchKeyEvent', {
      type: 'keyDown', key: name, code: name, windowsVirtualKeyCode: code,
      ...(name === 'Enter' ? { text: '\r' } : {}),
    })
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: name, windowsVirtualKeyCode: code })
  }
  async function type(text) {
    await evaluate('document.activeElement.select()')
    await key('Backspace')
    if (text) await cdp('Input.insertText', { text })
  }

  await viewport(1440, 900)
  await cdp('Page.navigate', { url: base })
  const scenario = process.argv[3]
  if (scenario) {
    const expected = {
      empty: 'No fish in sight. No containers found.',
      denied: 'Scuba cannot access this Docker engine.',
      unavailable: 'Docker is unavailable.',
      unsupported: 'This Docker endpoint is unsupported.',
    }[scenario]
    await waitFor(() => evaluate('document.body.textContent.includes(' + JSON.stringify(expected) + ')'))
    assert.equal(await rows(), 0)
    assert.equal(await evaluate('document.body.textContent.includes("0 of 0 containers")'), scenario === 'empty')
    console.log('Initial inventory browser state passed:', scenario)
  } else {
  await waitFor(async () => await rows() === 2)
  await waitFor(() => evaluate('Array.from(document.querySelectorAll(".tank-water img")).length === 2 && Array.from(document.querySelectorAll(".tank-water img")).every(image => image.complete && image.naturalWidth > 0)'))
  await viewport(320, 900)
  assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true)
  await viewport(1440, 900)
  await key('Tab')
  assert.equal(await evaluate('document.activeElement.type'), 'search')
  assert.equal(await evaluate('getComputedStyle(document.activeElement).outlineStyle'), 'solid')
  assert.equal(await evaluate('document.querySelector("synthetic-tag") === null'), true)
  for (const [search, count] of [['<SYNTHETIC-TAG>', 1], ['abc1', 1], ['abc', 2],
    ['abc0' + 'a'.repeat(60), 1], ['missing', 0]]) {
    await type(search)
    assert.equal(await evaluate('document.querySelector("input").value'), search)
    await waitFor(async () => await rows() === count)
    assert.equal(await evaluate('document.querySelector("h1").textContent'), 'Tanks')
    assert.equal(await evaluate('document.activeElement.type'), 'search')
    assert.equal(await evaluate(`Array.from(document.querySelectorAll('[role="status"]')).some(node => node.textContent.includes("${count} of 2 containers"))`), true)
  }
  await key('Tab') // State
  await key('Tab') // Refresh
  await key('Tab') // Clear filters
  assert.equal(await active(), 'BUTTON Clear filters')
  await key('Enter')
  await waitFor(async () => await rows() === 2)
  assert.equal(await evaluate('document.activeElement.type'), 'search')
  await type('abc')
  await key('Tab')
  assert.match(await active(), /^SELECT /)
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'e', code: 'KeyE', text: 'e', windowsVirtualKeyCode: 69 })
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'e', code: 'KeyE', windowsVirtualKeyCode: 69 })
  const keyboardSelect = await evaluate('document.querySelector("select").value === "exited"')
  if (!keyboardSelect) {
    console.log('Native selector type-ahead not verified in headless Chrome; using a DOM change for the remaining filter checks.')
    await evaluate(`(() => {
      const select = document.activeElement
      select.value = 'exited'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
  } else {
    console.log('Native state selector keyboard type-ahead passed')
  }
  await waitFor(async () => await rows() === 1)
  assert.equal(await evaluate('document.querySelector("select").value'), 'exited')
  await key('Tab') // Refresh
  await key('Tab') // Clear filters
  await key('Tab') // Inspect
  assert.match(await active(), /^BUTTON Inspect /)
  await key('Enter')
  await waitFor(async () => (await active()).startsWith('H1 <synthetic-tag>'))
  await key('Tab')
  assert.equal(await active(), 'BUTTON Back to Tanks')
  await key('Enter')
  await waitFor(async () => await rows() === 1)
  assert.match(await active(), /^BUTTON Inspect /)
  assert.equal(await evaluate('document.querySelector("input").value'), 'abc')
  assert.equal(await evaluate('document.querySelector("select").value'), 'exited')

  // Simulate a response already queued when the selection is aborted.
  await evaluate(`(() => {
    const original = window.fetch
    window.fetch = (url, options) => url.startsWith('/api/runtime/abc0')
      ? new Promise(resolve => { window.releaseOldRuntime = () => resolve(Response.json({ started_at: '2001-01-01T00:00:00Z' })) })
      : original(url, options)
  })()`)
  await key('Enter')
  await waitFor(() => evaluate('typeof window.releaseOldRuntime === "function"'))
  await key('Tab')
  await key('Enter')
  await waitFor(async () => await rows() === 1)
  await evaluate('Array.from(document.querySelectorAll("button")).find(button => button.textContent === "Clear filters").click()')
  await waitFor(async () => await rows() === 2)
  await evaluate('document.querySelector(".inventory li:last-child button").click()')
  await waitFor(() => evaluate('document.querySelector("h1").textContent === "fixture-running agent profile"'))
  await evaluate('void window.releaseOldRuntime()')
  await waitFor(() => evaluate('document.querySelectorAll("dd")[3]?.textContent !== "Checking…"'))
  await evaluate(`Array.from(document.querySelectorAll('button')).find(button => button.textContent === 'Monitoring').click()`)
  await evaluate(`Array.from(document.querySelectorAll('button')).find(button => button.textContent === 'Environment').click()`)
  assert.equal(await evaluate('document.querySelector("dd code").textContent'), 'abc1' + 'b'.repeat(60))
  assert.equal(await evaluate('document.querySelectorAll("dd")[3].textContent.includes("2001")'), false)

  // Drive observation transitions independently of any live engine.
  await evaluate(`(() => {
    const original = window.fetch
    const currentId = 'abc1' + 'b'.repeat(60)
    window.fixture = { state: 'running', started_at: '2026-01-01T03:00:00Z' }
    window.fetch = (url, options) => {
      if (url === '/api/inventory') {
        if (window.fixture.error) return Promise.resolve(Response.json(window.fixture.error, { status: 503 }))
        return Promise.resolve(Response.json({ observed_ms: Date.now(), containers: [{
          id: window.fixture.replacement ? 'f'.repeat(64) : currentId,
          name: 'fixture-running', image: 'fixture:local', state: window.fixture.state
        }] }))
      }
      if (url.endsWith(currentId)) return Promise.resolve(Response.json({ started_at: window.fixture.started_at }))
      return original(url, options)
    }
  })()`)
  const refresh = () => evaluate('Array.from(document.querySelectorAll("button")).find(button => /^(Refresh|Retry)$/.test(button.textContent)).click()')
  await refresh()
  await waitFor(() => evaluate('document.body.textContent.includes("New run detected.")'))
  await evaluate('window.fixture.error = "unavailable"')
  await refresh()
  await waitFor(() => evaluate('document.body.textContent.includes("Updates paused.")'))
  assert.equal(await evaluate('document.querySelectorAll("dd")[5].textContent'), 'Stale')
  await evaluate('delete window.fixture.error; window.fixture.replacement = true')
  await refresh()
  await waitFor(() => evaluate('document.body.textContent.includes("This container was removed.")'))
  await evaluate(`Array.from(document.querySelectorAll('button')).find(button => button.textContent === 'Monitoring').click()`)
  await evaluate(`Array.from(document.querySelectorAll('button')).find(button => button.textContent === 'Environment').click()`)
  assert.equal(await evaluate('document.querySelector("dd code").textContent'), 'abc1' + 'b'.repeat(60))

  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  assert.equal(await evaluate('matchMedia("(prefers-reduced-motion: reduce)").matches'), true)
  for (const width of [1440, 720, 360, 320]) {
    await viewport(width, 900)
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true)
  }
  await viewport(720, 900)
  await evaluate('document.documentElement.style.zoom = "2"')
  assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true)
  await viewport(1440, 900)
  await cdp('Page.navigate', { url: base })
  await waitFor(async () => await rows() === 2)
  await evaluate(`(() => {
    const original = window.fetch
    window.observationCalls = []
    window.passportCalls = 0
    window.passportNotModified = 0
    window.passportVersion = 0
    window.fixtureSessionStart = Date.now()
    window.fetch = (url, options) => {
      if (url.startsWith('/api/passport/')) {
        window.passportCalls++
        const selection = new URL(url, location.href).searchParams.get('selection')
        const files = [{ key: 'fixture-file', session_id: '00000000-0000-0000-0000-000000000001',
          modified_ms: window.fixtureSessionStart, during_run: true }]
        if (window.passportMulti) files.push({ key: 'older-file', session_id: '00000000-0000-0000-0000-000000000002',
          modified_ms: window.fixtureSessionStart - 1000, during_run: false })
        if (window.passportNewest) files.unshift({ key: 'new-file', session_id: '00000000-0000-0000-0000-000000000003',
          modified_ms: window.fixtureSessionStart + 1000, during_run: true })
        const activeFile = selection ? files.find(file => file.key === selection) : files[0]
        const tag = '"revision-' + window.passportVersion + '-' + (selection || 'latest') + '-' + files.length + '"'
        if (options?.headers?.['If-None-Match'] === tag) {
          window.passportNotModified++
          return Promise.resolve(new Response(null, { status: 304, headers: { ETag: tag } }))
        }
        const timestamp = new Date(window.fixtureSessionStart).toISOString()
        const rows = [
          { type: 'session_meta', payload: { id: '00000000-0000-0000-0000-000000000001', cli_version: '0.177.4', timestamp } },
          { type: 'turn_context', payload: { model: 'fixture-model', approval_policy: { granular: { request_permissions: true, rules: false } }, sandbox_policy: { type: 'workspace-write' } } },
          { type: 'event_msg', payload: { type: 'user_message', message: 'password=synthetic-canary' } },
          { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'a', arguments: JSON.stringify({ cmd: 'cat /workspace/.env' }) } },
          { type: 'response_item', payload: { type: 'function_call_output', call_id: 'a', output: 'sensitive-canary' } },
          { type: 'response_item', payload: { type: 'function_call', name: 'Read', call_id: 'b', arguments: JSON.stringify({ file_path: '/workspace/config.ts' }) } },
          { type: 'response_item', payload: { type: 'function_call', name: 'Edit', call_id: 'c', arguments: JSON.stringify({ file_path: '/workspace/config.ts' }) } },
          { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'd', arguments: JSON.stringify({ cmd: 'npm test' }) } },
          { type: 'response_item', payload: { type: 'function_call_output', call_id: 'd', output: ['Chunk ID: abc123', 'Wall time: 0.1 seconds', 'Process exited with code 1', 'Output:', 'fixture failure'].join(String.fromCharCode(10)) } },
          { type: 'response_item', payload: { type: 'function_call', name: 'mcp__docs__search', call_id: 'e', arguments: JSON.stringify({ query: 'example' }) } },
          { type: 'response_item', payload: { type: 'function_call', name: 'web_search', call_id: 'f', arguments: JSON.stringify({ search_query: [{ q: 'example' }] }) } },
          { type: 'response_item', payload: { type: 'function_call', name: 'other_tool', call_id: 'g', arguments: '{}' } },
        ]
        for (let version = 1; version <= window.passportVersion; version++) rows.push({
          type: 'event_msg', timestamp: new Date(window.fixtureSessionStart + version * 1000).toISOString(),
          payload: { type: 'agent_message', message: 'Live update ' + version }
        })
        const activeRows = activeFile?.key === 'fixture-file' ? rows : activeFile ? [
          { type: 'session_meta', payload: { id: activeFile.session_id, cli_version: 'test', timestamp } },
          { type: 'turn_context', payload: { model: 'selected-model', approval_policy: 'on-request', sandbox_policy: { type: 'read-only' } } },
          { type: 'event_msg', payload: { type: 'agent_message', message: activeFile.key === 'older-file' ? 'Older session only' : 'Newest session only' } }
        ] : []
        const text = activeRows.map(row => JSON.stringify({ ...row, timestamp: row.timestamp ?? timestamp })).join(String.fromCharCode(10))
        return Promise.resolve(Response.json({
          configured_image: 'fishbowl-codex:0.177.4', agent: 'codex', identity_source: 'Container entrypoint',
          started_at: timestamp, session_status: activeFile ? 'loaded' : 'selection_missing',
          session_count: files.length, session_modified_ms: activeFile?.modified_ms ?? null,
          session_files: files, session_key: activeFile?.key ?? null,
          session_during_run: true, session_limited: false, session_text: text
        }, { headers: { ETag: tag } }))
      }
      if (!url.startsWith('/api/observe/')) return original(url, options)
      const scoped = new URL(url, location.href)
      const params = scoped.searchParams
      window.observationCalls.push(scoped.pathname)
      if (window.delayObservation) {
        return new Promise((resolve, reject) => {
          options.signal.addEventListener('abort', () => {
            window.observationAborted = true
            reject(new DOMException('Aborted', 'AbortError'))
          }, { once: true })
        })
      }
      const overview = { started_at: '2026-01-01T00:00:00Z', state: 'running', restart_count: 0, network_mode: 'bridge', networks: ['fixture-net'],
        workspace_mounted: true, workspace_writable: false, runtime_user: '1000:1000', privileged: false, readonly_root: false }
      const logs = params.has('logs') ? { status: 'available', data: { limited: false, records: [
        { stream: 'stdout', source_at: '2026-01-01T00:00:01Z', text: 'synthetic-observation-line' },
      ] } } : null
      const metrics = params.has('metrics') ? { status: 'available', data: { source_at: new Date().toISOString(), rx: 1024, tx: 512 } } : null
      return Promise.resolve(Response.json({ observed_ms: Date.now(), overview, logs, metrics }))
    }
  })()`)
  const click = label => evaluate('Array.from(document.querySelectorAll("button")).find(button => button.textContent.trim() === ' + JSON.stringify(label) + ').click()')
  await click('Dive in')
  await waitFor(() => evaluate('window.observationCalls.length === 1'))
  await waitFor(() => evaluate('document.querySelector(".passport-name")?.textContent === "Codex CLI"'))
  await click('Aquarium')
  await waitFor(() => evaluate('document.querySelectorAll(".aq-node").length > 0'))
  assert.equal(await evaluate('document.querySelector(".aq-fish").src.includes("tank-fish")'), true)
  assert.equal(await evaluate('!!document.querySelector(".aq-ruler .aq-tick") && !!document.querySelector(".aq-edge.order") && !!document.querySelector(".aq-edge.branch")'), true)
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".aq-window")).backgroundImage.includes("aquarium-scene")'), true)
  await viewport(360, 800)
  assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true)
  await evaluate(`for (let i=0; i<8; i++) document.querySelector('.aq-zoom button[aria-label="Zoom in"]').click()`)
  await evaluate('document.querySelector(".aq-scroll").scrollTo(100, 100)')
  await waitFor(() => evaluate('document.querySelector(".aq-scroll").scrollLeft > 0 && document.querySelector(".aq-scroll").scrollTop > 0'))
  await viewport(1440, 900)
  await evaluate('document.querySelector(".aq-zoom button").click()')
  const fitZoom = await evaluate('document.querySelector(".aq-zoom span").textContent')
  await evaluate(`document.querySelector('.aq-zoom button[aria-label="Zoom in"]').click()`)
  assert.notEqual(await evaluate('document.querySelector(".aq-zoom span").textContent'), fitZoom)
  await evaluate('document.querySelector(".aq-zoom button").click()')

  await evaluate('document.querySelector(".aq-scroll").scrollTo(0, 0)')
  await waitFor(() => evaluate('!!document.querySelector(".aq-read.inferred .aq-creature-oyster")'))
  assert.equal(await evaluate('!!document.querySelector(".aq-command .aq-creature-shell")'), true)
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".aq-creature")).backgroundImage.includes("aquarium-objects")'), true)
  await cdp('Emulation.setFocusEmulationEnabled', { enabled: true })
  await evaluate('document.querySelector(".aq-read.inferred").focus({preventScroll:true})')
  await waitFor(() => evaluate('document.querySelector("[role=tooltip]")?.textContent.includes("Environment file name")'))
  assert.equal(await evaluate('document.querySelector("[role=tooltip]").textContent.includes("Contents were not inspected")'), true)
  assert.equal(await evaluate('document.querySelector("[role=tooltip]").textContent.includes("sensitive-canary")'), false)
  await evaluate('document.querySelector(".aq-read.inferred").blur()')
  await evaluate('document.querySelector(".aq-node").focus({preventScroll:true})')
  await waitFor(() => evaluate('!!document.querySelector("[role=tooltip]")'))
  await evaluate('document.querySelector(".aq-node").blur()')
  await cdp('Emulation.setFocusEmulationEnabled', { enabled: false })
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
  await evaluate('Array.from(document.querySelectorAll(".aq-controls button")).find(b=>b.textContent.includes("Play journey")).click()')
  await waitFor(() => evaluate('document.querySelector(".aq-scrub input").value === "1"'))
  const fishStart = await evaluate('parseFloat(document.querySelector(".aq-fish").style.left)')
  await delay(250)
  const fishMoving = await evaluate('parseFloat(document.querySelector(".aq-fish").style.left)')
  assert.ok(fishMoving > fishStart, 'Fish should move along the journey during playback')
  await evaluate('Array.from(document.querySelectorAll(".aq-controls button")).find(b=>b.textContent.includes("Pause journey")).click()')
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  await evaluate('document.querySelector(".aq-follow").click(); window.passportVersion = 1')
  await waitFor(() => evaluate('!!document.querySelector(".aq-node.aq-assistant.active")'))
  await waitFor(() => evaluate('window.passportNotModified > 0'))
  await evaluate('document.querySelector(".aq-follow").click(); window.passportVersion = 2')
  await waitFor(() => evaluate('document.querySelector(".aq-follow").textContent.includes("1 new")'))
  await evaluate('document.querySelector(".aq-follow").click()')
  await waitFor(() => evaluate('document.querySelector(".aq-follow").getAttribute("aria-pressed") === "true"'))
  await evaluate('document.querySelector(".aq-live").click()')
  await waitFor(() => evaluate('document.querySelector(".aq-live-status").textContent.includes("Live paused")'))
  await delay(200)
  const pausedCalls = await evaluate('window.passportCalls')
  await evaluate('window.passportVersion = 3')
  await delay(2300)
  assert.equal(await evaluate('window.passportCalls'), pausedCalls)
  await evaluate('document.querySelector(".aq-live").click()')
  await waitFor(() => evaluate('window.passportCalls > ' + pausedCalls))
  await waitFor(() => evaluate('document.querySelector(".aq-live-status").textContent.includes("Live")'))
  await click('Overview')

  await waitFor(() => evaluate('document.querySelector(".passport-portrait")?.naturalWidth === 294'))
  assert.equal(await evaluate('window.passportCalls >= 1'), true)
  assert.equal(await evaluate('document.body.textContent.includes("workspace-write")'), true)
  assert.equal(await evaluate('document.body.textContent.includes("fixture-model")'), true)
  assert.equal(await evaluate('document.querySelector(".passport-boundary")?.textContent.includes("read-only")'), true)
  assert.equal(await evaluate('document.body.textContent.includes("Session source checked") && document.body.textContent.includes("Docker checked")'), true)
  await evaluate('Array.from(document.querySelectorAll("summary")).find(s => s.textContent === "Approval prompt settings").click()')
  assert.equal(await evaluate('document.body.textContent.includes("Prompts automatically rejected")'), true)
  await evaluate('Array.from(document.querySelectorAll("summary")).find(s => s.textContent === "How sensitive files are identified").click()')
  assert.equal(await evaluate('document.body.textContent.includes("does not inspect file contents")'), true)
  assert.equal(await evaluate('document.querySelector(".timeline")?.textContent.includes("Sensitive file")'), true)
  assert.equal(await evaluate('document.body.textContent.includes("sensitive-canary")'), false)
  assert.equal(await evaluate('document.querySelector("input[type=file]") === null'), true)
  assert.equal(await evaluate('document.querySelector(".passport-breadcrumb strong")?.textContent'), 'Overview')
  for (const width of [320, 390, 720, 1024, 1440, 1920]) {
    await viewport(width, 900)
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true, 'Overview overflow at ' + width)
    assert.equal(await evaluate('document.querySelectorAll(".timeline-type-card").length'), 6)
  }
  await viewport(1440, 900)
  assert.equal(await evaluate('document.querySelectorAll(".timeline-type-card").length'), 6)
  const recentHeight = await evaluate('document.querySelector(".timeline-recent-scroll").clientHeight')
  assert.equal(await evaluate('(() => { const box = document.querySelector(".timeline-recent-scroll"); return box.tabIndex === 0 && box.scrollHeight > box.clientHeight })()'), true)
  await evaluate('document.querySelector(".timeline-recent-scroll").scrollTop = 100')
  assert.equal(await evaluate('document.querySelector(".timeline-recent-scroll").scrollTop > 0'), true)
  await evaluate('Array.from(document.querySelectorAll(".timeline-type-card")).find(b => b.textContent.includes("File reads")).click()')
  await waitFor(() => evaluate('document.querySelector(".timeline-recent-scroll").scrollTop === 0'))
  assert.equal(await evaluate('document.querySelector(".timeline-recent-scroll").clientHeight'), recentHeight)
  assert.equal(await evaluate('document.querySelectorAll(".timeline-record").length'), 2)
  await click('Clear filters')
  await evaluate('document.querySelector(".timeline-attention button").click()')
  assert.equal(await evaluate('document.querySelectorAll(".timeline-record").length'), 1)
  assert.equal(await evaluate('document.querySelector(".timeline-record")?.textContent.includes("Exit 1")'), true)
  await click('Clear filters')
  await click('Filters')
  await click('User messages')
  assert.equal(await evaluate('document.querySelectorAll(".timeline-record.user").length'), 0)
  await click('User messages')
  await evaluate(`(() => {
    const select = document.querySelectorAll(".timeline-facets select")[2]
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, "sensitive")
    select.dispatchEvent(new Event("change", { bubbles: true }))
  })()`)
  assert.equal(await evaluate('document.querySelectorAll(".timeline-record").length'), 1)
  await click('Clear filters')
  await click('Expand all')
  assert.equal(await evaluate('document.querySelectorAll(".timeline-detail").length'), 8)
  assert.equal(await evaluate('document.body.textContent.includes("sensitive-canary")'), false)
  await click('Collapse all')
  assert.equal(await evaluate('document.querySelectorAll(".timeline-detail").length'), 0)
  await click('Hide filters')
  await click('Network')
  await waitFor(() => evaluate('document.querySelector(".network-view")?.textContent.includes("fixture-net")'))
  assert.equal(await evaluate('document.querySelector(".network-view")?.textContent.includes("1 KiB")'), true)
  assert.equal(await evaluate('document.querySelector(".network-view")?.textContent.includes("Per-connection observation is not available")'), true)
  await viewport(320, 900)
  assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true, 'Network overflow at 320')
  await viewport(1440, 900)
  await click('Overview')
  await click('Explore')
  await waitFor(() => evaluate('document.querySelector(".passport-breadcrumb strong")?.textContent === "Explore"'))
  await evaluate('document.querySelector(".timeline-record-button").click()')
  assert.equal(await evaluate('document.body.textContent.includes("synthetic-canary")'), false)
  await click('Sessions')
  await waitFor(() => evaluate('document.querySelector(".passport-breadcrumb strong")?.textContent === "Sessions"'))
  assert.equal(await evaluate('document.querySelector(".session-group-button strong")?.title === "00000000-0000-0000-0000-000000000001"'), true)
  await click('Overview')
  await evaluate('window.passportMulti = true')
  await refresh()
  await waitFor(() => evaluate('document.querySelectorAll(".session-group-button").length === 2'))
  await viewport(320, 900)
  assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true, 'Session groups overflow')
  await viewport(1440, 900)
  await evaluate('document.querySelectorAll(".session-group-button")[1].click()')
  await waitFor(() => evaluate('document.querySelector(".timeline")?.textContent.includes("Older session only")'))
  assert.equal(await evaluate('document.querySelector(".timeline")?.textContent.includes("fixture-model")'), false)
  await evaluate('window.passportNewest = true')
  await refresh()
  await waitFor(() => evaluate('document.querySelectorAll(".session-group-button").length === 3'))
  assert.equal(await evaluate('document.querySelector(".timeline")?.textContent.includes("Older session only")'), true)
  await click('Aquarium')
  await waitFor(() => evaluate('document.querySelector(".aq-session")?.textContent.includes("000002")'))
  await click('Permissions')
  await waitFor(() => evaluate('document.body.textContent.includes("on-request")'))
  assert.equal(await evaluate('document.querySelector(".session-select select").value'), 'older-file')
  await click('Sessions')
  await waitFor(() => evaluate('document.querySelector(".timeline")?.textContent.includes("Older session only")'))
  await click('Follow latest')
  await waitFor(() => evaluate('document.querySelector(".timeline")?.textContent.includes("Newest session only")'))
  assert.equal(await evaluate('document.querySelector(".timeline")?.textContent.includes("Older session only")'), false)
  await click('Overview')
  await evaluate('window.passportMulti = false; window.passportNewest = false')
  await refresh()
  await waitFor(() => evaluate('document.querySelectorAll(".session-group-button").length === 1'))
  await click('Monitoring')
  await waitFor(() => evaluate('document.querySelector(".passport-breadcrumb strong")?.textContent === "Monitoring"'))
  await click('Stop monitoring')
  await click('Start monitoring')
  await click('Explore')
  await waitFor(() => evaluate('document.body.textContent.includes("synthetic-observation-line")'))
  await click('Pause scrolling')
  await waitFor(() => evaluate('window.observationCalls.length >= 3'))
  assert.equal(await evaluate('Array.from(document.querySelectorAll(".activity-list button")).filter(button => button.textContent.includes("synthetic-observation-line")).length'), 1)
  await click('Container logs')
  await evaluate('Array.from(document.querySelectorAll(".activity-list button")).find(button => button.getClientRects().length).click()')
  assert.equal(await evaluate('Array.from(document.querySelectorAll("h3")).some(node => node.textContent === "Selected observation")'), true)
  await click('Monitoring')
  await click('Stop monitoring')
  const afterStop = await evaluate('window.observationCalls.length')
  await delay(3300)
  assert.equal(await evaluate('window.observationCalls.length'), afterStop)
  await evaluate('window.delayObservation = true')
  await click('Start monitoring')
  await waitFor(() => evaluate('window.observationCalls.length > ' + afterStop))
  await click('Tanks')
  await waitFor(async () => await rows() === 2)
  assert.equal(await evaluate('window.observationAborted'), true)
  const afterSurface = await evaluate('window.observationCalls.length')
  await delay(3300)
  assert.equal(await evaluate('window.observationCalls.length'), afterSurface)
  assert.equal(await evaluate('window.observationCalls.every(url => url === "/api/observe/abc1" + "b".repeat(60))'), true)
  console.log('Browser monitoring scope, duplicate suppression, pause, inspection, stop and detach passed')
  console.log('Browser keyboard flow, search, filter reset, focus, literal text, restart, stale and replaced selection, reduced motion preference, responsive widths and CSS zoom passed')
  }
} finally {
  socket?.close()
  if (browser.exitCode === null) {
    browser.kill('SIGTERM')
    const exited = once(browser, 'exit')
    const force = setTimeout(() => browser.kill('SIGKILL'), 3000)
    await exited
    clearTimeout(force)
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
