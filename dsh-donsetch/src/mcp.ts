/**
 * MCP JSON-RPC 2.0 client over stdio, speaking to a supervised
 * `donsetch mcp` child process. Ported from the battle-tested
 * donsetch pi-extension with the same discipline: newline-delimited
 * frames, per-request timeouts, real cancellation (the server gets
 * notifications/cancelled and the in-flight work actually stops),
 * EPIPE-safe streams, and stderr isolation.
 */

import { spawn, type ChildProcess } from 'node:child_process'

import { PLUGIN_VERSION } from './version.js'

const PROTOCOL_VERSION = '2024-11-05'
// Match the daemon's stdin limit. Responses can also include screenshots.
const MAX_REQUEST = 16 * 1024 * 1024
const MAX_RESPONSE = 64 * 1024 * 1024

export interface McpTool {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

export interface McpResult {
  content?: Array<{ type?: string; text?: string; [key: string]: unknown } & Record<string, unknown>>
  isError?: boolean
  [key: string]: unknown
}

interface Pending {
  resolve(value: unknown): void
  reject(err: Error): void
  timer: ReturnType<typeof setTimeout>
}

export interface McpOptions {
  /** Command argv for the donsetch binary, e.g. [bin, 'mcp']. */
  cmd: string[]
  callTimeoutMs: number
  bootTimeoutMs: number
  cwd?: string
  /** Test seam: extra env vars. */
  env?: NodeJS.ProcessEnv
}

/** The Rust CLI treats unrelated DONSETCH_* variables as config warnings. */
export function daemonEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const name of Object.keys(env)) {
    if (name.startsWith('DONSETCH_DSH_') || name === 'DONSETCH_BIN') delete env[name]
  }
  return env
}

/** Native binaries run directly. Windows batch wrappers require cmd.exe.
 * Pass the path through one quoted environment expansion, with delayed
 * expansion off. Only fixed subcommands ever enter the command string. */
export function daemonCommand(cmd: string[], env: NodeJS.ProcessEnv = daemonEnv()) {
  const [file, ...args] = cmd
  if (!file) throw new Error('missing donsetch executable')
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(file)) {
    return { file, args, options: { env } }
  }
  const [action] = args
  if (args.length !== 1 || (action !== 'mcp' && action !== 'doctor') || /["\r\n]/.test(file)) {
    throw new Error('invalid donsetch wrapper command')
  }
  if (!process.env.ComSpec) throw new Error('running a Windows batch wrapper requires ComSpec')
  return {
    file: process.env.ComSpec,
    args: ['/d', '/v:off', '/s', '/c', `""%DSH_DONSETCH_WRAPPER%" ${action}"`],
    options: { env: { ...env, DSH_DONSETCH_WRAPPER: file }, windowsVerbatimArguments: true },
  }
}

/**
 * The MCP client owns ONE child process at a time. start() spawns and
 * initializes; after an exit the client resets to the stopped state
 * and every in-flight request is rejected with an exit error. Callers
 * restarted via start() later get a fresh child.
 */
export class McpClient {
  readonly tools: McpTool[] = []
  serverVersion: string | null = null
  lastError: string | null = null

  private readonly opts: McpOptions
  private proc: ChildProcess | null = null
  private nextId = 1
  private pending = new Map<number, Pending>()
  private buffer = ''
  private stderrTail = ''
  private starting: Promise<void> | null = null

  constructor(options: McpOptions) {
    this.opts = options
  }

  get running(): boolean {
    return this.proc !== null && !this.proc.killed && this.proc.exitCode === null && this.proc.signalCode === null
  }

  get healthy(): boolean {
    return this.running && this.proc?.stdin !== null && this.proc?.stdin?.writable === true
  }

  /** Fail locally instead of leaving an over-limit frame without a matching reply. */
  private write(msg: unknown): void {
    if (!this.proc?.stdin?.writable) {
      throw new Error('donsetch MCP server is not running')
    }
    const frame = JSON.stringify(msg)
    if (Buffer.byteLength(frame) > MAX_REQUEST) throw new Error('donsetch MCP request exceeds 16 MiB')
    this.proc.stdin.write(frame + '\n')
  }

