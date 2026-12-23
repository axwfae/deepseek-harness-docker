/**
 * Cordis bundle for DeepSeek Harness. The native web_search provider and
 * dynamically registered tools share one serving daemon. Only the plugin
 * controls replacement, and no host packages are imported at runtime.
 */
import { execFile } from 'node:child_process';
import { existsSync, unwatchFile, watchFile } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { acceptUpdate, cacheDir, pruneOldVersions, resolveBinary } from './binary.js';
import { daemonCommand, McpClient } from './mcp.js';
import { callKind, callTitle, firstLine, isValidPrefix, publicToolName, specToJsonSchema, toDshSpec, truncate } from './schemas.js';
import { startUpdates } from './updates.js';
import { canonicalVersion, compareSemver, parseSemver, PINNED_DONSETCH_VERSION, PLUGIN_VERSION } from './version.js';
export const name = 'donsetch';
export const inject = ['tools'];
/** Time to add on top of a call's own budget before the client gives up. */
const CALL_DEADLINE_SLACK_MS = 20_000;
/** The largest legal budget (600s) plus slack. */
const MAX_CALL_TIMEOUT_MS = 620_000;
function positiveNumber(value) {
    const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
    return Number.isFinite(n) && n > 0 ? n : null;
}
/** Allow the daemon's own deadline plus response time, bounded by its largest supported budget. */
export function callTimeoutFor(name, args, baseMs) {
    const a = (args ?? {});
    let budgetMs = null;
    if (name === 'web_crawl') {
        const secs = positiveNumber(a.deadline_s);
        // No budget (or an unusable one) means the binary's own default.
        budgetMs = secs !== null ? secs * 1000 : 120_000;
    }
    else if (name === 'web_fetch' || name === 'web_search' || name === 'web_screenshot') {
        budgetMs = positiveNumber(a.deadline_ms);
    }
    if (budgetMs === null)
        return baseMs;
    return Math.min(budgetMs + CALL_DEADLINE_SLACK_MS, MAX_CALL_TIMEOUT_MS);
}
/** How much of a hostile argument value a guard message may echo back. */
const URL_GUARD_ECHO_MAX = 100;
function schemaNode(node, want, depth) {
    if (depth > 4 || node === null || typeof node !== 'object' || Array.isArray(node))
        return false;
    const n = node;
    if (n.type === want)
        return true;
    const branches = Array.isArray(n.oneOf) ? n.oneOf : Array.isArray(n.anyOf) ? n.anyOf : null;
    if (branches === null)
        return false;
    return branches.some((branch) => schemaNode(branch, want, depth + 1));
}
/**
 * Classify a registered tool's `url` field from the JSON Schema document
 * the model sees: absent, one URL per call, or the batch union (web_fetch
 * accepts a string OR an array of up to 12 URLs/handles). A degraded
 * open `json` node reports 'absent' so the guard below stays silent
 * instead of guessing about a field whose type it cannot read.
 */
export function urlFieldForm(parameters) {
    const props = parameters?.properties;
    const url = props !== null && typeof props === 'object' ? props.url : undefined;
    if (url === undefined)
        return 'absent';
    if (schemaNode(url, 'array', 0))
        return 'batch';
    if (schemaNode(url, 'string', 0))
        return 'single';
    return 'absent';
}
/**
 * Reject a `url` that is a string beginning with `[`.
 *
 * The batch union invites a known caller mistake: a model that means
 * `["A", "B"]` emits `"[A, B]"`, one scalar. The harness validator
 * accepts it (it IS a string, and the union is lenient), and the binary
 * then fails its http(s) prefix check with `url must be http(s), got:
 * [A, B]`. That message points the wrong way: it never mentions arrays,
 * so the caller re-sends the identical value on retry. Saying what the
 * value looks like and what to send instead lets the model self-correct
 * in one step.
 *
 * Deliberately a rejection, not a coercion. Accepting an array encoded
 * inside a string adds a second, unwritten encoding of the batch form
 * that every layer would have to copy, and it hides the mistake from
 * the caller. Nothing legitimate starts with a bare `[` either: URLs
 * begin with a scheme (an IPv6 literal begins with `http://[`) and
 * handles begin with an alphanumeric token, so the trigger cannot
 * misfire on a real value.
 */
