/**
 * Plugin-level tests: apply() against a minimal but true-to-contract
 * fake harness (ctx.tools registry with disposer semantics, ctx.effect
 * with real cleanup), a fake donsetch daemon, name sanitization, error
 * mapping, cancellation, crash recovery, the status-tool lifecycle,
 * the stringified-array url guard, and the live config-file watch
 * restart.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, utimesSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const { apply, donsetchConfigPath, donsetchKeysPath } = await import('../dist/index.js')
const { assertWireSchema, wireViolations } = await import('./wire-schema.mjs')

const HERE = dirname(fileURLToPath(import.meta.url))
const FAKE = join(HERE, 'fake-mcp-server.mjs')

let artifact
let cancelLog
let bootLog
let urlArgsLog
let homeDir

before(() => {
  artifact = mkdtempSync(join(tmpdir(), 'donsetch-dsh-apply-'))
  cancelLog = join(artifact, 'cancelled.log')
  bootLog = join(artifact, 'boot.log')
  urlArgsLog = join(artifact, 'url-args.log')
  homeDir = join(artifact, 'home')
  process.env.FAKE_CANCEL_LOG = cancelLog
  process.env.FAKE_ALL_LOG = join(artifact, 'all.log')
  process.env.FAKE_RAW_LOG = join(artifact, 'raw.log')
  process.env.FAKE_BOOT_LOG = bootLog
  process.env.FAKE_URL_ARGS_LOG = urlArgsLog
  if (process.platform === 'win32') {
    const wrapper = join(artifact, 'DonSeTch & tools.cmd')
    copyFileSync(join(HERE, 'fake-mcp-server.cmd'), wrapper)
    copyFileSync(FAKE, join(artifact, 'fake-mcp-server.mjs'))
    process.env.DONSETCH_BIN = wrapper
  } else process.env.DONSETCH_BIN = FAKE
  for (const key of ['DONSETCH_CONFIG', 'DONSETCH_CACHE_DIR', 'DONSETCH_PATHS__CACHE_DIR', 'DONSETCH_DSH_PREFIX', 'DONSETCH_NO_CONFIG_FILE']) {
    delete process.env[key]
  }
  process.env.DONSETCH_DSH_HOME = homeDir
  mkdirSync(dirname(donsetchConfigPath()), { recursive: true })
  writeFileSync(donsetchConfigPath(), '# initial config\n')
  mkdirSync(dirname(donsetchKeysPath()), { recursive: true })
  process.env.DONSETCH_DSH_AUTOUPDATE = 'off'
  chmodSync(FAKE, 0o755)
})

after(() => {
  delete process.env.FAKE_CANCEL_LOG
  delete process.env.FAKE_BOOT_LOG
  delete process.env.DONSETCH_BIN
  delete process.env.DONSETCH_DSH_HOME
  delete process.env.DONSETCH_DSH_AUTOUPDATE
  delete process.env.FAKE_URL_ARGS_LOG
  rmSync(artifact, { recursive: true, force: true })
})

/**
 * Assert one definition satisfies what the REAL registry requires of it.
 *
 * The earlier version of this oracle checked `parameters` against the
 * author-form rules, which is the wrong contract and is exactly why the
 * 11129 wire bug stayed green: register() never compiles parameters, so
 * the author form is precisely what must NOT arrive here.
 */
function assertRegistryClean(def, label) {
  const violations = []
  const wire = def.parameters
  const wireIssue = wireViolations(wire, `${label}.parameters`)[0]
  if (wireIssue !== undefined) violations.push(`parameters: ${wireIssue}`)
  if (typeof def.name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(def.name)) {
    violations.push(`name ${JSON.stringify(def.name)} is not a legal tool name`)
  }
  if (violations.length > 0) {
    throw new Error(`registry would reject ${label}: ${violations.join('; ')}`)
  }
}

