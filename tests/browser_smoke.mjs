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
  const rows = () => evaluate('document.querySelectorAll(".tank-grid li").length')
  const active = () => evaluate('document.activeElement.tagName + " " + (document.activeElement.getAttribute("aria-label") ?? document.activeElement.textContent)')
  const viewport = (width, height) => cdp('Emulation.setDeviceMetricsOverride',
    { width, height, deviceScaleFactor: 1, mobile: false })
  async function centeredDialog(selector, minimumWidth = 0) {
    const rect = await evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return { x:r.x, y:r.y, width:r.width, height:r.height, vw:innerWidth, vh:innerHeight } })()`)
    assert.ok(rect.width >= minimumWidth && rect.width <= rect.vw && rect.height <= rect.vh, JSON.stringify(rect))
    assert.ok(Math.abs(rect.x + rect.width / 2 - rect.vw / 2) < 2, 'Dialog is horizontally centered')
    assert.ok(Math.abs(rect.y + rect.height / 2 - rect.vh / 2) < 2, 'Dialog is vertically centered')
  }
  async function key(name) {
    const code = { Tab: 9, Enter: 13, Backspace: 8, Escape: 27 }[name]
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
      empty: 'No containers found.',
      denied: 'Scuba cannot access this Docker engine.',
      unavailable: 'Docker is unavailable.',
      unsupported: 'This Docker endpoint is unsupported.',
    }[scenario]
    await waitFor(() => evaluate('document.body.textContent.includes(' + JSON.stringify(expected) + ')'))
    assert.equal(await rows(), 0)
    assert.equal(await evaluate('document.body.textContent.includes("0 of 0 containers")'), scenario === 'empty')
    console.log('Initial inventory browser state passed:', scenario)
  } else {
  await waitFor(async () => await rows() === 1)
  await waitFor(() => evaluate('document.querySelector(".tank-card-agent").textContent.includes("Codex CLI")'))
  assert.equal(await evaluate('document.querySelector(".tank-water img").naturalWidth > 0'), true)
  await viewport(320, 900)
  assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true)
  await viewport(1440, 900)
  await key('Tab')
  assert.equal(await evaluate('document.activeElement.type'), 'search')
  await type('abc')
  await key('Tab')
  assert.match(await active(), /^SELECT /)
  await evaluate(`(() => {
    const select = document.activeElement
    select.value = 'exited'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
  await waitFor(async () => await rows() === 0)
  await evaluate('Array.from(document.querySelectorAll("button")).find(b => b.textContent.includes("All containers ·")).click()')
  await waitFor(async () => await rows() === 1)
  await evaluate('document.querySelector(".tank-card").focus(); document.querySelector(".tank-card").click()')
  await waitFor(() => evaluate('!!document.querySelector("dialog[open]")'))
  assert.equal(await evaluate('document.querySelector("dialog h2").textContent'), '<synthetic-tag>' + 'long'.repeat(35))
  await key('Escape')
  await waitFor(() => evaluate('!document.querySelector("dialog[open]")'))
  assert.match(await active(), /^BUTTON View tank details/)
  await evaluate(`(() => {
    const select = document.querySelector('select')
    select.value = ''
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
  await waitFor(async () => await rows() === 2)
  await evaluate('document.querySelector(".tank-grid li:last-child button").click()')
  await waitFor(() => evaluate('document.querySelector("h1")?.textContent === "fixture-running · Codex CLI passport"'))
  await evaluate('document.querySelector(".view-tank-trigger").focus(); document.querySelector(".view-tank-trigger").click()')
  await waitFor(() => evaluate('!!document.querySelector("dialog[open]")'))
  await centeredDialog('.tank-detail-dialog', 900)
  await viewport(360, 800)
  await centeredDialog('.tank-detail-dialog')
  assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true)
  await viewport(1440, 900)
  await key('Escape')
  await waitFor(() => evaluate('!document.querySelector("dialog[open]")'))
  assert.equal(await evaluate('document.activeElement.textContent'), 'View Tank')
  await evaluate('document.querySelector(".passport-settings").click()')
  await waitFor(() => evaluate('!!document.querySelector(".monitor-settings-dialog[open]")'))
  assert.equal(await evaluate('!!document.querySelector(".passport-page")'), true)
  await key('Escape')
  await waitFor(() => evaluate('!document.querySelector(".monitor-settings-dialog[open]")'))
  await evaluate('document.querySelector(".passport-settings").click()')
  await waitFor(() => evaluate('!!document.querySelector(".monitor-settings-dialog[open]")'))
  await evaluate('Array.from(document.querySelectorAll(".monitor-settings-dialog button")).find(b => b.textContent === "View monitoring").click()')
  await waitFor(() => evaluate('!!document.querySelector(".tank-detail-dialog[open]")'))
  assert.equal(await evaluate('!!document.querySelector(".passport-layout")'), true)
  assert.equal(await evaluate('!!document.querySelector(".dive-views")'), false)
  await key('Escape')
  await waitFor(() => evaluate('!document.querySelector(".tank-detail-dialog[open]")'))

  // Drive observation transitions independently of any live engine.
  await evaluate(`(() => {
    const original = window.fetch
    const currentId = 'abc1' + 'b'.repeat(60)
    window.fixture = { state: 'running', started_at: '2026-01-01T03:00:00Z', runtimeCalls: 0 }
    window.fetch = (url, options) => {
      if (url === '/api/inventory') {
        if (window.fixture.error) return Promise.resolve(Response.json(window.fixture.error, { status: 503 }))
        return Promise.resolve(Response.json({ engine_id: 'fixture-engine', observed_ms: Date.now(), containers: [{
          id: window.fixture.replacement ? 'f'.repeat(64) : currentId,
          name: 'fixture-running', image: 'fixture:local', state: window.fixture.state
        }] }))
      }
      if (url.startsWith('/api/runtime/' + currentId)) { window.fixture.runtimeCalls++; return Promise.resolve(Response.json({ started_at: window.fixture.started_at })) }
      return original(url, options)
    }
  })()`)
  const refresh = () => evaluate('document.querySelector(".passport-refresh").click()')
  await refresh()
  await waitFor(() => evaluate('window.fixture.runtimeCalls > 0'))
  await waitFor(() => evaluate('document.body.textContent.includes("New run detected.")'))
  await evaluate('window.fixture.error = "unavailable"')
  await refresh()
  await waitFor(() => evaluate('document.body.textContent.includes("Updates paused.")'))
  await evaluate('delete window.fixture.error; window.fixture.replacement = true')
  await refresh()
  await waitFor(() => evaluate('document.body.textContent.includes("This container was removed.")'))
  await evaluate('document.querySelector(".passport-settings").click()')
  await waitFor(() => evaluate('!!document.querySelector(".monitor-settings-dialog[open]")'))
  await evaluate('Array.from(document.querySelectorAll(".monitor-settings-dialog button")).find(b => b.textContent === "View monitoring").click()')
  await waitFor(() => evaluate('!!document.querySelector(".tank-detail-dialog[open]")'))
  await key('Escape')
  await waitFor(() => evaluate('!document.querySelector(".tank-detail-dialog[open]")'))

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
  await waitFor(async () => await rows() === 1)
  await evaluate(`(() => {
    const original = window.fetch
    window.observationCalls = []
    window.passportCalls = 0
    window.passportNotModified = 0
    window.passportVersion = 0
    window.fixtureSessionStart = Date.now()
    window.memoryCalls = []
    window.fetch = (url, options) => {
      if (url.startsWith('/api/passport/') && url.includes('/memory?')) {
        const q = new URL(url, location.href).searchParams
        const action = q.get('action'), revision = q.get('revision')
        window.memoryCalls.push({ action, revision, profile: q.get('profile') })
        return Promise.resolve(Response.json({
          files: [{ key: 'instruction-file', path: '/workspace/AGENTS.md', scope: 'Project', kind: 'Instructions', modified_ms: Date.now() }],
          partial: false, observed_ms: Date.now(), content: action === 'content' ? revision === 'current' ? 'Run all tests' : 'Run tests' : null,
          history_available: action === 'history' ? true : null,
          commits: action === 'history' ? [{ revision: 'a'.repeat(40), at: Date.now() - 1000 }] : null
        }))
      }
      if (url.startsWith('/api/passport/')) {
        window.passportCalls++
        const query = new URL(url, location.href).searchParams
        const selection = query.get('selection')
        const catalog = query.get('catalog') === 'true'
        const files = [{ key: 'fixture-file', session_id: '00000000-0000-0000-0000-000000000001',
          modified_ms: window.fixtureSessionStart, during_run: true }]
        if (window.fixtureCollab) files.push({ key: 'child-file', session_id: '00000000-0000-0000-0000-000000000004',
          modified_ms: window.fixtureSessionStart, during_run: true })
        if (window.passportMulti) files.push({ key: 'older-file', session_id: '00000000-0000-0000-0000-000000000002',
          modified_ms: window.fixtureSessionStart - 1000, during_run: false })
        if (window.passportNewest) files.unshift({ key: 'new-file', session_id: '00000000-0000-0000-0000-000000000003',
          modified_ms: window.fixtureSessionStart + 1000, during_run: true })
        const activeFile = selection ? files.find(file => file.key === selection) : files[0]
        const tag = '"revision-' + window.passportVersion + '-' + (selection || 'latest') + '-' + files.length + '"'
        if (!catalog && options?.headers?.['If-None-Match'] === tag) {
          window.passportNotModified++
          return Promise.resolve(new Response(null, { status: 304, headers: { ETag: tag } }))
        }
        const timestamp = new Date(window.fixtureSessionStart).toISOString()
        const rows = [
          { type: 'session_meta', payload: { id: '00000000-0000-0000-0000-000000000001', cli_version: '0.177.4', cwd: '/workspace', timestamp } },
          { type: 'turn_context', payload: { model: 'fixture-model', approval_policy: { granular: { request_permissions: true, rules: false } }, sandbox_policy: { type: 'workspace-write' } } },
          { type: 'event_msg', payload: { type: 'user_message', message: 'password=synthetic-canary' } },
          { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'a', arguments: JSON.stringify({ cmd: 'cat /workspace/.env' }) } },
          { type: 'response_item', payload: { type: 'function_call_output', call_id: 'a', output: 'sensitive-canary' } },
          { type: 'response_item', payload: { type: 'function_call', name: 'Read', call_id: 'b', arguments: JSON.stringify({ file_path: '/workspace/config.ts' }) } },
          { type: 'response_item', payload: { type: 'function_call', name: 'Edit', call_id: 'c', arguments: JSON.stringify({ file_path: '/workspace/config.ts' }) } },
          { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'd', arguments: JSON.stringify({ cmd: 'npm test' }) } },
          { type: 'response_item', payload: { type: 'function_call_output', call_id: 'd', output: ['Chunk ID: abc123', 'Wall time: 0.1 seconds', 'Process exited with code 1', 'Output:', 'fixture failure'].join(String.fromCharCode(10)) } },
          { type: 'response_item', payload: { type: 'function_call', name: 'mcp__docs__search', call_id: 'e', arguments: JSON.stringify({ query: 'example' }) } },
          { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'McpToolCall', id: 'e',
            server: 'docs', tool: 'search', arguments: { query: 'example' }, status: 'completed',
            result: { content: [{ type: 'text', text: 'Fixture search result' }], isError: false },
            duration: { secs: 0, nanos: 250000000 } } } },
          { type: 'response_item', payload: { type: 'function_call', name: 'web_search', call_id: 'f', arguments: JSON.stringify({ search_query: [{ q: 'example' }] }) } },
          { type: 'response_item', payload: { type: 'function_call', name: 'other_tool', call_id: 'g', arguments: '{}' } },
          { type: 'response_item', payload: { type: 'function_call', name: 'Read', call_id: 'instructions', arguments: JSON.stringify({ file_path: '/workspace/AGENTS.md' }) } },
          { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 10, total_tokens: 110 }, last_token_usage: { total_tokens: 110 }, model_context_window: 200 } } },
          { type: 'compacted', payload: {} },
          { type: 'response_item', payload: { type: 'tool_search_call', call_id: 'search-1', execution: 'client',
            status: 'completed', arguments: { goal: 'Find weather tools' } } },
          { type: 'response_item', payload: { type: 'tool_search_output', call_id: 'search-1', execution: 'client',
            status: 'completed', tools: [{ type: 'namespace', name: 'weather', tools: [{ type: 'function', name: 'forecast' }] }] } },
        ]
        for (let version = 1; version <= window.passportVersion; version++) rows.push({
          type: 'event_msg', timestamp: new Date(window.fixtureSessionStart + version * 1000).toISOString(),
          payload: { type: 'agent_message', message: 'Live update ' + version }
        })
        if (window.fixtureCollab) rows.push({ type: 'event_msg', payload: { type: 'item_completed',
          item: { type: 'CollabAgentToolCall', id: 'spawn-child', tool: 'spawn_agent', status: 'completed',
            sender_thread_id: files.find(f => f.key === 'fixture-file').session_id,
            receiver_thread_ids: ['00000000-0000-0000-0000-000000000004'],
            agents_states: { '00000000-0000-0000-0000-000000000004': 'running' }, prompt: 'Review changes' } } })
        const activeRows = activeFile?.key === 'fixture-file' ? rows : activeFile?.key === 'child-file' ? [
          { type: 'session_meta', payload: { id: activeFile.session_id, cli_version: 'test', timestamp,
            parent_thread_id: '00000000-0000-0000-0000-000000000001' } },
          { type: 'event_msg', payload: { type: 'item_completed', item: {
            type: 'CollabAgentToolCall', id: 'reply-parent', tool: 'send_input', status: 'completed',
            sender_thread_id: activeFile.session_id, receiver_thread_ids: ['00000000-0000-0000-0000-000000000001'],
            agents_states: {}, prompt: 'Review complete' } } }
        ] : activeFile ? [
          { type: 'session_meta', payload: { id: activeFile.session_id, cli_version: 'test', timestamp } },
          { type: 'turn_context', payload: { model: 'selected-model', approval_policy: 'on-request', sandbox_policy: { type: 'read-only' } } },
          { type: 'event_msg', payload: { type: 'agent_message', message: activeFile.key === 'older-file' ? 'Older session only' : 'Newest session only' } }
        ] : []
        const text = activeRows.map(row => JSON.stringify({ ...row, timestamp: row.timestamp ?? timestamp })).join(String.fromCharCode(10))
        return Promise.resolve(Response.json({
          configured_image: 'fishbowl-codex:0.177.4', agent: 'codex', identity_source: 'Container entrypoint',
          started_at: timestamp, profile: { user: 'node', home: '/home/node', config_home: '/home/node/.codex', verified: true },
          profile_options: ['1000'], settings_checked: catalog,
          settings: catalog ? [
            { key: 'approval', label: 'Approval policy', status: 'ready', value: 'on-request', source: '~/.codex/config.toml', field: 'approval_policy', note: null, items: [] },
            { key: 'sandbox', label: 'Sandbox mode', status: 'ready', value: 'workspace-write', source: '~/.codex/config.toml', field: 'sandbox_mode', note: null, items: [] },
            { key: 'rules', label: 'Command rules', status: 'ready', value: null, source: '~/.codex/rules/default.rules', field: 'prefix_rule', note: null, items: [] }
          ] : [],
          session_status: catalog ? 'catalog' : activeFile ? 'loaded' : 'selection_missing',
          session_count: files.length, session_modified_ms: catalog ? null : activeFile?.modified_ms ?? null,
          session_files: files.map((f, i) => ({ ...f, title: f.key === 'older-file' ? 'Older session' : 'Fixture session', workspace: '/workspace', metadata_checked: catalog })),
          session_key: catalog ? null : activeFile?.key ?? null,
          session_during_run: true, session_limited: false, session_text: catalog ? null : text
        }, { headers: { ETag: tag } }))
      }
      if (url.startsWith('/api/tanks/') && url.includes('/details')) return Promise.resolve(Response.json({
        id: 'abc1' + 'b'.repeat(60), checked_ms: Date.now(), overview: {
          started_at: '2026-01-01T00:00:00Z', state: 'running', network_mode: 'bridge',
          networks: ['fixture-net'], restart_count: 0
        }, networks: [{ name: 'fixture-net', ipv4: null, ipv6: null }], mounts: [], bindings: []
      }))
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
  const click = label => evaluate('Array.from(document.querySelectorAll("button")).find(button => button.getClientRects().length && button.textContent.trim() === ' + JSON.stringify(label) + ').click()')
  async function goPassport() {
    await evaluate(`(() => {
      const breadcrumb = Array.from(document.querySelectorAll(".passport-breadcrumb button")).find(b => b.textContent === "Codex CLI")
      breadcrumb.click()
    })()`)
    await waitFor(() => evaluate('!!document.querySelector(".passport-layout") && document.querySelector(".passport-layout").getClientRects().length > 0'))
  }
  async function openMonitoring() {
    await evaluate('document.querySelector(".passport-settings").click()')
    await waitFor(() => evaluate('!!document.querySelector(".monitor-settings-dialog[open]")'))
    await evaluate('Array.from(document.querySelectorAll(".monitor-settings-dialog button")).find(b => b.textContent === "View monitoring").click()')
    await waitFor(() => evaluate('!!document.querySelector(".tank-detail-dialog[open]")'))
  }
  async function closeMonitoring() {
    await key('Escape')
    await waitFor(() => evaluate('!document.querySelector(".tank-detail-dialog[open]")'))
  }

  await evaluate('document.querySelector(".tank-card").click()')
  assert.equal(await evaluate('window.observationCalls.length'), 0)
  await waitFor(() => evaluate('document.querySelector("#passport-title")?.textContent === "Codex CLI"'))
  await evaluate('document.querySelector(".passport-session-table tbody button").click()')
  await waitFor(() => evaluate('!!document.querySelector(".session-page")'))
  await click('Aquarium')
  await waitFor(() => evaluate('document.querySelectorAll(".aq-node").length > 0'))
  assert.equal(await evaluate('document.querySelector(".aq-fish").src.includes("tank-fish")'), true)
  assert.equal(await evaluate('!!document.querySelector(".aq-ruler .aq-tick") && !!document.querySelector(".aq-edge.order") && !!document.querySelector(".aq-edge.branch")'), true)
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".aq-window")).backgroundImage.includes("aquarium-scene")'), true)
  await evaluate('window.fixtureCollab = true; document.querySelector(".passport-refresh").click()')
  await waitFor(() => evaluate('!!document.querySelector(".aq-communications") && document.querySelectorAll(".aq-comm-row").length >= 2'))
  assert.equal(await evaluate('document.querySelector(".aq-comm-lanes").textContent.includes("Subagent 1")'), true)
  await waitFor(() => evaluate('!!document.querySelector(".aq-agent-fish")'))
  await evaluate('document.querySelector(".aq-agent-fish").click()')
  await waitFor(() => evaluate('!!document.querySelector(".aq-agent-session-modal[open]")'))
  assert.equal(await evaluate('document.querySelector(".aq-agent-session-modal").textContent.includes("00000000-0000-0000-0000-000000000004")'), true)
  assert.equal(await evaluate('!!document.querySelector(".aq-agent-session-modal .sa-page")'), true)
  await key('Escape')
  await waitFor(() => evaluate('!document.querySelector(".aq-agent-session-modal[open]")'))
  await evaluate('Array.from(document.querySelectorAll(".aq-comm-record")).find(b => b.textContent === "send input").click()')
  assert.equal(await evaluate('document.querySelector(".aq-comm-detail").textContent.includes("Review complete")'), true)
  await click('Show agent activity')
  await evaluate('window.fixtureCollab = false; document.querySelector(".passport-refresh").click()')
  await waitFor(() => evaluate('!document.querySelector(".aq-communications")'))
  await evaluate('Array.from(document.querySelectorAll(".session-page-tabs button")).find(b => b.textContent === "Overview").click()')
  await waitFor(() => evaluate('!!document.querySelector(".session-link-row")'))
  await evaluate('Array.from(document.querySelectorAll(".session-link-row")).find(b => b.textContent.includes("Recorded settings")).focus(); Array.from(document.querySelectorAll(".session-link-row")).find(b => b.textContent.includes("Recorded settings")).click()')
  await waitFor(() => evaluate('!!document.querySelector(".session-inspector[open]")'))
  await centeredDialog('.session-inspector[open]', 900)
  await viewport(320, 800)
  await centeredDialog('.session-inspector[open]')
  await viewport(1440, 900)
  await key('Escape')
  await waitFor(() => evaluate('!document.querySelector(".session-inspector[open]")'))
  assert.equal(await evaluate('document.activeElement.classList.contains("session-link-row")'), true)
  // Overview opens the same pinned insights, including the direct usage entry.
  await evaluate(`document.querySelector('[data-insights-entry="Token Usage"]').focus(); document.querySelector('[data-insights-entry="Token Usage"]').click()`)
  await waitFor(() => evaluate('!!document.querySelector(".session-insights-modal[open]")'))
  await centeredDialog('.session-insights-modal', 900)
  assert.equal(await evaluate('document.querySelector(".session-insights-modal").textContent.includes("60")'), true)
  await evaluate('Array.from(document.querySelectorAll(".session-insights-modal nav button")).find(b => b.textContent === "Context & Compaction").click()')
  await waitFor(() => evaluate('document.querySelector(".session-insights-modal").textContent.includes("Recorded compactions")'))
  await evaluate('document.querySelector(".session-insights-modal .insight-list-row").click()')
  assert.equal(await evaluate('document.querySelector(".session-insights-modal").textContent.includes("Supporting record")'), true)
  await viewport(320, 800)
  await centeredDialog('.session-insights-modal')
  assert.equal(await evaluate('Math.round(document.querySelector(".session-insights-modal").getBoundingClientRect().height) === innerHeight'), true)
  await viewport(1440, 900)
  await key('Escape')
  await waitFor(() => evaluate('!document.querySelector(".session-insights-modal[open]")'))
  await waitFor(() => evaluate('document.activeElement.getAttribute("data-insights-entry") === "Token Usage"'))
  await evaluate('document.querySelector("[data-memory-entry]").click()')
  await waitFor(() => evaluate('!!document.querySelector(".instructions-memory-modal[open]")'))
  await centeredDialog('.instructions-memory-modal', 900)
  await waitFor(() => evaluate('!!document.querySelector(".memory-file-row")'))
  assert.equal(await evaluate('window.memoryCalls.every(c => c.action === "list")'), true)
  await evaluate('document.querySelector(".memory-file-row").click()')
  await waitFor(() => evaluate('document.querySelector(".memory-content")?.textContent === "Run all tests"'))
  await evaluate('Array.from(document.querySelectorAll(".instructions-memory-modal nav button")).find(b => b.textContent === "History").click()')
  await waitFor(() => evaluate('!!document.querySelector(".instructions-memory-modal .insight-list-row")'))
  await evaluate('Array.from(document.querySelectorAll(".instructions-memory-modal .insight-list-row")).find(b => b.textContent.includes("Compare")).click()')
  await waitFor(() => evaluate('!!document.querySelector(".memory-diff .add")'))
  await evaluate('Array.from(document.querySelectorAll(".instructions-memory-modal nav button")).find(b => b.textContent === "History").click()')
  await waitFor(() => evaluate('Array.from(document.querySelectorAll(".instructions-memory-modal .insight-list-row")).some(b => b.textContent.includes("View in Activity"))'))
  await evaluate('Array.from(document.querySelectorAll(".instructions-memory-modal .insight-list-row")).find(b => b.textContent.includes("View in Activity")).click()')
  await waitFor(() => evaluate('!!Array.from(document.querySelectorAll("button")).find(b => b.textContent.includes("Back to Instructions & Memory") && b.getClientRects().length)'))
  assert.equal(await evaluate('document.querySelectorAll("dialog[open]").length'), 0)
  await click('Back to Instructions & Memory')
  await waitFor(() => evaluate('!!document.querySelector(".instructions-memory-modal[open]")'))
  await key('Escape')
  await waitFor(() => evaluate('!document.querySelector(".instructions-memory-modal[open]")'))
  await waitFor(() => evaluate('document.activeElement.hasAttribute("data-memory-entry")'))
  assert.equal(await evaluate('window.memoryCalls.every(c => c.profile === "1000")'), true)
  // Access keeps its search, filters and tree focus when visiting Activity.
  await evaluate('Array.from(document.querySelectorAll(".session-page-tabs button")).find(b => b.textContent === "Access").click()')
  await waitFor(() => evaluate('document.querySelectorAll(".access-page .access-search input").length === 2'))
  await evaluate('document.querySelectorAll(".access-page .access-search input")[1].focus()')
  await type('example')
  await evaluate('document.querySelectorAll(".access-page .access-search button")[1].click()')
  await evaluate('(() => { const s = document.querySelectorAll(".access-page .access-card")[1].querySelector(".access-filters select"); s.value = "Search"; s.dispatchEvent(new Event("change", {bubbles:true})); })()')
  await evaluate('Array.from(document.querySelectorAll(".access-card:not([hidden]) [role=treeitem]")).find(e => e.querySelector(".access-tree-row")?.textContent.includes("example") && !e.hasAttribute("aria-expanded"))?.focus()')
  await evaluate('document.activeElement.click()')
  await waitFor(() => evaluate('!!document.querySelector(".access-inspector[open]")'))
  await evaluate('Array.from(document.querySelectorAll(".access-inspector button")).find(b => b.textContent === "View in Activity").click()')
  await waitFor(() => evaluate('!document.querySelector(".access-inspector[open]")'))
  await evaluate('Array.from(document.querySelectorAll(".session-page-tabs button")).find(b => b.textContent === "Access").click()')
  await waitFor(() => evaluate('document.activeElement.getAttribute("role") === "treeitem"'))
  assert.equal(await evaluate('document.querySelectorAll(".access-page .access-search input")[1].value'), 'example')
  assert.equal(await evaluate('!!document.querySelectorAll(".access-page .access-card")[1].querySelector(".access-filters")'), true)
  assert.equal(await evaluate('document.querySelectorAll(".access-page .access-card")[1].querySelector(".access-filters select").value'), 'Search')
  assert.equal(await evaluate('Array.from(document.querySelectorAll(".session-page-tabs button")).some(b => b.textContent === "Files")'), false)
  await evaluate('Array.from(document.querySelectorAll(".session-page-tabs button")).find(b => b.textContent === "Overview").click()')
  await evaluate('document.querySelector("[data-insights-entry=Overview]").click()')
  await waitFor(() => evaluate('!!document.querySelector(".session-insights-modal[open]")'))
  await evaluate('document.querySelector(".session-insights-modal .as-time-label").click()')
  await waitFor(() => evaluate('!!Array.from(document.querySelectorAll("button")).find(b => b.textContent === "Back to Session Insights" && b.getClientRects().length)'))
  await click('Back to Session Insights')
  await waitFor(() => evaluate('!!document.querySelector(".session-insights-modal[open]")'))
  await key('Escape')
  await waitFor(() => evaluate('!document.querySelector(".session-insights-modal[open]")'))
  await evaluate('Array.from(document.querySelectorAll(".session-page-tabs button")).find(b => b.textContent === "Activity").click()')
  await waitFor(() => evaluate('!!document.querySelector(".sa-page .sa-links button")'))
  await evaluate('document.querySelector(".sa-page [data-insights-entry]").focus(); document.querySelector(".sa-page [data-insights-entry]").click()')
  await waitFor(() => evaluate('!!document.querySelector(".session-insights-modal[open]")'))
  await centeredDialog('.session-insights-modal', 900)
  await key('Escape')
  await waitFor(() => evaluate('!document.querySelector(".session-insights-modal[open]")'))
  await waitFor(() => evaluate('document.activeElement.textContent.includes("Session Insights")'))
  await evaluate('Array.from(document.querySelectorAll(".session-page-tabs button")).find(b => b.textContent === "Aquarium").click()')
  assert.equal(await evaluate('!!document.querySelector(".aq-inspector")'), false)
  await evaluate('document.querySelector(".aq-activity-row").focus(); document.querySelector(".aq-activity-row").click()')
  await waitFor(() => evaluate('!!document.querySelector(".aq-inspector")'))
  await waitFor(() => evaluate('document.querySelector(".aq-inspector").open'))
  assert.equal(await evaluate(`(() => { const i = document.querySelector('.aq-inspector').getBoundingClientRect();
    const a = document.querySelector('.aq-activity').getBoundingClientRect();
    return !document.querySelector('.aq-inspector').matches(':modal') && i.right < a.left && Math.abs(i.top - a.top) < 2 && i.width > a.width })()`), true)
  await viewport(360, 800)
  await waitFor(() => evaluate('document.querySelector(".aq-inspector").matches(":modal")'))
  assert.equal(await evaluate(`(() => { const r = document.querySelector('.aq-inspector').getBoundingClientRect();
    return Math.abs(r.bottom - innerHeight) < 2 && Math.abs(r.width - innerWidth) < 2 })()`), true)
  await viewport(1440, 900)
  await waitFor(() => evaluate('document.querySelector(".aq-inspector").open && !document.querySelector(".aq-inspector").matches(":modal")'))
  assert.equal(await evaluate('!!document.querySelector(".aq-activity-row.selected")'), true)
  await evaluate('Array.from(document.querySelectorAll(".aq-inspector button")).find(b => b.textContent === "Access").click()')
  assert.equal(await evaluate('document.querySelector(".aq-inspector").textContent.includes("Approval history unavailable")'), true)
  const beforeStep = await evaluate('document.querySelector(".aq-step-label").textContent')
  await evaluate('Array.from(document.querySelectorAll(".aq-step-controls button")).find(b => !b.disabled).click()')
  assert.notEqual(await evaluate('document.querySelector(".aq-step-label").textContent'), beforeStep)
  assert.equal(await evaluate('!!document.querySelector(".aq-inspector[open]")'), true)
  await key('Escape')
  await waitFor(() => evaluate('!document.querySelector(".aq-inspector")'))
  assert.equal(await evaluate('document.activeElement.classList.contains("aq-activity-row")'), true)
  await click('Preview example')
  await waitFor(() => evaluate('document.querySelector(".aq-session")?.textContent.includes("Example session")'))
  await evaluate('Array.from(document.querySelectorAll(".aq-activity-row")).find(b => b.textContent.includes("Command failed (exit code 1)")).click()')
  await waitFor(() => evaluate('!!document.querySelector(".aq-inspector")'))
  await evaluate('Array.from(document.querySelectorAll(".aq-inspector button")).find(b => b.textContent === "Evidence").click()')
  for (const value of ['10.090 s', '36 ms', '10.132 s'])
    assert.equal(await evaluate('document.querySelector(".aq-inspector").textContent.includes(' + JSON.stringify(value) + ')'), true)
  await evaluate('document.querySelector(".aq-follow").click()')
  await waitFor(() => evaluate('!document.querySelector(".aq-inspector")'))
  await click('Exit example')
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
  await cdp('Emulation.setFocusEmulationEnabled', { enabled: true })
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
  await evaluate('Array.from(document.querySelectorAll(".aq-controls button")).find(b=>b.textContent.includes("Play journey")).click()')
  await waitFor(() => evaluate('Number(document.querySelector(".aq-scrub input").value) >= 1'))
  const fishStart = await evaluate('parseFloat(document.querySelector(".aq-fish").style.left)')
  await waitFor(() => evaluate('Math.abs(parseFloat(document.querySelector(".aq-fish").style.left) - ' + fishStart + ') > 1'))
  await evaluate('Array.from(document.querySelectorAll(".aq-controls button")).find(b=>b.textContent.includes("Pause journey")).click()')
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  await evaluate('document.querySelector(".aq-follow").click(); window.passportVersion = 1')
  await waitFor(() => evaluate('!!document.querySelector(".aq-node.aq-assistant.active")'))
  await waitFor(() => evaluate('window.passportNotModified > 0'))
  await evaluate('document.querySelector(".aq-node").click(); window.passportVersion = 2')
  await waitFor(() => evaluate('document.querySelector(".aq-follow").textContent.includes("1 new")'))
  await evaluate('document.querySelector(".aq-inspector header button").click(); document.querySelector(".aq-follow").click()')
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
  await waitFor(() => evaluate('document.querySelector(".aq-live-status").textContent.includes("Watching")'))
  await goPassport()
  await waitFor(() => evaluate('document.querySelector(".passport-portrait")?.naturalWidth === 294'))
  assert.equal(await evaluate('document.querySelector(".dive-views") === null'), true)
  assert.equal(await evaluate('document.querySelector(".passport-session-table tbody tr") !== null'), true)
  assert.equal(await evaluate('document.querySelector(".passport-breadcrumb strong")?.textContent'), 'Codex CLI')
  await evaluate('Array.from(document.querySelectorAll(".passport-setting-rows button")).find(b => b.textContent.includes("Approval policy")).click()')
  await waitFor(() => evaluate('!!document.querySelector(".passport-dialog[open]")'))
  await centeredDialog('.passport-dialog', 900)
  await viewport(320, 800)
  await centeredDialog('.passport-dialog')
  await viewport(1440, 900)
  assert.equal(await evaluate('document.querySelector(".passport-dialog").textContent.includes("approval_policy")'), true)
  await key('Escape')
  await waitFor(() => evaluate('!document.querySelector(".passport-dialog[open]")'))
  assert.equal(await evaluate('document.activeElement.closest(".passport-setting-rows") !== null'), true)
  assert.equal(await evaluate('document.body.textContent.includes("sensitive-canary")'), false)
  for (const width of [320, 390, 720, 1024, 1440, 1920]) {
    await viewport(width, 900)
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true, 'Passport overflow at ' + width)
  }
  await viewport(1440, 900)
  await waitFor(() => evaluate('!!document.querySelector(".passport-session-table tbody button")'))
  await evaluate('document.querySelector(".passport-session-table tbody button").click()')
  await waitFor(() => evaluate('!!document.querySelector(".session-page")'))
  await click('Aquarium')
  await waitFor(() => evaluate('!!document.querySelector(".aq-node")'))
  await openMonitoring()
  await waitFor(() => evaluate('document.querySelector(".view-tank-overview")?.textContent.includes("Resources")'))
  await click('Network')
  await waitFor(() => evaluate('document.querySelector(".network-view")?.textContent.includes("fixture-net")'))
  await click('Processes')
  await waitFor(() => evaluate('!!document.querySelector(".process-tree")'))
  await click('View container logs ›')
  await waitFor(() => evaluate('document.querySelector(".tank-log-lines")?.textContent.includes("synthetic-observation-line")'))
  assert.equal(await evaluate('document.querySelectorAll(".tank-log-lines details").length'), 1)
  await closeMonitoring()
  await click('Activity')
  await waitFor(() => evaluate('!!document.querySelector(".sa-page")'))
  assert.equal(await evaluate('document.querySelector(".sa-page").textContent.includes("Sensitive requests")'), false)
  await click('Filters')
  assert.equal(await evaluate('document.querySelector(".sa-page").textContent.includes("Sensitive only")'), false)
  await goPassport()
  await evaluate('document.querySelector(".passport-session-table tbody button").click()')
  await waitFor(() => evaluate('!!document.querySelector(".session-page")'))
  await click('Aquarium')
  await waitFor(() => evaluate('!!document.querySelector(".aq-node")'))

  await evaluate('window.passportMulti = true')
  await goPassport()
  await waitFor(() => evaluate('document.querySelectorAll(".passport-session-table tbody tr").length === 2'))
  await viewport(320, 900)
  assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true, 'Session rows overflow')
  await viewport(1440, 900)
  await evaluate('document.querySelectorAll(".passport-session-table tbody button")[1].click()')
  await waitFor(() => evaluate('!!document.querySelector(".session-page")'))
  await click('Aquarium')
  await waitFor(() => evaluate('document.querySelector(".aq-session")?.textContent.includes("000002")'))
  await evaluate('window.passportNewest = true')
  await waitFor(() => evaluate('document.body.textContent.includes("New sessions were found")'))
  assert.equal(await evaluate('document.querySelector(".aq-session")?.textContent.includes("000002")'), true)
  await click('Overview')
  await waitFor(() => evaluate('document.querySelector(".session-page-picker select")?.value === "older-file"'))
  await evaluate('window.passportMulti = false; window.passportNewest = false')
  await goPassport()
  await waitFor(() => evaluate('document.querySelectorAll(".passport-session-table tbody tr").length === 1'))
  await evaluate('document.querySelector(".passport-session-table tbody button").click()')
  await waitFor(() => evaluate('!!document.querySelector(".session-page")'))
  await openMonitoring()
  await waitFor(() => evaluate('window.observationCalls.length >= 3'))
  await closeMonitoring()
  await evaluate('document.querySelector(".passport-settings").click()')
  await waitFor(() => evaluate('!!document.querySelector(".monitor-settings-dialog[open]")'))
  await evaluate('document.querySelector(".monitor-settings-check input").click()')
  await key('Escape')
  await openMonitoring()
  const afterStop = await evaluate('window.observationCalls.length')
  await delay(1200)
  assert.equal(await evaluate('window.observationCalls.length'), afterStop)
  await closeMonitoring()
  await evaluate('document.querySelector(".passport-settings").click()')
  await waitFor(() => evaluate('!!document.querySelector(".monitor-settings-dialog[open]")'))
  await evaluate('window.delayObservation = true; document.querySelector(".monitor-settings-check input").click()')
  await key('Escape')
  await openMonitoring()
  await waitFor(() => evaluate('window.observationCalls.length > ' + afterStop))
  await closeMonitoring()
  assert.equal(await evaluate('window.observationAborted'), true)
  await click('Tanks')
  await waitFor(async () => await rows() === 1)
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