export function stringifiedArrayUrlError(pub, form, args) {
    if (form === 'absent')
        return null;
    if (args === null || typeof args !== 'object' || Array.isArray(args))
        return null;
    const url = args.url;
    if (typeof url !== 'string')
        return null;
    if (!url.trimStart().startsWith('['))
        return null;
    const shown = JSON.stringify(truncate(url.replace(/\s+/g, ' ').trim(), URL_GUARD_ECHO_MAX));
    const shape = form === 'batch'
        ? 'pass a real JSON array, or one http(s) URL/handle per call'
        : `${pub} takes one http(s) URL or handle per call, not a list`;
    return `${pub}: url looks like a stringified array (${shown} is one string, not a list); ${shape}`;
}
function resolveConfig(raw) {
    const prefix = process.env.DONSETCH_DSH_PREFIX ?? raw.toolPrefix ?? 'donsetch';
    if (!isValidPrefix(prefix)) {
        throw new Error(`donsetch plugin: toolPrefix ${JSON.stringify(prefix)} must match [A-Za-z0-9_-]{1,16}`);
    }
    const channel = process.env.DONSETCH_DSH_CHANNEL ?? raw.channel ?? 'stable';
    if (channel !== 'latest' && channel !== 'stable')
        throw new Error('channel must be stable or latest');
    for (const key of ['autoUpdate', 'fallbackToPath']) {
        if (raw[key] !== undefined && typeof raw[key] !== 'boolean')
            throw new Error(`${key} must be a boolean`);
    }
    const autoUpdate = !process.env.DONSETCH_BIN?.trim() && process.env.DONSETCH_DSH_AUTOUPDATE !== 'off' && (raw.autoUpdate ?? true);
    return {
        toolPrefix: prefix,
        channel,
        autoUpdate,
        updateIntervalHours: clampInt(raw.updateIntervalHours, 1, 24 * 30, 24),
        callTimeoutMs: clampInt(raw.callTimeoutMs, 5000, 900_000, 180_000),
        bootTimeoutMs: clampInt(raw.bootTimeoutMs, 5000, 120_000, 20_000),
        fallbackToPath: raw.fallbackToPath ?? true,
        pinnedVersion: canonicalVersion(raw.pinnedVersion ?? PINNED_DONSETCH_VERSION),
    };
}
function clampInt(value, min, max, fallback) {
    const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback;
    return Math.min(max, Math.max(min, n));
}
/** Match the CLI's platform directories and explicit environment overrides. */
function stateRoot(kind) {
    const override = process.env.DONSETCH_DSH_HOME?.trim();
    const home = override || homedir();
    const config = kind === 'config';
    if (process.platform === 'win32') {
        const appData = config ? process.env.APPDATA : process.env.LOCALAPPDATA;
        return (!override && appData) || join(home, 'AppData', config ? 'Roaming' : 'Local');
    }
    if (process.platform === 'darwin')
        return join(home, 'Library', config ? 'Application Support' : 'Caches');
    const xdg = config ? process.env.XDG_CONFIG_HOME : process.env.XDG_CACHE_HOME;
    return !override && xdg && isAbsolute(xdg) ? xdg : join(home, '.' + kind);
}
export function donsetchConfigPath() {
    return process.env.DONSETCH_CONFIG
        ? resolve(process.env.DONSETCH_CONFIG)
        : join(stateRoot('config'), 'donsetch', 'donsetch.toml');
}
export function donsetchKeysPath() {
    const root = process.env.DONSETCH_CACHE_DIR || process.env.DONSETCH_PATHS__CACHE_DIR;
    return join(root ? resolve(root) : join(stateRoot('cache'), 'donsetch'), 'byok-keys.json');
}
/**
 * Render the canonical tool result (the raw MCP result object) into
 * model-facing content blocks. Keep image bytes in the canonical result,
 * never as pages of base64 text in the model's context.
 */