test('apply: registers prefixed tools, skips invalid names and keeps status when healthy', async () => {
  const harness = makeHarness()
  apply(harness.ctx, { toolPrefix: 'ds', fallbackToPath: false, callTimeoutMs: 5000, bootTimeoutMs: 5000 })
  await harness.waitFor((h) => h.defs().some((d) => d.name === 'ds_echo_tool'), 8000)
  const names = harness.defs().map((d) => d.name)
  assert.ok(names.includes('ds_echo_tool'))
  assert.ok(names.includes('ds_fail_tool'))
  assert.ok(names.includes('ds_slow_tool'))
  assert.ok(names.includes('ds_crash_tool'))
  assert.ok(!names.includes('ds_has space!!'), 'illegal tool names must be skipped, not registered')

  // The status tool stays registered even when healthy: the agent
  // must always be able to self-diagnose.
  await harness.waitFor((h) => h.defs().some((d) => d.name === 'ds_status'), 8000)
  assert.ok(names.includes('ds_status'))

  // Execute the real echo tool through the plugin path.
  const echo = findDef(harness, 'ds_echo_tool')
  const result = await echo.execute({ text: 'native' }, { signal: new AbortController().signal })
  assert.equal(result.content[0].text, 'echo:native')

  // The real registry invokes output.render(args, value): assert the
  // rendering reads the VALUE slot. A render that reads its first
  // parameter renders the call args and destroys every tool result:
  // this is the regression test for exactly that class of bug.
  const rendered = harness.render('ds_echo_tool', { text: 'native' })
  assert.equal(rendered[0].text, 'echo:native')

  // Error mapping: server isError becomes a thrown Error.
  const fail = findDef(harness, 'ds_fail_tool')
  await assert.rejects(() => fail.execute({}, { signal: new AbortController().signal }), /boom: upstream refused/)

  const image = { type: 'image', mimeType: 'image/png', data: 'A'.repeat(100000) }
  const renderedImage = echo.output.render({}, { content: [image], structuredContent: { path: 'capture.png' } })
  assert.deepEqual(renderedImage, [{ type: 'text', text: 'Image saved to capture.png' }])

  // Presentation cards exist for the native feel.
  const view = echo.presentCall({ text: 'hello' })
  assert.equal(view.card, 'generic')
  assert.match(view.title, /ds_echo_tool/)
  await harness.dispose()
})

test('apply: cancellation reaches the real server and settles the call', async () => {
  const harness = makeHarness()
  apply(harness.ctx, { toolPrefix: 'ds', fallbackToPath: false, callTimeoutMs: 20000 })
  await harness.waitFor((h) => h.defs().some((d) => d.name === 'ds_slow_tool'), 8000)
  const slow = findDef(harness, 'ds_slow_tool')
  const ac = new AbortController()
  const pr = slow.execute({}, { signal: ac.signal })
  setTimeout(() => ac.abort(), 120)
  await assert.rejects(pr, /cancelled/)
  await new Promise((r) => setTimeout(r, 250))
  const allLogPath = join(artifact, 'all.log')
  const allSeen = existsSync(allLogPath) ? readFileSync(allLogPath, 'utf8') : '(no all.log)'; const rawSeen = existsSync(join(artifact, 'raw.log')) ? readFileSync(join(artifact, 'raw.log'), 'utf8') : '(no raw)'
  assert.ok(existsSync(cancelLog), `abort must forward notifications/cancelled to the daemon; daemon saw: ${allSeen} RAW: ${rawSeen}`)
  assert.ok(readFileSync(cancelLog, 'utf8').trim().length > 0)
  await harness.dispose()
})

test('apply: daemon crash rejects the in-flight call and the next call revives cleanly', async () => {
  const harness = makeHarness()
  apply(harness.ctx, { toolPrefix: 'ds', fallbackToPath: false, callTimeoutMs: 20000 })
  await harness.waitFor((h) => h.defs().some((d) => d.name === 'ds_crash_tool'), 8000)
  const crash = findDef(harness, 'ds_crash_tool')
  await assert.rejects(() => crash.execute({}, { signal: new AbortController().signal }), /exited|not running|unavailable/)

  const echo = findDef(harness, 'ds_echo_tool')
  for (let i = 0; i < 30; i++) {
    try {
      const result = await echo.execute({ text: 'revived' }, { signal: new AbortController().signal })
      assert.equal(result.content[0].text, 'echo:revived')
      await harness.dispose()
      return
    } catch {
      await new Promise((r) => setTimeout(r, 200))
    }
  }
  assert.fail('daemon never revived after crash')
})

