/**
 * MCP JSON-RPC 2.0 client over stdio, speaking to a supervised
 * `donsetch mcp` child process. Ported from the battle-tested
 * donsetch pi-extension with the same discipline: newline-delimited
 * frames, per-request timeouts, real cancellation (the server gets
 * notifications/cancelled and the in-flight work actually stops),
 * EPIPE-safe streams, and stderr isolation.
 */
import { spawn } from 'node:child_process';
import { PLUGIN_VERSION } from './version.js';
const PROTOCOL_VERSION = '2024-11-05';
// Match the daemon's stdin limit. Responses can also include screenshots.
const MAX_REQUEST = 16 * 1024 * 1024;
const MAX_RESPONSE = 64 * 1024 * 1024;
/** The Rust CLI treats unrelated DONSETCH_* variables as config warnings. */
export function daemonEnv() {
    const env = { ...process.env };
    for (const name of Object.keys(env)) {
        if (name.startsWith('DONSETCH_DSH_') || name === 'DONSETCH_BIN')
            delete env[name];
    }
    return env;
}
/** Native binaries run directly. Windows batch wrappers require cmd.exe.
 * Pass the path through one quoted environment expansion, with delayed
 * expansion off. Only fixed subcommands ever enter the command string. */
export function daemonCommand(cmd, env = daemonEnv()) {
    const [file, ...args] = cmd;
    if (!file)
        throw new Error('missing donsetch executable');
    if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(file)) {
        return { file, args, options: { env } };
    }
    const [action] = args;
    if (args.length !== 1 || (action !== 'mcp' && action !== 'doctor') || /["\r\n]/.test(file)) {
        throw new Error('invalid donsetch wrapper command');
    }
    if (!process.env.ComSpec)
        throw new Error('running a Windows batch wrapper requires ComSpec');
    return {
        file: process.env.ComSpec,
        args: ['/d', '/v:off', '/s', '/c', `""%DSH_DONSETCH_WRAPPER%" ${action}"`],
        options: { env: { ...env, DSH_DONSETCH_WRAPPER: file }, windowsVerbatimArguments: true },
    };
}
/**
 * The MCP client owns ONE child process at a time. start() spawns and
 * initializes; after an exit the client resets to the stopped state
 * and every in-flight request is rejected with an exit error. Callers
 * restarted via start() later get a fresh child.
 */
