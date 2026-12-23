#!/usr/bin/env node
/**
 * Fake donsetch MCP daemon for tests: a real stdio JSON-RPC peer with
 * working tools, a bad tool name, per-call stderr noise, crash and
 * slow tools, and cancellation marker files so tests can assert the
 * server was really told to stop. A dedicated reader loop keeps
 * parsing stdin while a tool call is in flight, exactly like the
 * real donsetch server: cancellation is honoured mid-call.
 *
 * Env:
 *   FAKE_CANCEL_LOG  path written on notifications/cancelled
 *   FAKE_BOOT_LOG    path appended on every initialize
 *   FAKE_RAW_LOG     path appended with every inbound frame
 *   FAKE_ALL_LOG     path appended with every inbound method
 *   FAKE_SEARCH_ARGS_LOG  path appended with every web_search arguments object
 *   FAKE_URL_ARGS_LOG  path appended with every web_fetch / web_crawl arguments object
 *   FAKE_CRASH_LOG   path written with any uncaught exception
 */
import { appendFileSync, writeFileSync, existsSync } from 'node:fs'

if (process.argv[2] === 'doctor') {
  console.log('fake doctor ok')
  process.exit(0)
}

process.on('uncaughtException', (err) => {
  try {
    process.stderr.write('UNCAUGHT: ' + String(err?.stack ?? err) + '\n')
    writeFileSync(process.env.FAKE_CRASH_LOG ?? '/dev/null', String(err?.stack ?? err))
  } catch {
    // Nothing left to do.
  }
  process.exit(1)
})

const logLine = (envKey, text) => {
  if (!process.env[envKey]) return
  try {
    appendFileSync(process.env[envKey], text + '\n')
  } catch {
    // Logging must never break the protocol.
  }
}

const emit = (msg) => process.stdout.write(JSON.stringify(msg) + '\n')

const TOOLS = [
  { name: 'echo_tool', description: 'echoes text', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
  { name: 'fail_tool', description: 'always fails', inputSchema: { type: 'object', properties: {} } },
  { name: 'slow_tool', description: 'slow', inputSchema: { type: 'object', properties: {} } },
  { name: 'crash_tool', description: 'kills the server', inputSchema: { type: 'object', properties: {} } },
  { name: 'web_search', description: 'search the web', inputSchema: { type: 'object', properties: { query: { type: 'string' }, max_results: { type: 'number' } }, required: ['query'] } },
  {
    name: 'web_fetch',
    description: 'fetch one url or a batch',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' }, maxItems: 12 }],
          description: 'One http(s) URL, an S/L handle returned earlier, or an array of up to 12 URLs or handles for one batch read.',
        },
        max_chars: { type: 'number' },
      },
      required: ['url'],
    },
  },
  {
    name: 'web_crawl',
    description: 'crawl from one seed url',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'Seed http(s) URL to crawl from.' }, max_pages: { type: 'number' } }, required: ['url'] },
  },
  { name: 'has space!!', description: 'illegal name', inputSchema: { type: 'object', properties: {} } },
]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Reader half: parse newline frames into a message queue, handling
// cancellation inline so the consumer's blocked work can be unblocked.
const queue = []
const cancelledIds = new Set()
let queueWaiters = []
let buffer = ''

const parseLine = (line) => {
  if (!line.trim()) return
  logLine('FAKE_RAW_LOG', 'RAW: ' + line.slice(0, 200))
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  logLine('FAKE_ALL_LOG', msg.method)
  if (msg.method === 'notifications/cancelled') {
    const id = msg.params?.requestId
    if (typeof id === 'number') cancelledIds.add(id)
    logLine('FAKE_CANCEL_LOG', String(id ?? '?'))
    return // handled inline; the consumer does not need it
  }
  process.stderr.write('noise: handled ' + msg.method + '\n')
  queue.push(msg)
  const waiters = queueWaiters
  queueWaiters = []
  for (const w of waiters) w()
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  const lines = buffer.split('\n')
  buffer = lines.pop() ?? ''
  for (const line of lines) parseLine(line)
})
process.stdin.on('end', () => process.exit(0))

const nextMessage = () => {
  if (queue.length > 0) return Promise.resolve(queue.shift())
  return new Promise((resolve) => queueWaiters.push(() => resolve(queue.shift())))
}

async function handleCall(msg) {
  const name = msg.params?.name ?? ''
  if (name === 'echo_tool') {
    if (msg.params?.arguments?.text === 'fragment') {
      const reply = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '你好' }] } }) + '\n')
      const boundary = reply.indexOf('你') + 1
      process.stdout.write('null\n')
      process.stdout.write(reply.subarray(0, boundary))
      await sleep(50)
      process.stdout.write(reply.subarray(boundary))
      return
    }
    await sleep(50)
    emit({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'echo:' + (msg.params?.arguments?.text ?? '') }] } })
  } else if (name === 'web_fetch' || name === 'web_crawl') {
    const args = msg.params?.arguments ?? {}
    logLine('FAKE_URL_ARGS_LOG', JSON.stringify({ tool: name, args }))
    emit({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: name + ' ok: ' + JSON.stringify(args.url ?? null) }] } })
  } else if (name === 'web_search') {
    const args = msg.params?.arguments ?? {}
    logLine('FAKE_SEARCH_ARGS_LOG', JSON.stringify(args))
    const query = String(args.query ?? '')
    if (query === 'wait' && process.env.FAKE_RELEASE) {
      while (!existsSync(process.env.FAKE_RELEASE)) await sleep(10)
    }
    if (query.startsWith('fail')) {
      emit({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'search failed: no engines answered' }], isError: true } })
    } else {
      emit({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: '# Search results\n- example\n' }],
          structuredContent: {
            weak: false,
            results: [
              { rank: 1, url: 'https://example.com/a', handle: 'h1' },
              { rank: 2, url: 'https://example.com/b', handle: 'h2' },
            ],
          },
          _meta: {
            'com.donsetch/search-debug': {
              results: [
                { title: 'Example A', url: 'https://example.com/a', snippet: 'first snippet' },
                { title: 'Example B', url: 'https://example.com/b', snippet: 'second snippet' },
              ],
            },
          },
        },
      })
    }
  } else if (name === 'fail_tool') {
    emit({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'boom: upstream refused' }], isError: true } })
  } else if (name === 'slow_tool') {
    await sleep(4000)
    if (!cancelledIds.has(msg.id)) {
      emit({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'slow done' }] } })
    }
  } else if (name === 'crash_tool') {
    process.exit(7)
  } else {
    emit({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'unknown tool' }], isError: true } })
  }
}

// Consumer half: sequential framing, concurrent tool calls (the real
// donsetch server handles tools/call concurrently on tokio tasks).
for (;;) {
  const msg = await nextMessage()
  switch (msg.method) {
    case 'initialize': {
      logLine('FAKE_BOOT_LOG', 'boot')
      emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'donsetch', version: '9.9.9-test' } } })
      break
    }
    case 'notifications/initialized':
      break
    case 'tools/list':
      emit({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } })
      break
    case 'tools/call': {
      void handleCall(msg)
      break
    }
    case 'notifications/cancelled':
      break // handled inline by the reader
    default:
      break
  }
}