test('apply: live config file change restarts the daemon (boot count), tools stay registered', async () => {
  const harness = makeHarness()
  apply(harness.ctx, { toolPrefix: 'ds', fallbackToPath: false, callTimeoutMs: 20000 })
  try {
    await harness.waitFor((h) => h.defs().some((d) => d.name === 'ds_echo_tool'), 8000)
    const previous = findDef(harness, 'ds_echo_tool')
    const bootsBefore = bootCount()
    const now = new Date()
    utimesSync(donsetchConfigPath(), now, now)
    // The previous tool can serve requests until the new daemon is ready.
    await harness.waitFor((h) => h.defs().some((d) => d.name === 'ds_echo_tool' && d !== previous), 12000)
    const echo = findDef(harness, 'ds_echo_tool')
    const result = await echo.execute({ text: 'after-swap' }, { signal: new AbortController().signal })
    assert.equal(result.content[0].text, 'echo:after-swap')
    // Exactly one extra boot: the config-triggered daemon swap.
    assert.equal(bootCount(), bootsBefore + 1)
    // Tools remain registered after the swap, and status reports running
    // state without accumulating duplicate-tool registration failures.
    assert.ok(harness.defs().some((d) => d.name === 'ds_echo_tool'))
    const statusDef = findDef(harness, 'ds_status')
    const statusOut = await statusDef.execute({}, { signal: new AbortController().signal })
    const statusText = statusOut.content[0].text
    assert.doesNotMatch(statusText, /daemon starting in background/, 'booted daemon must not report starting state')
    assert.match(statusText, /state: daemon running/)
    assert.match(statusText, /fake doctor ok/)
    assert.doesNotMatch(statusText, /skipping duplicate tool name/, 'restart must refresh tools without duplicate errors')
    assert.match(statusText, /registration failures \(1\):/, 'only the genuinely invalid tool name should be recorded')
  } finally {
    await harness.dispose()
  }
})

test('apply: dispose tears the daemon down and leaves no orphan children', async () => {
  const harness = makeHarness()
  apply(harness.ctx, { toolPrefix: 'ds', fallbackToPath: false })
  await harness.waitFor((h) => h.defs().some((d) => d.name === 'ds_echo_tool'), 8000)
  const echo = findDef(harness, 'ds_echo_tool')
  const before = await echo.execute({ text: 'x' }, { signal: new AbortController().signal })
  assert.equal(before.content[0].text, 'echo:x')
  await harness.dispose()
  if (process.platform === 'win32') return // ps oracle is POSIX-only; linux leg covers orphan discipline
  const { spawnSync } = await import('node:child_process')
  // Scoped to THIS process's children: other test files run concurrently
  // and hold their own fake daemons, so a system-wide count (the old
  // `pgrep -fc fake-mcp-server`) counted their live children, not ours,
  // and failed spuriously.
  const count = () => {
    const out = spawnSync('ps', ['-eo', 'ppid,args'], { encoding: 'utf8' }).stdout
    return out.split('\n').filter((line) => {
      const t = line.trim()
      return t.startsWith(`${process.pid} `) && t.includes('fake-mcp-server')
    }).length
  }
  let left = count()
  for (let i = 0; i < 20 && left !== 0; i++) {
    await new Promise((r) => setTimeout(r, 200))
    left = count()
  }
  assert.equal(left, 0, 'dispose must kill the daemon child, no orphan may survive')
})