export class McpClient {
    tools = [];
    serverVersion = null;
    lastError = null;
    opts;
    proc = null;
    nextId = 1;
    pending = new Map();
    buffer = '';
    stderrTail = '';
    starting = null;
    constructor(options) {
        this.opts = options;
    }
    get running() {
        return this.proc !== null && !this.proc.killed && this.proc.exitCode === null && this.proc.signalCode === null;
    }
    get healthy() {
        return this.running && this.proc?.stdin !== null && this.proc?.stdin?.writable === true;
    }
    /** Fail locally instead of leaving an over-limit frame without a matching reply. */
    write(msg) {
        if (!this.proc?.stdin?.writable) {
            throw new Error('donsetch MCP server is not running');
        }
        const frame = JSON.stringify(msg);
        if (Buffer.byteLength(frame) > MAX_REQUEST)
            throw new Error('donsetch MCP request exceeds 16 MiB');
        this.proc.stdin.write(frame + '\n');
    }
    makeRequest(method, params, timeoutMs, signal) {
        return new Promise((resolve, reject) => {
            if (signal?.aborted)
                return reject(new Error('donsetch call cancelled'));
            if (!this.healthy) {
                reject(new Error('donsetch MCP server is not running'));
                return;
            }
            const id = this.nextId++;
            const cancel = (reason, message) => {
                if (!this.pending.delete(id))
                    return;
                if (method === 'tools/call' && this.healthy) {
                    try {
                        this.write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason } });
                    }
                    catch (err) {
                        this.lastError = `cancellation failed: ${err.message}`;
                    }
                }
                entry.reject(new Error(message));
            };
            const onAbort = () => cancel('client aborted', 'donsetch call cancelled');
            const finish = () => {
                clearTimeout(entry.timer);
                signal?.removeEventListener('abort', onAbort);
            };
            const entry = {
                resolve: (v) => { finish(); resolve(v); },
                reject: (err) => { finish(); reject(err); },
                timer: setTimeout(() => cancel('client timed out', `donsetch MCP request timed out after ${timeoutMs}ms: ${method}`), timeoutMs),
            };
            this.pending.set(id, entry);
            signal?.addEventListener('abort', onAbort, { once: true });
            try {
                this.write({ jsonrpc: '2.0', id, method, params });
            }
            catch (err) {
                this.pending.delete(id);
                entry.reject(err instanceof Error ? err : new Error(String(err)));
            }
        });
    }
    /** Spawn a fresh child, handshake, and pull tools/list. */
    start() {
        if (this.starting)
            return this.starting;
        if (this.healthy)
            return Promise.resolve();
        this.starting = this.launch().finally(() => { this.starting = null; });
        return this.starting;
    }
    launch() {
        this.tools.length = 0;
        this.serverVersion = null;
        this.lastError = null;
        this.buffer = '';
        this.stderrTail = '';
        return new Promise((resolve, reject) => {
            let proc;
            try {
                // The daemon must never inherit a node test-runner context:
                // spawned inside `node --test` those vars make node children
                // behave as test processes and exit immediately.
                const env = { ...daemonEnv(), ...this.opts.env };
                const underTestRunner = env.NODE_TEST_CONTEXT !== undefined || env.NODE_V8_COVERAGE !== undefined;
                delete env.NODE_TEST_CONTEXT;
                delete env.NODE_V8_COVERAGE;
                if (underTestRunner)
                    delete env.NODE_OPTIONS;
                const command = daemonCommand(this.opts.cmd, env);
                proc = spawn(command.file, command.args, {
                    stdio: ['pipe', 'pipe', 'pipe'],
                    cwd: this.opts.cwd,
                    windowsHide: true,
                    ...command.options,
                });
            }
            catch (err) {
                reject(new Error(`failed to spawn donsetch: ${err instanceof Error ? err.message : String(err)}`));
                return;
            }
            this.proc = proc;
            const fail = (err) => {
                if (this.proc !== proc)
                    return;
                this.proc = null;
                this.lastError = err.message;
                this.rejectPending(err);
                if (proc.exitCode === null && proc.signalCode === null && proc.pid)
                    proc.kill('SIGKILL');
            };
            proc.stdout?.setEncoding('utf8').on('data', (chunk) => {
                if (this.proc !== proc)
                    return;
                this.buffer += chunk;
                if (this.buffer.length > MAX_RESPONSE)
                    return fail(new Error('oversized MCP response'));
                const lines = this.buffer.split('\n');
                this.buffer = lines.pop() ?? '';
                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed)
                        continue;
                    let msg;
                    try {
                        msg = JSON.parse(trimmed);
                    }
                    catch {
                        // Non-JSON on stdout is not protocol; ignore.
                        continue;
                    }
                    if (msg && typeof msg.id === 'number' && this.pending.has(msg.id)) {
                        const entry = this.pending.get(msg.id);
                        this.pending.delete(msg.id);
                        if (msg.error) {
                            const message = msg.error && typeof msg.error === 'object' && typeof msg.error.message === 'string'
                                ? msg.error.message
                                : 'MCP error';
                            entry.reject(new Error(message));
                        }
                        else {
                            if (!msg.result || typeof msg.result !== 'object' || Array.isArray(msg.result)) {
                                entry.reject(new Error('invalid donsetch MCP response'));
                            }
                            else {
                                entry.resolve(msg.result);
                            }
                        }
                    }
                }
            });
            proc.stderr?.setEncoding('utf8').on('data', (chunk) => {
                if (this.proc === proc)
                    this.stderrTail = (this.stderrTail + chunk).slice(-8192);
            });
            proc.on('error', fail);
            proc.on('exit', (code, signal) => {
                const detail = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`;
                fail(new Error(`donsetch MCP server exited (${detail})`));
            });
            const onStreamError = (err) => {
                fail(new Error(`donsetch MCP stream error: ${err.code ?? err.message}`));
            };
            proc.stdin?.on('error', onStreamError);
            proc.stdout?.on('error', onStreamError);
            proc.stderr?.on('error', onStreamError);
            void this.initialize()
                .then(() => this.listTools())
                .then((tools) => {
                if (this.proc !== proc || !tools.length)
                    throw new Error('donsetch MCP server provided no tools');
                this.tools.push(...tools);
                resolve();
            })
                .catch((err) => {
                fail(err instanceof Error ? err : new Error(String(err)));
                reject(err instanceof Error ? err : new Error(String(err)));
            });
        });
    }
    initialize() {
        return this.makeRequest('initialize', {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: 'dsh-donsetch', version: PLUGIN_VERSION },
        }, this.opts.bootTimeoutMs).then((result) => {
            const info = result && typeof result === 'object' ? result.serverInfo : undefined;
            const v = info && typeof info.version === 'string' ? info.version : null;
            if (v !== null)
                this.serverVersion = v;
            this.write({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
        });
    }
    listTools() {
        return this.makeRequest('tools/list', {}, this.opts.bootTimeoutMs).then((result) => {
            const raw = result && typeof result === 'object' ? result.tools : undefined;
            if (!Array.isArray(raw))
                return [];
            const out = [];
            for (const entry of raw) {
                if (entry === null || typeof entry !== 'object')
                    continue;
                const t = entry;
                if (typeof t.name !== 'string' || t.name.length === 0)
                    continue;
                const tool = { name: t.name };
                if (typeof t.description === 'string')
                    tool.description = t.description;
                if (t.inputSchema !== null && typeof t.inputSchema === 'object') {
                    tool.inputSchema = t.inputSchema;
                }
                out.push(tool);
            }
            return out;
        });
    }
    /**
     * Call a registered tool. When the signal aborts we tell the real
     * server to stop the in-flight work, not just abandon it.
     */
    callTool(name, args, signal, timeoutMs) {
        return this.makeRequest('tools/call', { name, arguments: args ?? {} }, 
        // A caller that knows the call's own budget passes it: the
        // configured value is one bound for every tool, and a crawl's
        // legal deadline is larger than it.
        timeoutMs ?? this.opts.callTimeoutMs, signal);
    }
    /** Bounded diagnostics for the host, never forwarded into tool errors. */
    stderrTailText() {
        return this.stderrTail;
    }
    rejectPending(err) {
        for (const entry of this.pending.values())
            entry.reject(err);
        this.pending.clear();
    }
    /** Close stdin first so the daemon can clean up its browser sessions. */
    async dispose(graceMs = 2000) {
        const proc = this.proc;
        if (!proc)
            return;
        this.proc = null;
        this.rejectPending(new Error('donsetch MCP server shutting down'));
        if (!proc.pid || proc.exitCode !== null || proc.signalCode !== null)
            return;
        await new Promise((resolve) => {
            const timer = setTimeout(() => proc.kill('SIGKILL'), graceMs);
            proc.once('exit', () => {
                clearTimeout(timer);
                resolve();
            });
            proc.stdin?.end();
        });
    }
    kill() {
        const proc = this.proc;
        this.proc = null;
        this.rejectPending(new Error('donsetch MCP server restarted'));
        if (proc?.pid)
            proc.kill('SIGKILL');
    }
}
