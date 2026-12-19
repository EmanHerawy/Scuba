import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// Takes a Scuba URL backed by the synthetic local_smoke.py engine.
const base = process.argv[2]
assert(base, 'Pass the URL of a synthetic Scuba fixture')
const profile = await mkdtemp(join(tmpdir(), 'scuba-explorer-'))
const chrome = spawn(process.env.CHROME_BIN ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless', '--no-first-run', '--disable-background-networking', '--disable-component-update',
  '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
], { stdio: 'ignore' })

async function waitFor(check) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await check()
    if (value) return value
    await delay(100)
  }
  throw new Error('Timed out waiting for ' + check)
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
        reject(new Error('Timed out: ' + method))
      }, 4000)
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
    const { result, exceptionDetails } = await cdp('Runtime.evaluate', { expression, returnByValue: true })
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    return result.value
  }
  const viewport = (width, height) => cdp('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: false,
  })
  const click = selector => evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()')
  const caption = text => evaluate('Array.from(document.querySelectorAll("button")).find(button => button.textContent.trim() === ' + JSON.stringify(text) + ').click()')
  async function key(name) {
    const event = { key: name, code: name, windowsVirtualKeyCode: name === 'Enter' ? 13 : 27 }
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...event, ...(name === 'Enter' ? { text: '\r' } : {}) })
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...event })
  }
  const rowCount = () => evaluate('document.querySelectorAll(".dive-table tbody > tr:not(.dive-inline)").length')
  const waitText = text => waitFor(() => evaluate('document.body.innerText.includes(' + JSON.stringify(text) + ')'))
  async function select(label, value) {
    await evaluate('(() => { const field = Array.from(document.querySelectorAll(".dive-filters label")).find(label => label.firstChild.textContent === ' + JSON.stringify(label) + ').querySelector("select"); field.value = ' + JSON.stringify(value) + '; field.dispatchEvent(new Event("change", { bubbles: true })); })()')
  }
  async function geometry(width, height, content) {
    await viewport(width, height)
    const measurement = await evaluate(`(() => {
      const within = selector => {
        const element = document.querySelector(selector)
        if (!element) throw new Error('Missing geometry target ' + selector + ' in phase ' + window.phase)
        const r = element.getBoundingClientRect()
        return [Math.round(r.top),Math.round(r.bottom)]
      }
      return {overflow:document.documentElement.scrollWidth-innerWidth,
        scale:devicePixelRatio, controls:within('.dive-health + .dive-controls'),
        content:within(${JSON.stringify(content)}), feed:within('.dive-feed')}
    })()`)
    assert.equal(measurement.overflow, 0)
    assert.equal(measurement.scale, 1)
    if (width >= 1280) {
      assert(measurement.controls[1] <= height, JSON.stringify(measurement))
      assert(measurement.content[1] <= measurement.feed[1], JSON.stringify(measurement))
    }
    console.log('Geometry', width, height, content, JSON.stringify(measurement))
  }

  await viewport(1280, 720)
  await cdp('Page.navigate', { url: base })
  await waitFor(() => evaluate('Boolean(document.querySelector(".inventory button"))'))
  await evaluate(`(() => {
    const fetchOriginal = window.fetch
    window.phase = 'empty'
    window.calls = []
    const now = Date.now()
    const log = (text, stream = 'stdout', truncated = false) => ({text, stream, truncated, source_at: null})
    window.fetch = (url, options) => {
      if (!url.startsWith('/api/observe/')) return fetchOriginal(url, options)
      const request = new URL(url,location.href)
      const live = request.searchParams.has('logs')
      window.calls.push({id:request.pathname, live})
      if (!live && window.phase === 'empty') {
        return new Promise(resolve => { window.releaseMetadata = () => resolve(Response.json({
          observed_ms: now, overview: { state: 'running', started_at: null }, logs: null, processes: null, metrics: null
        })) })
      }
      if (window.phase === 'gone') return Promise.resolve(new Response(null,{status:404}))
      const record = log('<synthetic-output> original', 'stderr', true)
      let records = [record, ...Array.from({length:18},(_,index)=>log('fixture-' + index))]
      if (window.phase === 'empty') records = []
      if (window.phase === 'arrival') records.push(log('new synthetic line'))
      if (window.phase === 'expiry') records = Array.from({length:305},(_,index)=>log('retention-' + index))
      const logs = !live ? null : window.phase === 'gap' ? {status:'interrupted'}
        : {status:'available',data:{records,limited:window.phase==='expiry'}}
      return Promise.resolve(Response.json({
        observed_ms: now + (window.phase === 'arrival' ? 360000 : 0),
        overview:{created_at:null,started_at:null,state:'running'}, logs,
        processes: request.searchParams.has('processes') ? {status:'available', data:[{pid:42,parent:1,name:'fixture-worker',state:'S',started:null}]} : null, metrics:null
      }))
    }
  })()`)
  await click('.inventory button')
  assert.equal(await evaluate('document.activeElement.tagName'), 'H1')
  await caption('Explore')
  await waitText('Activity Explorer')
  await geometry(1280, 720, '.dive-empty')
  await geometry(1440, 900, '.dive-empty')
  await waitFor(() => evaluate('window.calls.length === 1'))
  assert.equal(await evaluate('window.calls[0].live'), false)
  await evaluate('window.releaseMetadata()')
  await waitText('Last known state: running')
  assert.equal(await rowCount(), 0)
  await evaluate('window.phase="initial"')
  await caption('Start monitoring')
  await waitText('<synthetic-output> original')
  await caption('Pause scrolling')
  await evaluate('document.querySelector(".dive-feed").scrollTop = 0')
  await geometry(1280, 720, '.dive-table tbody tr')
  await geometry(1440, 900, '.dive-table tbody tr')
  await geometry(760, 900, '.dive-table tbody tr')
  await geometry(320, 760, '.dive-table tbody tr')
  await viewport(1280, 720)
  assert.equal(await evaluate('Boolean(document.querySelector("synthetic-output"))'), false)
  const beforeDrill = await rowCount()
  assert.equal(beforeDrill, 19)
  await click('.dive-baseline summary')
  await caption('fixture-worker · PID 42')
  await waitText('Process seen in a Docker check')
  assert.match(await evaluate('document.querySelector(".dive-inspector").innerText'), /Parent PID 1/)
  await caption('Close Inspector')
  await click('.dive-summaries button:nth-child(2)')
  assert.equal(await rowCount(), 19)
  await select('Activity type', 'Lifecycle')
  assert.equal(await rowCount(), 0)
  await select('Activity type', 'Log')
  await select('Source', 'logs')
  await select('Status', 'stderr')
  await evaluate('document.querySelector(".dive-filters input").focus()')
  await cdp('Input.insertText', { text: 'original' })
  assert.equal(await rowCount(), 1)
  await evaluate('document.querySelector(".dive-expand").focus()')
  await key('Enter')
  await waitText('Scuba kept only part of this log line.')
  await evaluate('document.querySelector(".dive-inspect").focus()')
  const pageScroll = await evaluate('window.scrollY')
  await key('Enter')
  await waitText('Log output already in Docker’s log window')
  assert.equal(await evaluate('document.activeElement.textContent'), 'Inspector')
  assert.match(await evaluate('document.querySelector(".dive-inspector").innerText'), /no log timestamp/)
  assert.equal(await evaluate('document.querySelector(".dive-evidence").open'), false)
  await evaluate('window.phase="arrival"')
  await waitFor(() => evaluate('window.calls.length >= 3 && document.querySelector(".dive-feed-toolbar [role=status]").textContent.includes("1 of " + ' + (beforeDrill + 1) + ')'))
  assert.equal(await rowCount(), 1)
  await key('Escape')
  assert.equal(await evaluate('document.activeElement.className'), 'dive-inspect')
  assert.equal(await evaluate('window.scrollY'), pageScroll)
  await select('Time window', '5')
  assert.equal(await rowCount(), 0)
  await caption('Clear filters')
  assert.equal(await rowCount(), beforeDrill + 1)
  await caption('Follow latest')
  assert.equal(await evaluate('document.querySelector(".dive-feed").dataset.paused'), 'false')
  assert(await evaluate('(() => {const f=document.querySelector(".dive-feed");return f.scrollHeight-f.clientHeight-f.scrollTop<2})()'))
  await click('.dive-table tbody tr:nth-child(3) .dive-inspect')
  await evaluate('document.querySelector(".dive-feed").scrollTop=25;window.phase="gap"')
  await waitText('Source interruptions (1)')
  await click('.dive-gaps summary')
  await waitText('The Docker check was interrupted. Activity may be missing.')
  assert.equal(await evaluate('document.querySelector(".dive-feed").scrollTop'), 25)
  await evaluate('window.phase="expiry"')
  await waitText('This observation expired from the retained window.')
  assert.equal(await rowCount(), 300)
  await caption('Close Inspector')
  assert.equal(await evaluate('document.activeElement.textContent'), 'Activity Explorer')
  await evaluate('window.phase="gone"')
  await waitText('This container was removed.')
  assert.equal(await evaluate('Array.from(document.querySelectorAll("button")).find(b=>b.textContent==="Start monitoring").disabled'), true)
  assert.equal(await evaluate('new Set(window.calls.map(call=>call.id)).size'), 1)
  await caption('Tanks')
  await waitText('Tanks')
  assert.match(await evaluate('document.activeElement.id'), /^container-/)
  console.log('Explorer filters, scoped counts, inline details, Inspector, live arrivals, scroll, expiry, gaps, removal, and Surface passed')
} finally {
  socket?.close()
  if (chrome.exitCode === null) {
    chrome.kill('SIGTERM')
    const exited = once(chrome, 'exit')
    const force = setTimeout(() => chrome.kill('SIGKILL'), 3000)
    await exited
    clearTimeout(force)
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