test('apply: every registered tool carries a JSON Schema document, not the author form', async () => {
  const harness = makeHarness()
  apply(harness.ctx, { toolPrefix: 'ds', fallbackToPath: false, callTimeoutMs: 5000, bootTimeoutMs: 5000 })
  await harness.waitFor((h) => h.defs().some((d) => d.name === 'ds_echo_tool'), 8000)
  await harness.waitFor((h) => h.defs().some((d) => d.name === 'ds_status'), 8000)
  const defs = harness.defs()
  assert.ok(defs.length > 0)
  for (const def of defs) {
    assertWireSchema(def.parameters, def.name)
  }
  // The daemon-backed tools must keep their real parameters (not degrade).
  const echo = defs.find((d) => d.name === 'ds_echo_tool')
  assert.ok(Object.keys(echo.parameters.properties).length > 0, 'echo tool must expose its parameters')
  // The status tool has no parameters: still a legal empty object schema.
  const status = defs.find((d) => d.name === 'ds_status')
  assert.deepEqual(status.parameters, { type: 'object', properties: {} })
  await harness.dispose()
})

test('apply: a stringified-array url is rejected at the boundary, before the daemon', async () => {
  const harness = makeHarness()
  apply(harness.ctx, { toolPrefix: 'ds', fallbackToPath: false, callTimeoutMs: 5000, bootTimeoutMs: 5000 })
  await harness.waitFor((h) => h.defs().some((d) => d.name === 'ds_web_fetch'), 8000)
  await harness.waitFor((h) => h.defs().some((d) => d.name === 'ds_web_crawl'), 8000)
  const fetchTool = findDef(harness, 'ds_web_fetch')
  const crawlTool = findDef(harness, 'ds_web_crawl')
  const run = (def, args) => def.execute(args, { signal: new AbortController().signal })
  const seen = () => (existsSync(urlArgsLog) ? readFileSync(urlArgsLog, 'utf8') : '')

  // The value that started this: one scalar that LOOKS like a list. The
  // error must name the shape and the fix, and the daemon must never be
  // told about the call at all.
  await assert.rejects(
    () => run(fetchTool, { url: '[S88c0S5zH, SGsKUg6Lx]', max_chars: 6000 }),
    /url looks like a stringified array[\s\S]*pass a real JSON array, or one http\(s\) URL\/handle per call/,
  )
  assert.ok(!seen().includes('S88c0S5zH'), `the guard must fire before the daemon; daemon saw: ${seen() || '(nothing)'}`)

  // A single-url tool gets the same guard with the wording it can act on.
  await assert.rejects(
    () => run(crawlTool, { url: '[https://a.test, https://b.test]' }),
    /ds_web_crawl takes one http\(s\) URL or handle per call/,
  )
  assert.ok(!seen().includes('https://a.test'), 'a rejected crawl must not reach the daemon either')

  // Legal shapes pass through untouched: the real batch form, a plain
  // url, an IPv6 literal (brackets AFTER the scheme), and a handle.
  const batch = await run(fetchTool, { url: ['https://a.test', 'https://b.test'] })
  assert.match(batch.content[0].text, /web_fetch ok: \["https:\/\/a.test","https:\/\/b.test"\]/)
  const v6 = await run(fetchTool, { url: 'http://[::1]:8080/x' })
  assert.match(v6.content[0].text, /http:\/\/\[::1\]:8080\/x/)
  const handle = await run(fetchTool, { url: 'S88c0S5zH' })
  assert.match(handle.content[0].text, /S88c0S5zH/)
  const seed = await run(crawlTool, { url: 'https://a.test', max_pages: 2 })
  assert.match(seed.content[0].text, /web_crawl ok: "https:\/\/a.test"/)
  assert.ok(seen().includes('"tool":"web_fetch"'), 'legal calls must reach the daemon')
  await harness.dispose()
})