function renderContent(value) {
    const result = (value ?? {});
    const blocks = Array.isArray(result.content)
        ? result.content.map((block) => {
            const b = (block ?? {});
            if (b.type === 'image') {
                const path = result.structuredContent?.path;
                return { type: 'text', text: typeof path === 'string' ? `Image saved to ${path}` : '[image in tool result]' };
            }
            if (typeof b.text === 'string')
                return { type: 'text', text: b.text };
            try {
                return { type: 'text', text: JSON.stringify(b) };
            }
            catch {
                return { type: 'text', text: String(b) };
            }
        })
        : [];
    if (blocks.length === 0)
        return [{ type: 'text', text: 'donsetch returned no content' }];
    return blocks;
}
/** Provider-side error shape the web seam surfaces in tool metadata. */
class DonsetchWebError extends Error {
    code;
    constructor(message, code) {
        super(message);
        this.name = 'DonsetchWebError';
        this.code = code;
    }
}
function webSearchError(message, code = 'WEB_PROVIDER_ERROR') {
    return new DonsetchWebError(message, code);
}
/**
 * Project one donsetch `web_search` MCP result into the seam's
 * WebSearchResult. Sources come from the daemon's full machine view
 * (_meta["com.donsetch/search-debug"].results carries title and
 * snippet), with the lightweight structuredContent list as fallback;
 * an instant answer becomes the result's optional content.
 */
