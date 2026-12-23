import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

import { apply } from '../dist/index.js'
import { binaryAt, checkForUpdate, installedVersions, PLATFORM, resolveBinary } from '../dist/binary.js'
import { startUpdates } from '../dist/updates.js'

const delay = globalThis.setTimeout
const sleep = (ms) => new Promise((resolve) => delay(resolve, ms))
const hour = 3600_000

async function until(probe) {
  for (let n = 0; n < 500; n++) {
    if (await probe()) return
    await sleep(15)
  }
  assert.fail('timed out: ' + probe)
}

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-updates-'))
  const settings = {
    home,
    tag: 'v5.5.10',
    requests: [],
    releaseStatus: 200,
    searchLog: join(home, 'search.log'),
    bootLog: join(home, 'boot.log'),
    releaseSearch: join(home, 'release-search'),
  }
  const server = createServer((req, res) => {
    settings.requests.push(req.url)
    if (req.url === '/releases/latest') {
      res.writeHead(settings.releaseStatus)
      res.end(JSON.stringify({ tag_name: settings.tag }))
    } else if (req.url === '/releases?per_page=10') {
      res.end(
        JSON.stringify([
          { tag_name: 'v5.5.9' },
          { tag_name: 'bad' },
          { tag_name: 'v5.6.0-rc.1' },
          { draft: true, tag_name: 'v8.0.0' },
        ]),
      )
    } else if (req.url === '/v5.5.10/' + PLATFORM.asset + '.sha256') {
      res.end(settings.sha + '  ' + PLATFORM.asset + '\n')
    } else if (req.url === '/v5.5.10/' + PLATFORM.asset) {
      settings.send = () => res.end(settings.archive)
      if (!settings.hold) settings.send()
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const env = {
    DONSETCH_DSH_CACHE_DIR: home,
    DONSETCH_DSH_HOME: home,
    DONSETCH_DSH_API_BASE: base,
    DONSETCH_DSH_RELEASES_BASE: base,
    FAKE_BOOT_LOG: settings.bootLog,
    FAKE_SEARCH_ARGS_LOG: settings.searchLog,
    FAKE_RELEASE: settings.releaseSearch,
    DONSETCH_DSH_AUTOUPDATE: undefined,
    DONSETCH_BIN: undefined,
    DONSETCH_DSH_CHANNEL: undefined,
    DONSETCH_DSH_PREFIX: undefined,
    DONSETCH_CONFIG: undefined,
    DONSETCH_NO_CONFIG_FILE: undefined,
  }
  const prev = { ...process.env }
  const assign = (values) => {
    for (const key of Object.keys(env)) {
      if (values[key] === undefined) delete process.env[key]
      else process.env[key] = values[key]
    }
  }
  assign(env)
  t.after(async () => {
    await settings.handle?.dispose()
    assign(prev)
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    rmSync(home, { recursive: true, force: true })
  })
  return settings
}

test('release discovery normalizes tags, persists per-channel throttles and picks the highest published version', async (t) => {
  const f = await fixture(t)
  const first = await checkForUpdate('5.5.7', 'stable', 24)
  assert.equal(first.latest, '5.5.10')
  assert.ok(first.newer)
  const cached = await checkForUpdate('v5.5.10', 'stable', 24)
  assert.equal(cached.newer, false)
  assert.deepEqual(f.requests, ['/releases/latest'])
  const preview = await checkForUpdate('5.5.7', 'latest', 24)
  assert.equal(preview.latest, '5.6.0-rc.1')
  assert.equal(f.requests.length, 2)
  f.tag = preview.latest
  await assert.rejects(checkForUpdate('5.5.7', 'stable', 0), /no valid stable/)
  f.tag = 'vv5.6.0'
  await assert.rejects(checkForUpdate('5.5.7', 'stable', 0), /no valid stable/)
})

test('a long-running host checks again, survives API failure, and stops on unload', async (t) => {
  const f = await fixture(t)
  const stop = new AbortController()
  t.after(() => stop.abort())
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const report = startUpdates({
    signal: stop.signal,
    channel: 'stable',
    updateIntervalHours: 24,
    current: async () => '5.5.10',
    warn() {},
    activate: async () => assert.fail('already current'),
  })
  const has = (text) => report().join('\n').includes(text)
  await until(() => has('auto-update: idle'))
  f.releaseStatus = 503
  t.mock.timers.tick(24 * hour - 1)
  assert.equal(f.requests.length, 1)
  t.mock.timers.tick(1)
  await until(() => has('HTTP 503'))
  f.releaseStatus = 200
  t.mock.timers.tick(hour)
  await until(() => has('auto-update: idle'))
  assert.ok(has('last update error: none'))
  assert.equal(f.requests.length, 3)
  stop.abort()
  t.mock.timers.tick(24 * hour)
  await sleep(25)
  assert.equal(f.requests.length, 3)
})

test('a 30-day setting is split across timers and resumes from the persisted check', async (t) => {
  const f = await fixture(t)
  const stop = new AbortController()
  t.after(() => stop.abort())
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  await checkForUpdate('5.5.10', 'stable', 720)
  t.mock.timers.tick(12 * hour)
  const report = startUpdates({
    signal: stop.signal,
    channel: 'stable',
    updateIntervalHours: 720,
    current: async () => '5.5.10',
    warn() {},
    activate: async () => {},
  })
  await until(() => report()[0].includes('idle'))
  t.mock.timers.tick(2_147_483_647)
  await sleep(15)
  assert.equal(f.requests.length, 1)
  t.mock.timers.tick(708 * hour - 2_147_483_647)
  await until(() => f.requests.length === 2 && report()[0].includes('idle'))
})

function serveUpdate(f, version, { omitScreenshot = false } = {}) {
  const script = readFileSync(new URL('./fake-mcp-server.mjs', import.meta.url), 'utf8').replace(
    'tools: TOOLS',
    "tools: TOOLS.filter(tool => !tool.name.includes(' '))",
  )
  const initial = binaryAt('5.5.7')
  mkdirSync(dirname(initial), { recursive: true })
  const complete = script.replace('tools: TOOLS.filter', "tools: [...TOOLS, { name: 'web_screenshot' }].filter")
  writeFileSync(initial, complete.replace('9.9.9-test', '5.5.7'), { mode: 0o755 })
  const candidate = omitScreenshot ? script : complete
  writeFileSync(join(f.home, 'donsetch'), candidate.replace('9.9.9-test', version), { mode: 0o755 })
  f.archive = execFileSync('tar', ['-czf', '-', '-C', f.home, 'donsetch'])
  f.sha = createHash('sha256').update(f.archive).digest('hex')
}

function start(f, options = {}) {
  const tools = new Map()
  const ctx = {
    effect(run) {
      run()
    },
    tools: {
      register(tool) {
        if (tool.name === f.rejectOnce) {
          f.rejectOnce = undefined
          throw new Error('registry temporarily unavailable')
        }
        assert(!tools.has(tool.name))
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    get() {
      return {
        registerSearchProvider(provider) {
          f.provider = provider
          return () => {
            f.provider = undefined
          }
        },
      }
    },
  }
  f.handle = apply(ctx, { pinnedVersion: 'v5.5.7', fallbackToPath: false, ...options })
  f.status = async () => (await tools.get('donsetch_status').execute({})).content[0].text
  f.echo = async () => (await tools.get('donsetch_echo_tool').execute({ text: 'ok' }, {})).content[0].text
}

// A shebang fixture cannot impersonate a Windows PE executable. Windows CI
// uses the actual native release for provisioning and live calls.
const posix = { skip: process.platform === 'win32', timeout: 20000 }

test('an update downloaded mid-search waits for native and registered calls, then switches once', posix, async (t) => {
  const f = await fixture(t)
  serveUpdate(f, '5.5.10')
  f.hold = true
  start(f)
  await until(() => f.send)
  const search = f.provider.search({ query: 'wait' })
  await until(() => existsSync(f.searchLog))
  f.send()
  await until(async () => (await f.status()).includes('waiting for a safe restart'))
  const pending = await f.status()
  assert.match(pending, /pending update: v5\.5\.10/)
  assert.match(pending, /donsetch version: 5\.5\.7/)
  assert.equal(await f.echo(), 'echo:ok')
  writeFileSync(f.releaseSearch, '')
  assert.equal((await search).sources.length, 2)
  await until(async () => (await f.status()).includes('auto-update: idle'))
  assert.match(await f.status(), /donsetch version: 5\.5\.10/)
  assert.equal(readFileSync(f.bootLog, 'utf8'), 'boot\nboot\n')
  assert.equal((await resolveBinary('5.5.7', false)).version, '5.5.10')
  assert.deepEqual(f.requests, [
    '/releases/latest',
    '/v5.5.10/' + PLATFORM.asset + '.sha256',
    '/v5.5.10/' + PLATFORM.asset,
  ])
})

test('a bad replacement never displaces the old daemon or wins the next boot', posix, async (t) => {
  const f = await fixture(t)
  serveUpdate(f, '5.5.9')
  start(f)
  await until(async () => (await f.status()).includes('expected donsetch v5.5.10'))
  assert.match(await f.status(), /donsetch version: 5\.5\.7/)
  assert.equal(await f.echo(), 'echo:ok')
  assert.equal((await resolveBinary('5.5.7', false)).version, '5.5.7')
  assert.equal(installedVersions().length, 1)
})

test('an update cannot silently drop the screenshot tool', posix, async (t) => {
  const f = await fixture(t)
  serveUpdate(f, '5.5.10', { omitScreenshot: true })
  start(f)
  await until(async () => (await f.status()).includes('new daemon is missing web_screenshot'))
  assert.match(await f.status(), /donsetch_web_screenshot/)
  assert.equal(await f.echo(), 'echo:ok')
  assert.equal(installedVersions().length, 1)
})

test('registry failure midway through a swap restores the original tools', posix, async (t) => {
  const f = await fixture(t)
  serveUpdate(f, '5.5.10')
  f.hold = true
  start(f)
  await until(() => f.send)
  f.rejectOnce = 'donsetch_web_search'
  f.send()
  await until(async () => (await f.status()).includes('daemon tool registration failed'))
  const status = await f.status()
  assert.match(status, /donsetch version: 5\.5\.7/)
  assert.match(status, /donsetch_web_search/)
  assert.doesNotMatch(status, /registration failures/)
  assert.equal(await f.echo(), 'echo:ok')
  assert.equal(installedVersions().length, 1)
})

test('dispose aborts a stalled download and never activates a late update', posix, async (t) => {
  const f = await fixture(t)
  serveUpdate(f, '5.5.10')
  f.hold = true
  start(f)
  await until(() => f.send)
  await f.handle.dispose()
  await until(() => !existsSync(join(f.home, '.install.lock')))
  assert.equal(f.provider, undefined)
  assert.deepEqual(
    readdirSync(f.home).filter((x) => x.startsWith('.tmp-')),
    [],
  )
  assert.equal(readFileSync(f.bootLog, 'utf8'), 'boot\n')
})

test('both opt-out modes make no release API calls and start exactly one daemon', posix, async (t) => {
  const f = await fixture(t)
  serveUpdate(f, '5.5.10')
  start(f, { autoUpdate: false })
  await until(() => existsSync(f.bootLog))
  await f.handle.dispose()
  process.env.DONSETCH_BIN = binaryAt('5.5.7')
  start(f)
  await until(async () => (await f.status()).includes('daemon running via DONSETCH_BIN'))
  assert.match(await f.status(), /auto-update: off/)
  assert.equal(readFileSync(f.bootLog, 'utf8'), 'boot\nboot\n')
  assert.deepEqual(f.requests, [])
})