test('wire oracle: the author form is rejected, the projected form is accepted', () => {
  // Guard the guard: this is the exact confusion that shipped 11129.
  const authorForm = { url: { type: 'string', required: true } }
  assert.notEqual(wireViolations(authorForm)[0], undefined, 'a bare property map must be flagged')
  assert.deepEqual(wireViolations({ type: 'object', properties: { url: { type: 'string' } }, required: ['url'] }), [])
  assert.notEqual(
    wireViolations({ type: 'object', properties: { a: { type: 'object', properties: { b: { type: 'string', required: true } } } } })[0],
    undefined,
    'a nested boolean required must be flagged',
  )
  assert.notEqual(
    wireViolations({ type: 'object', properties: { a: { type: 'string', required: true } } })[0],
    undefined,
    'required is only supported on an object node',
  )
  // `{}` is legal JSON Schema (it constrains nothing) but is not a legal
  // parameter ROOT: providers need an object schema to accept any tool call.
  assert.deepEqual(wireViolations({}), [], 'the subset itself permits an empty schema')
  assert.throws(() => assertWireSchema({}, 'status tool'), /root must be an object schema/)
})

function bootCount() {
  if (!existsSync(bootLog)) return 0
  return readFileSync(bootLog, 'utf8').trim().split('\n').filter(Boolean).length
}

function findDef(harness, name) {
  const def = harness.defs().find((d) => d.name === name)
  assert.ok(def, `tool ${name} must be registered`)
  return def
}

function makeHarness() {
  const all = new Map()
  const disposers = []
  const ctx = {
    tools: {
      register(def) {
        // Mirror the real dsh registry: reject definitions whose
        // schemas sit outside the enforced subset.
        assertRegistryClean(def, def.name)
        all.set(def.name, def)
        return () => {
          all.delete(def.name)
        }
      },
    },
    effect(scope) {
      let disposer = undefined
      try {
        disposer = scope()
      } catch (err) {
        console.error('effect scope failed:', err)
      }
      disposers.push(async () => {
        if (typeof disposer === 'function') await disposer()
      })
      return { dispose: () => undefined }
    },
    on() {
      return () => undefined
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  }
  return {
    ctx,
    defs: () => [...all.values()],
    waitFor(cond, timeoutMs) {
      return new Promise((resolve, reject) => {
        const start = Date.now()
        const timer = setInterval(() => {
          let value
          try {
            value = cond(this)
          } catch {
            value = undefined
          }
          if (value) {
            clearInterval(timer)
            resolve(value)
          } else if (Date.now() - start > timeoutMs) {
            clearInterval(timer)
            reject(new Error(`condition not met within ${timeoutMs}ms; tools: ${[...all.keys()].join(', ')}`))
          }
        }, 60)
      })
    },
    /** Render the tool result the way the real registry does: render(args, value). */
    render(name, args) {
      const searchable = all.get(name)
      assert.ok(searchable, `tool ${name} must be registered`)
      const envelope = { content: [{ type: 'text', text: `placeholder-${name}` }] }
      // Fake daemon echo envelope matching the fake MCP server's shape.
      const value = { content: [{ type: 'text', text: `echo:${args?.text ?? 'x'}` }] }
      return searchable.output.render(args, value)
    },
    dispose: async () => {
      for (const d of disposers.splice(0)) await d()
    },
  }
}

test('config paths match the CLI and honor its environment overrides', () => {
  const previous = { config: process.env.DONSETCH_CONFIG, cache: process.env.DONSETCH_CACHE_DIR }
  try {
    delete process.env.DONSETCH_CONFIG
    assert.match(donsetchConfigPath(), /donsetch[\\/]donsetch\.toml$/)
    process.env.DONSETCH_CONFIG = join(homeDir, 'custom.toml')
    process.env.DONSETCH_CACHE_DIR = join(homeDir, 'custom-cache')
    assert.equal(donsetchConfigPath(), process.env.DONSETCH_CONFIG)
    assert.equal(donsetchKeysPath(), join(process.env.DONSETCH_CACHE_DIR, 'byok-keys.json'))
  } finally {
    if (previous.config === undefined) delete process.env.DONSETCH_CONFIG
    else process.env.DONSETCH_CONFIG = previous.config
    if (previous.cache === undefined) delete process.env.DONSETCH_CACHE_DIR
    else process.env.DONSETCH_CACHE_DIR = previous.cache
  }
})