function webSearchResultFrom(result) {
    const r = (result ?? {});
    const sources = [];
    const seen = new Set();
    const take = (row) => {
        if (!row || typeof row !== 'object')
            return;
        const url = typeof row.url === 'string' && row.url.length > 0 ? row.url : undefined;
        if (url === undefined || seen.has(url))
            return;
        seen.add(url);
        sources.push({
            url,
            ...(typeof row.title === 'string' && row.title.length > 0 ? { title: row.title } : {}),
            ...(typeof row.snippet === 'string' && row.snippet.length > 0 ? { snippet: row.snippet } : {}),
        });
    };
    const meta = r._meta;
    const debug = meta?.['com.donsetch/search-debug'];
    const rawDebug = debug?.results;
    const debugRows = Array.isArray(rawDebug) ? rawDebug : [];
    const structured = r.structuredContent;
    const rawStructured = structured?.results;
    const structuredRows = Array.isArray(rawStructured)
        ? rawStructured
        : [];
    for (const row of debugRows.length > 0 ? debugRows : structuredRows)
        take(row);
    const instant = structured?.instant;
    const instantText = instant?.text;
    const content = typeof instantText === 'string' && instantText.length > 0 ? instantText : undefined;
    return content === undefined ? { sources, truncated: false } : { sources, truncated: false, content };
}
export function apply(ctx, rawConfig = {}) {
    let config;
    const inert = { dispose: async () => { } };
    try {
        config = resolveConfig(rawConfig);
    }
    catch (err) {
        ctx.logger?.error(`donsetch plugin rejecting configuration: ${err instanceof Error ? err.message : String(err)}`);
        return inert;
    }
    if (typeof ctx.tools?.register !== 'function') {
        ctx.logger?.error('donsetch plugin: this DeepSeek Harness build has no ctx.tools registry (missing @deepseek-ai/dsh-tools)');
        return inert;
    }
    const log = (msg) => {
        ctx.logger?.info(`[donsetch] ${msg}`);
    };
    const warn = (msg) => {
        ctx.logger?.warn(`[donsetch] ${msg}`);
    };
    const disposers = [];
    const registeredNames = new Set();
    const registrationFailures = [];
    let booted = null;
    let bootError = null;
    let status = 'starting';
    let bootLock = null;
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const configPath = donsetchConfigPath();
    const configEnabled = !/^(1|yes|on|true)$/i.test(process.env.DONSETCH_NO_CONFIG_FILE?.trim() ?? '');
    const cleanup = [];
    let updateStatus = () => [process.env.DONSETCH_BIN?.trim() ? 'auto-update: off (DONSETCH_BIN)' : 'auto-update: off'];
    let activeCalls = 0;
    let onIdle;
    let disposed = false;
    let reloadError = null;
    function makeSearchProvider() {
        return {
            id: 'donsetch',
            // Cheap local check; the daemon boots on demand inside search().
            available: () => !disposed,
            search: async (request, signal) => {
                const args = { query: request.query };
                if (request.maxResults !== undefined)
                    args.max_results = request.maxResults;
                let result;
                try {
                    result = await callDaemon('web_search', args, signal);
                }
                catch (err) {
                    const message = err instanceof Error ? err.message : String(err);
                    throw webSearchError(message, signal?.aborted === true ? 'WEB_ABORTED' : 'WEB_PROVIDER_ERROR');
                }
                if (result?.isError === true) {
                    throw webSearchError(joinBlocks(result) || 'donsetch web_search failed');
                }
                return webSearchResultFrom(result);
            },
        };
    }
    // ── Native web_search routing (donsetch-dsh#4) ──
    // The harness's own `web_search` tool executes through the ctx.web
    // seam. Registering the "donsetch" provider here makes that id
    // resolvable, and the bundle patch points the web row's searchProvider
    // at it, so the native tool runs through the same daemon (and the same
    // BYOK keys) as the donsetch_* tools, with no DeepSeek API key
    // required. Zero runtime imports from the host train: the seam arrives
    // through ctx, exactly like the tools registry.
    const registerWebProvider = (web) => {
        if (disposed || web === undefined || typeof web.registerSearchProvider !== 'function')
            return;
        try {
            cleanup.push(web.registerSearchProvider(makeSearchProvider()));
            log('native web_search routes through the donsetch provider');
        }
        catch (err) {
            warn(`could not register the web search provider: ${err instanceof Error ? err.message : String(err)}`);
        }
    };
    const seamNow = typeof ctx.get === 'function' ? ctx.get('web') : undefined;
    if (seamNow !== undefined) {
        registerWebProvider(seamNow);
    }
    else if (typeof ctx.inject === 'function') {
        // The seam may activate after this plugin; wait for it. A profile
        // with no seam at all simply never fires this; the donsetch_* tools
        // are unaffected either way.
        ctx.inject(['web'], (c) => {
            registerWebProvider(typeof c.get === 'function' ? c.get('web') : undefined);
        });
    }
    else {
        log('no ctx.web seam in this profile; the native web_search tool is not rerouted');
    }
    function runDoctor(binPath, cancel) {
        // Never run an unrelated executable from PATH if provisioning failed.
        const stop = cancel ? AbortSignal.any([signal, cancel]) : signal;
        return new Promise((resolve, reject) => {
            const command = daemonCommand([binPath, 'doctor']);
            execFile(command.file, command.args, {
                ...command.options,
                encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 256 * 1024,
                signal: stop, killSignal: 'SIGKILL',
            }, (err, out, stderr) => {
                if (stop.aborted)
                    return reject(new Error('donsetch diagnostics cancelled'));
                const result = (out + stderr).trim();
                if (err)
                    return resolve(`doctor failed (${err.signal ?? err.code ?? 'unknown'}): ${result}`);
                resolve(result || '(doctor produced no output)');
            });
        });
    }
    function registerStatusTools() {
        const def = {
            name: publicToolName(config.toolPrefix, 'status') ?? `${config.toolPrefix}_status`,
            description: 'DonSeTch status and self-diagnostics: binary version, daemon state, update checks and errors, registered tools, registration failures, provider keys file, config file path, and the output of `donsetch doctor`. Read this when a donsetch_* tool fails or is missing.',
            // register() does not compile parameters: it copies them onto the
            // model request verbatim, so this must already be a JSON Schema
            // document (a bare `{}` is not one either).
            parameters: { type: 'object', properties: {} },
            output: { schema: {}, render: (_args, value) => renderContent(value) },
            execute: async (_args, exec) => {
                const lines = [];
                if (booted && !booted.client.healthy && !bootLock) {
                    status = 'failed';
                    bootError = booted.client.lastError ?? 'daemon stopped';
                }
                lines.push(`DonSeTch plugin status: ${status}`);
                if (status === 'ready') {
                    lines.push('state: daemon running and healthy');
                }
                else if (status === 'degraded') {
                    lines.push(booted?.bin.version === 'env'
                        ? 'state: daemon running via DONSETCH_BIN override (degraded)'
                        : `state: daemon running via ${booted?.bin.source === 'path' ? 'PATH' : 'cached'} fallback (degraded): ${booted?.bin.fallback}`);
                }
                else if (status === 'failed') {
                    lines.push(`state: ${bootError ?? 'unknown failure'}`);
                }
                else {
                    lines.push('state: daemon starting in background; re-check shortly');
                }
                if (reloadError)
                    lines.push(`last reload error: ${reloadError}`);
                lines.push(configEnabled ? `config file: ${configPath}${existsSync(configPath) ? '' : ' (not written yet)'}` : 'config file: disabled');
                const keysPath = donsetchKeysPath();
                lines.push(`provider keys: ${keysPath}${existsSync(keysPath) ? '' : ' (missing: `donsetch keys add` has not been run for this home)'}`);
                lines.push(`registered tools (${registeredNames.size}): ${[...registeredNames].sort().join(', ') || '(none)'}`);
                if (registrationFailures.length > 0) {
                    lines.push(`registration failures (${registrationFailures.length}):`);
                    for (const failure of registrationFailures)
                        lines.push(`  - ${failure}`);
                }
                lines.push(`binary cache: ${cacheDir()}`);
                lines.push(`pinned release: v${config.pinnedVersion}`);
                lines.push(...updateStatus());
                if (booted) {
                    lines.push(`binary: ${booted.bin.path} (source: ${booted.bin.source})`);
                    lines.push(`donsetch version: ${booted.client.serverVersion ?? 'unknown'}`);
                }
                lines.push('---');
                if (booted) {
                    try {
                        lines.push(await runDoctor(booted.bin.path, exec?.signal));
                    }
                    catch (err) {
                        if (signal.aborted || exec?.signal?.aborted)
                            throw err;
                        lines.push(`doctor failed: ${err instanceof Error ? err.message : String(err)}`);
                    }
                }
                else
                    lines.push('doctor unavailable until a daemon has started');
                return { content: [{ type: 'text', text: lines.join('\n') + '\n' }] };
            },
            presentCall: () => ({ card: 'generic', title: `${config.toolPrefix}_status` }),
            presentResult: (_args, value) => ({
                card: 'generic',
                title: `donsetch ${status}`,
                content: renderContent(value),
            }),
        };
        let dispose;
        try {
            dispose = ctx.tools.register(def);
        }
        catch (err) {
            warn(`could not register status tool: ${err instanceof Error ? err.message : String(err)}`);
            return;
        }
        cleanup.push(dispose);
    }
    function registerTool(rawName, description, inputSchema) {
        const pub = publicToolName(config.toolPrefix, rawName);
        if (pub === null) {
            const reason = `skipping tool ${JSON.stringify(rawName)}: name does not fit the tool-name contract`;
            registrationFailures.push(reason);
            warn(reason);
            return false;
        }
        if (registeredNames.has(pub) || pub === `${config.toolPrefix}_status`) {
            const reason = `skipping duplicate tool name ${pub}`;
            registrationFailures.push(reason);
            warn(reason);
            return false;
        }
        // Sanitize the hostile MCP inputSchema into the author form, then
        // project that into the JSON Schema document register() must receive.
        // Handing register() the bare property map is silently accepted here
        // and rejected by the provider with 11129, killing every request.
        const parameters = specToJsonSchema(toDshSpec(inputSchema));
        if (inputSchema?.additionalProperties === false)
            parameters.additionalProperties = false;
        const urlForm = urlFieldForm(parameters);
        const def = {
            name: pub,
            description: description || `${rawName} via DonSeTch`,
            parameters,
            output: { schema: {}, render: (_args, value) => renderContent(value) },
            execute: async (args, exec) => {
                // Argument shape first: a stringified batch array is the call's
                // own defect, not a daemon problem, so name it before anything
                // else can be blamed for the failure.
                const badUrl = stringifiedArrayUrlError(pub, urlForm, args);
                if (badUrl !== null)
                    throw new Error(badUrl);
                const result = await callDaemon(rawName, args, exec?.signal);
                if (result?.isError === true)
                    throw new Error(joinBlocks(result) || `donsetch ${rawName} failed`);
                return result;
            },
            presentCall: (args) => ({ card: 'generic', kind: callKind(pub), title: callTitle(pub, args), rawInput: args }),
            presentResult: (_args, value) => ({
                card: 'generic',
                title: resultTitle(pub, value),
                content: renderContent(value).slice(0, 4),
            }),
        };
        let dispose;
        try {
            dispose = ctx.tools.register(def);
        }
        catch (err) {
            const reason = `tool ${pub} rejected by the registry: ${err instanceof Error ? err.message : String(err)}`;
            registrationFailures.push(reason);
            warn(reason);
            return false;
        }
        disposers.push(dispose);
        registeredNames.add(pub);
        return true;
    }
    function joinBlocks(result) {
        return (result.content ?? [])
            .map((b) => (typeof b?.text === 'string' ? b.text : ''))
            .join('')
            .trim();
    }
    function resultTitle(pub, value) {
        const text = value?.content ? joinBlocks(value) : '';
        const line = text ? firstLine(text, 80) : '';
        return line ? `${pub} \u00B7 ${line}` : pub;
    }
    function clearTools() {
        for (const dispose of disposers.splice(0))
            dispose();
        registeredNames.clear();
        registrationFailures.length = 0;
    }
    function publishTools(client) {
        clearTools();
        for (const tool of client.tools)
            registerTool(tool.name, tool.description, tool.inputSchema);
    }
    // Queue restarts, including the initial boot. Calls continue on the existing
    // healthy client throughout the download and handshake. The idle test and
    // the switch are synchronous so neither native nor registered calls get cut off.
    async function replaceDaemon(update) {
        signal.throwIfAborted();
        const old = booted;
        if (update && old?.bin.source === 'release' && compareSemver(update.version, old.bin.version) <= 0)
            return;
        if (!old?.client.healthy)
            status = 'starting';
        const bin = update ?? await resolveBinary(config.pinnedVersion, config.fallbackToPath, {
            signal, channel: config.channel, onProgress: log,
        });
        signal.throwIfAborted();
        const fresh = new McpClient({
            cmd: [bin.path, 'mcp'],
            callTimeoutMs: config.callTimeoutMs,
            bootTimeoutMs: config.bootTimeoutMs,
        });
        const abort = () => {
            fresh.kill();
            onIdle?.();
        };
        signal.addEventListener('abort', abort, { once: true });
        try {
            await fresh.start();
            if (bin.source === 'release' && (!fresh.serverVersion || compareSemver(fresh.serverVersion, bin.version) !== 0)) {
                throw new Error(`expected donsetch v${bin.version}, got ${fresh.serverVersion ?? 'no version'}`);
            }
            if (update) {
                const required = ['web_fetch', 'web_search', 'web_crawl'];
                if (old?.client.tools.some(t => t.name === 'web_screenshot'))
                    required.push('web_screenshot');
                for (const name of required) {
                    if (!fresh.tools.some(t => t.name === name))
                        throw new Error(`new daemon is missing ${name}`);
                }
            }
            while (activeCalls && !disposed)
                await new Promise((resolve) => { onIdle = resolve; });
            signal.throwIfAborted();
            if (!fresh.healthy)
                throw new Error('new donsetch daemon exited before activation');
            try {
                publishTools(fresh);
                if (!registeredNames.size || (update && registrationFailures.length))
                    throw new Error('daemon tool registration failed');
                if (update)
                    acceptUpdate(bin.version);
            }
            catch (err) {
                if (old)
                    publishTools(old.client);
                else
                    clearTools();
                throw err;
            }
            booted = { bin, client: fresh };
            bootError = null;
            status = bin.source === 'path' || bin.fallback ? 'degraded' : 'ready';
        }
        catch (err) {
            await fresh.dispose(500);
            throw err;
        }
        finally {
            signal.removeEventListener('abort', abort);
        }
        log(`ready: donsetch v${fresh.serverVersion ?? '?'} via ${bin.source}, ${registeredNames.size} tools as ${config.toolPrefix}_*`);
        await old?.client.dispose(1500);
        if (bin.source === 'release') {
            const removed = pruneOldVersions(2, [bin.version]);
            if (removed.length > 0)
                log(`pruned old donsetch binaries: ${removed.join(', ')}`);
        }
    }
    function queueBoot(update) {
        const previous = bootLock;
        const start = () => replaceDaemon(update);
        const job = (previous ? previous.then(start, start) : start()).catch((err) => {
            if (!disposed && !booted?.client.healthy) {
                bootError = err instanceof Error ? err.message : String(err);
                status = 'failed';
                warn(`daemon failed: ${bootError}`);
            }
            throw err;
        }).finally(() => {
            if (bootLock === job)
                bootLock = null;
        });
        bootLock = job;
        return job;
    }
    async function ensureDaemon(cancel) {
        signal.throwIfAborted();
        if (!booted?.client.healthy) {
            const startup = bootLock ?? queueBoot();
            if (!cancel)
                await startup;
            else {
                // One caller leaving must not abort a shared boot needed by others.
                let abort;
                const cancelled = new Promise((_, reject) => {
                    abort = () => reject(new Error('donsetch call cancelled'));
                    if (cancel.aborted)
                        abort();
                    else
                        cancel.addEventListener('abort', abort, { once: true });
                });
                try {
                    await Promise.race([startup, cancelled]);
                }
                finally {
                    cancel.removeEventListener('abort', abort);
                }
            }
        }
        signal.throwIfAborted();
        if (!booted?.client.healthy)
            throw new Error(bootError ?? 'daemon unavailable');
        return booted;
    }
    async function callDaemon(name, args, cancel) {
        if (cancel?.aborted || disposed)
            throw new Error('donsetch call cancelled');
        // Reserve the slot synchronously with selecting the client. Never wait for
        // a restart while holding a slot needed to complete that restart.
        if (!booted?.client.healthy) {
            try {
                await ensureDaemon(cancel);
            }
            catch (err) {
                if (cancel?.aborted)
                    throw err;
                throw new Error(`donsetch is unavailable (${err.message}); check ${config.toolPrefix}_status for diagnostics`);
            }
        }
        if (disposed || !booted)
            throw new Error('donsetch is unavailable');
        activeCalls++;
        try {
            return await booted.client.callTool(name, args, cancel, callTimeoutFor(name, args, config.callTimeoutMs));
        }
        finally {
            if (--activeCalls === 0) {
                onIdle?.();
                onIdle = undefined;
            }
        }
    }
    // DonSeTch reloads provider keys itself before search. Watch the TOML
    // file, including replacements and deletion, without ever reading keys.
    function watchConfig() {
        let timer;
        const changed = (current, previous) => {
            if (disposed || (current.mtimeMs === previous.mtimeMs && current.ino === previous.ino && current.size === previous.size))
                return;
            clearTimeout(timer);
            timer = setTimeout(() => {
                if (disposed)
                    return;
                void queueBoot().then(() => {
                    reloadError = null;
                }, (err) => {
                    if (disposed)
                        return;
                    reloadError = err.message;
                    warn(`could not reload config: ${reloadError}`);
                });
            }, 800);
            timer.unref();
        };
        try {
            watchFile(configPath, { persistent: false, interval: 1200 }, changed);
            cleanup.push(() => {
                clearTimeout(timer);
                unwatchFile(configPath, changed);
            });
        }
        catch (err) {
            warn(`cannot watch ${configPath}: ${err.message}`);
        }
    }
    async function teardown() {
        if (disposed)
            return;
        disposed = true;
        lifetime.abort();
        clearTools();
        for (const dispose of cleanup.splice(0))
            dispose();
        const client = booted?.client;
        booted = null;
        await client?.dispose(1500);
    }
    ctx.effect(() => {
        registerStatusTools();
        if (configEnabled)
            watchConfig();
        if (config.autoUpdate) {
            updateStatus = startUpdates({
                channel: config.channel, updateIntervalHours: config.updateIntervalHours, signal, warn,
                current: async () => {
                    const { bin, client } = await ensureDaemon();
                    if (bin.source === 'release')
                        return bin.version;
                    return client.serverVersion && parseSemver(client.serverVersion) ? client.serverVersion : config.pinnedVersion;
                },
                activate: queueBoot,
            });
        }
        else {
            // queueBoot records and logs errors. A subsequent call can retry.
            void ensureDaemon().catch(() => undefined);
        }
        return teardown;
    }, 'donsetch-lifecycle');
    log(`plugin v${PLUGIN_VERSION} loaded; donsetch v${config.pinnedVersion}+ via the ${config.toolPrefix}_* tools`);
    return { dispose: teardown };
}