  private makeRequest(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('donsetch call cancelled'))
      if (!this.healthy) {
        reject(new Error('donsetch MCP server is not running'))
        return
      }
      const id = this.nextId++
      const cancel = (reason: string, message: string): void => {
        if (!this.pending.delete(id)) return
        if (method === 'tools/call' && this.healthy) {
          try {
            this.write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason } })
          } catch (err) {
            this.lastError = `cancellation failed: ${(err as Error).message}`
          }
        }
        entry.reject(new Error(message))
      }
      const onAbort = () => cancel('client aborted', 'donsetch call cancelled')
      const finish = () => {
        clearTimeout(entry.timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const entry: Pending = {
        resolve: (v) => { finish(); resolve(v) },
        reject: (err) => { finish(); reject(err) },
        timer: setTimeout(() => cancel('client timed out', `donsetch MCP request timed out after ${timeoutMs}ms: ${method}`), timeoutMs),
      }
      this.pending.set(id, entry)
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        this.write({ jsonrpc: '2.0', id, method, params })
      } catch (err) {
        this.pending.delete(id)
        entry.reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  /** Spawn a fresh child, handshake, and pull tools/list. */
  start(): Promise<void> {
    if (this.starting) return this.starting
    if (this.healthy) return Promise.resolve()
    this.starting = this.launch().finally(() => { this.starting = null })
    return this.starting
  }

  private launch(): Promise<void> {
    this.tools.length = 0
    this.serverVersion = null
    this.lastError = null
    this.buffer = ''
    this.stderrTail = ''

    return new Promise((resolve, reject) => {
      let proc: ChildProcess
      try {
        // The daemon must never inherit a node test-runner context:
        // spawned inside `node --test` those vars make node children
        // behave as test processes and exit immediately.
        const env = { ...daemonEnv(), ...this.opts.env }
        const underTestRunner = env.NODE_TEST_CONTEXT !== undefined || env.NODE_V8_COVERAGE !== undefined
        delete env.NODE_TEST_CONTEXT
        delete env.NODE_V8_COVERAGE
        if (underTestRunner) delete env.NODE_OPTIONS
        const command = daemonCommand(this.opts.cmd, env)
        proc = spawn(command.file, command.args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          cwd: this.opts.cwd,
          windowsHide: true,
          ...command.options,
        })
      } catch (err) {
        reject(new Error(`failed to spawn donsetch: ${err instanceof Error ? err.message : String(err)}`))
        return
      }
      this.proc = proc

      const fail = (err: Error): void => {
        if (this.proc !== proc) return
        this.proc = null
        this.lastError = err.message
        this.rejectPending(err)
        if (proc.exitCode === null && proc.signalCode === null && proc.pid) proc.kill('SIGKILL')
      }
      proc.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
        if (this.proc !== proc) return
        this.buffer += chunk
        if (this.buffer.length > MAX_RESPONSE) return fail(new Error('oversized MCP response'))
        const lines = this.buffer.split('\n')
        this.buffer = lines.pop() ?? ''
        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed) continue
          let msg: { id?: unknown; error?: { message?: unknown }; result?: unknown }
          try {
            msg = JSON.parse(trimmed)
          } catch {
            // Non-JSON on stdout is not protocol; ignore.
            continue
          }
          if (msg && typeof msg.id === 'number' && this.pending.has(msg.id)) {
            const entry = this.pending.get(msg.id)!
            this.pending.delete(msg.id)
            if (msg.error) {
              const message =
                msg.error && typeof msg.error === 'object' && typeof msg.error.message === 'string'
                  ? msg.error.message
                  : 'MCP error'
              entry.reject(new Error(message))
            } else {
              if (!msg.result || typeof msg.result !== 'object' || Array.isArray(msg.result)) {
                entry.reject(new Error('invalid donsetch MCP response'))
              } else {
                entry.resolve(msg.result)
              }
            }
          }
        }
      })

      proc.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
        if (this.proc === proc) this.stderrTail = (this.stderrTail + chunk).slice(-8192)
      })
      proc.on('error', fail)
      proc.on('exit', (code, signal) => {
        const detail = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`
        fail(new Error(`donsetch MCP server exited (${detail})`))
      })
      const onStreamError = (err: NodeJS.ErrnoException): void => {
        fail(new Error(`donsetch MCP stream error: ${err.code ?? err.message}`))
      }
      proc.stdin?.on('error', onStreamError)
      proc.stdout?.on('error', onStreamError)
      proc.stderr?.on('error', onStreamError)

      void this.initialize()
        .then(() => this.listTools())
        .then((tools) => {
          if (this.proc !== proc || !tools.length) throw new Error('donsetch MCP server provided no tools')
          this.tools.push(...tools)
          resolve()
        })
        .catch((err) => {
          fail(err instanceof Error ? err : new Error(String(err)))
          reject(err instanceof Error ? err : new Error(String(err)))
        })
    })
  }

  private initialize(): Promise<void> {
    return this.makeRequest(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'dsh-donsetch', version: PLUGIN_VERSION },
      },
      this.opts.bootTimeoutMs,
    ).then((result) => {
      const info =
        result && typeof result === 'object' ? ((result as Record<string, unknown>).serverInfo as Record<string, unknown> | undefined) : undefined
      const v = info && typeof info.version === 'string' ? info.version : null
      if (v !== null) this.serverVersion = v
      this.write({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
    })
  }

  private listTools(): Promise<McpTool[]> {
    return this.makeRequest('tools/list', {}, this.opts.bootTimeoutMs).then((result) => {
      const raw =
        result && typeof result === 'object' ? ((result as Record<string, unknown>).tools as unknown[] | undefined) : undefined
      if (!Array.isArray(raw)) return []
      const out: McpTool[] = []
      for (const entry of raw) {
        if (entry === null || typeof entry !== 'object') continue
        const t = entry as Record<string, unknown>
        if (typeof t.name !== 'string' || t.name.length === 0) continue
        const tool: McpTool = { name: t.name }
        if (typeof t.description === 'string') tool.description = t.description
        if (t.inputSchema !== null && typeof t.inputSchema === 'object') {
          tool.inputSchema = t.inputSchema as Record<string, unknown>
        }
        out.push(tool)
      }
      return out
    })
  }

  /**
   * Call a registered tool. When the signal aborts we tell the real
   * server to stop the in-flight work, not just abandon it.
   */
  callTool(name: string, args: unknown, signal?: AbortSignal, timeoutMs?: number): Promise<McpResult> {
    return this.makeRequest(
      'tools/call',
      { name, arguments: args ?? {} },
      // A caller that knows the call's own budget passes it: the
      // configured value is one bound for every tool, and a crawl's
      // legal deadline is larger than it.
      timeoutMs ?? this.opts.callTimeoutMs,
      signal
    ) as Promise<McpResult>
  }

  /** Bounded diagnostics for the host, never forwarded into tool errors. */
  stderrTailText(): string {
    return this.stderrTail
  }

  private rejectPending(err: Error): void {
    for (const entry of this.pending.values()) entry.reject(err)
    this.pending.clear()
  }

  /** Close stdin first so the daemon can clean up its browser sessions. */
  async dispose(graceMs = 2000): Promise<void> {
    const proc = this.proc
    if (!proc) return
    this.proc = null
    this.rejectPending(new Error('donsetch MCP server shutting down'))
    if (!proc.pid || proc.exitCode !== null || proc.signalCode !== null) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => proc.kill('SIGKILL'), graceMs)
      proc.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      proc.stdin?.end()
    })
  }

  kill(): void {
    const proc = this.proc
    this.proc = null
    this.rejectPending(new Error('donsetch MCP server restarted'))
    if (proc?.pid) proc.kill('SIGKILL')
  }
}
