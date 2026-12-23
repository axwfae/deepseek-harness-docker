/** Resolve, verify and install native releases without blocking the harness. */
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants as fsConstants, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { extract } from './archive.js';
import { get, getText } from './http.js';
import { canonicalVersion, compareSemver, isNewer, parseSemver, PINNED_ARCHIVES, PINNED_DONSETCH_VERSION, versionString } from './version.js';
const REPO = 'dondai44423/donsetch';
// Internal seam: tests point these at a local HTTP fixture. Read at
// call time so tests can set the env after module import.
function releasesBase() {
    return process.env.DONSETCH_DSH_RELEASES_BASE?.trim() || `https://github.com/${REPO}/releases/download`;
}
function apiBase() {
    return process.env.DONSETCH_DSH_API_BASE?.trim() || `https://api.github.com/repos/${REPO}`;
}
const MAX_DOWNLOAD_BYTES = 300 * 1024 * 1024;
const BINARY_NAME = process.platform === 'win32' ? 'donsetch.exe' : 'donsetch';
/**
 * Exactly the targets the donsetch release pipeline ships. Anything
 * else is unsupported and fails with the actionable list in the
 * download error, never with a guessed asset name (musl is not built
 * by the release workflow; do not claim it).
 */
function platformInfo() {
    if (process.platform === 'linux' && process.arch === 'x64') {
        return { key: 'linux-x64', asset: 'donsetch-linux-x64.tar.gz', supported: true };
    }
    if (process.platform === 'linux' && process.arch === 'arm64') {
        return { key: 'linux-arm64', asset: 'donsetch-linux-arm64.tar.gz', supported: true };
    }
    if (process.platform === 'darwin' && process.arch === 'arm64') {
        return { key: 'darwin-arm64', asset: 'donsetch-darwin-arm64.tar.gz', supported: true };
    }
    if (process.platform === 'darwin' && process.arch === 'x64') {
        return { key: 'darwin-x64', asset: 'donsetch-darwin-x64.tar.gz', supported: true };
    }
    if (process.platform === 'win32' && process.arch === 'x64') {
        return { key: 'win32-x64', asset: 'donsetch-win32-x64.tar.gz', supported: true };
    }
    return { key: `${process.platform}-${process.arch}`, asset: 'unsupported', supported: false };
}
export const PLATFORM = platformInfo();
export function cacheDir() {
    const env = process.env.DONSETCH_DSH_CACHE_DIR;
    if (env && env.trim())
        return resolve(env.trim());
    const home = process.env.DONSETCH_DSH_HOME?.trim() || homedir();
    return join(home, '.cache', 'donsetch', 'dsh');
}
export function binDir(version) {
    return join(cacheDir(), 'bin', canonicalVersion(version));
}
export function binaryAt(version) {
    return join(binDir(version), BINARY_NAME);
}
/** Executable, accepted installs in the cache. */
export function installedVersions() {
    const root = join(cacheDir(), 'bin');
    let entries;
    try {
        entries = readdirSync(root);
    }
    catch (err) {
        if (err.code === 'ENOENT')
            return [];
        throw err;
    }
    const out = [];
    for (const entry of entries) {
        const parsed = parseSemver(entry);
        if (parsed === null || entry !== versionString(parsed))
            continue;
        if (!cached(entry) || existsSync(join(root, entry, '.pending')))
            continue;
        out.push(parsed);
    }
    return out;
}
function cached(version) {
    const file = binaryAt(version);
    return lstatSync(binDir(version), { throwIfNoEntry: false })?.isDirectory() === true &&
        lstatSync(file, { throwIfNoEntry: false })?.isFile() === true && isExecutableFile(file);
}
export function acceptUpdate(version) {
    rmSync(join(binDir(version), '.pending'), { force: true });
}
/**
 * Keep the newest `keep` installed versions (default 2 = current + one backup)
 * and delete older version directories. Versions listed in `protect` are kept
 * regardless. Returns the removed version names.
 */
export function pruneOldVersions(keep = 2, protect = []) {
    const root = join(cacheDir(), 'bin');
    let entries;
    try {
        entries = readdirSync(root);
    }
    catch {
        return [];
    }
    const installed = installedVersions().sort((a, b) => compareSemver(versionString(b), versionString(a)));
    const keepNames = new Set(installed.slice(0, keep).map(versionString));
    for (const name of protect) {
        if (name)
            keepNames.add(name);
    }
    const removed = [];
    for (const entry of entries) {
        const parsed = parseSemver(entry);
        if (parsed === null || entry !== versionString(parsed) || keepNames.has(entry))
            continue;
        // A pending install has not passed its handshake yet and is not in
        // installedVersions(), so it needs an explicit skip here.
        if (existsSync(join(root, entry, '.pending')))
            continue;
        if (!isExecutableFile(join(root, entry, BINARY_NAME)))
            continue;
        try {
            rmSync(join(root, entry), { recursive: true, force: true });
            removed.push(entry);
        }
        catch {
            // A binary locked by a running process (for example on Windows) is retried next boot.
        }
    }
    return removed;
}
function isRegularFile(path) {
    try {
        return statSync(path).isFile();
    }
    catch {
        return false;
    }
}
function isExecutableFile(path) {
    if (!isRegularFile(path))
        return false;
    if (process.platform === 'win32')
        return true;
    try {
        accessSync(path, fsConstants.X_OK);
        return true;
    }
    catch {
        return false;
    }
}
function findOnPath(name) {
    const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
    const suffixes = process.platform === 'win32' && !/\.(exe|cmd|bat)$/i.test(name)
        ? ['', '.exe', '.cmd', '.bat']
        : [''];
    for (const dir of dirs) {
        for (const suffix of suffixes) {
            const candidate = resolve(dir, name + suffix);
            if (isExecutableFile(candidate))
                return candidate;
        }
    }
    return null;
}
function resolveEnvBinary(spec) {
    if (spec.includes('/') || spec.includes('\\')) {
        return isExecutableFile(spec) ? resolve(spec) : null;
    }
    return findOnPath(spec);
}
export async function resolveBinary(pinned, allowPathFallback, options = {}) {
    const env = process.env.DONSETCH_BIN?.trim();
    if (env) {
        const resolvedEnv = resolveEnvBinary(env);
        if (resolvedEnv !== null)
            return { path: resolvedEnv, version: 'env', source: 'path' };
        throw new Error(`DONSETCH_BIN points at ${env}, which does not exist, is not a file, or is not executable.`);
    }
    pinned = canonicalVersion(pinned);
    const previews = options.channel === 'latest' || parseSemver(pinned).prerelease.length > 0;
    const newest = installedVersions()
        .filter((v) => previews || !v.prerelease.length)
        .map(versionString).sort(compareSemver).at(-1);
    if (newest && !isNewer(pinned, newest)) {
        return { path: binaryAt(newest), version: newest, source: 'release' };
    }
    try {
        const path = await downloadBinary(pinned, options);
        return { path, version: pinned, source: 'release' };
    }
    catch (err) {
        options.signal?.throwIfAborted();
        if (!allowPathFallback)
            throw err;
        const reason = err instanceof Error ? err.message : String(err);
        if (newest) {
            options.onProgress?.(`donsetch v${pinned} download failed; using cached v${newest}: ${reason}`);
            return { path: binaryAt(newest), version: newest, source: 'release', fallback: reason };
        }
        // Last resort: any donsetch already on this machine. Version may
        // lag the plugin's tools; the status tool says so.
        const onPath = whichDonsetch();
        if (onPath !== null) {
            options.onProgress?.('donsetch download failed; using donsetch from PATH (degraded)');
            return { path: onPath, version: 'path', source: 'path', fallback: reason };
        }
        throw err;
    }
}
function whichDonsetch() {
    return findOnPath(BINARY_NAME);
}
const STALE_LOCK_MAX_AGE_MS = 10 * 60_000;
function isProcessAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (err) {
        return err?.code === 'EPERM';
    }
}
function isStaleLock(lock, ownerFile) {
    try {
        if (existsSync(ownerFile)) {
            const pid = Number(readFileSync(ownerFile, 'utf8').trim());
            if (Number.isInteger(pid) && pid > 0) {
                return !isProcessAlive(pid);
            }
        }
        return Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MAX_AGE_MS;
    }
    catch {
        return false;
    }
}
async function acquireLock(dir, timeoutMs, signal) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const lock = join(dir, '.install.lock');
    const ownerFile = join(lock, 'owner.pid');
    const start = Date.now();
    for (;;) {
        signal?.throwIfAborted();
        try {
            mkdirSync(lock);
            try {
                writeFileSync(ownerFile, `${process.pid}\n`);
            }
            catch {
                // Best-effort owner stamp; age check still covers unlabeled locks.
            }
            return;
        }
        catch (err) {
            if (err.code !== 'EEXIST')
                throw err;
            if (Date.now() - start > timeoutMs) {
                throw new Error('timed out waiting for another donsetch install to finish (stale lock?)');
            }
            if (isStaleLock(lock, ownerFile)) {
                // Rename atomically before removing so two waiters racing to reap the
                // same stale lock cannot delete a fresh lock acquired by the other.
                const graveyard = join(dir, `.install.lock.reap-${process.pid}-${Date.now()}`);
                try {
                    renameSync(lock, graveyard);
                    rmSync(graveyard, { recursive: true, force: true });
                }
                catch (err) {
                    if (err.code !== 'ENOENT')
                        throw err;
                }
                continue;
            }
            await sleep(100, undefined, { signal });
        }
    }
}
function releaseLock(dir) {
    rmSync(join(dir, '.install.lock'), { recursive: true, force: true });
}
/** Verify before extraction. A failed or interrupted update stays invisible to ordinary boots. */
export async function downloadBinary(version, options = {}) {
    version = canonicalVersion(version);
    if (!PLATFORM.supported)
        throw new Error(`donsetch does not ship a binary for ${PLATFORM.key}`);
    const root = cacheDir();
    const { signal, timeoutMs = 120_000 } = options;
    await acquireLock(root, timeoutMs, signal);
    try {
        signal?.throwIfAborted();
        const finalDir = binDir(version);
        if (cached(version) && (options.pending || !existsSync(join(finalDir, '.pending'))))
            return binaryAt(version);
        const base = `${releasesBase()}/v${version}/${PLATFORM.asset}`;
        let sidecar;
        try {
            sidecar = await getText(`${base}.sha256`, 64 * 1024, timeoutMs, signal);
        }
        catch (err) {
            signal?.throwIfAborted();
            throw new Error(`donsetch v${version} ${PLATFORM.key} .sha256 unavailable: ${err.message}; refusing unverifiable download`);
        }
        const match = /^([a-f0-9]{64})(?:[ \t]+\*?(\S+))?$/i.exec(sidecar.trim());
        if (!match || (match[2] && match[2] !== PLATFORM.asset))
            throw new Error('malformed or mismatched .sha256 sidecar');
        const expected = match[1].toLowerCase();
        const pin = version === PINNED_DONSETCH_VERSION ? PINNED_ARCHIVES[PLATFORM.key] : undefined;
        if ((pin && pin !== expected) || (options.digest && options.digest !== expected)) {
            throw new Error(`SHA256 mismatch between release metadata and sidecar for v${version}`);
        }
        const tmp = mkdtempSync(join(root, '.tmp-'));
        const archive = join(tmp, 'release.tar.gz');
        const out = join(tmp, 'out');
        try {
            options.onProgress?.(`downloading donsetch v${version} for ${PLATFORM.key}`);
            const hash = createHash('sha256');
            let bytes = 0;
            await get(base, timeoutMs, signal, (response, cancel) => pipeline(response, async function* () {
                for await (const chunk of response.iterator({ destroyOnReturn: false })) {
                    bytes += chunk.length;
                    if (bytes > MAX_DOWNLOAD_BYTES)
                        throw new Error('download exceeds 300 MiB');
                    hash.update(chunk);
                    yield chunk;
                }
            }, createWriteStream(archive, { flags: 'wx', mode: 0o600 }), { signal: cancel }));
            if (hash.digest('hex') !== expected)
                throw new Error(`SHA256 mismatch for donsetch v${version} ${PLATFORM.key}`);
            options.onProgress?.(`extracting verified donsetch v${version}`);
            await extract(archive, out, signal);
            signal?.throwIfAborted();
            if (!isExecutableFile(join(out, BINARY_NAME)))
                throw new Error(`missing executable ${BINARY_NAME} after extraction`);
            if (options.pending)
                writeFileSync(join(out, '.pending'), '', { flag: 'wx' });
            mkdirSync(join(root, 'bin'), { recursive: true, mode: 0o700 });
            // Move only a broken or incomplete install aside, never a usable version.
            if (lstatSync(finalDir, { throwIfNoEntry: false }))
                renameSync(finalDir, join(tmp, 'incomplete'));
            renameSync(out, finalDir);
            return binaryAt(version);
        }
        finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    }
    finally {
        releaseLock(root);
    }
}
const DIGEST = /^[a-f0-9]{64}$/;
/** Cache successful discovery per channel and origin, never the decision to
 * install. A failed download can retry without spending another API request. */
export async function checkForUpdate(current, channel, intervalHours, options = {}) {
    if (channel !== 'stable' && channel !== 'latest')
        throw new Error('invalid release channel');
    current = canonicalVersion(current);
    const origin = apiBase();
    const key = createHash('sha256').update(origin).digest('hex').slice(0, 12);
    const dir = cacheDir();
    const file = join(dir, `.update-${channel}-${PLATFORM.key}-${key}.json`);
    const now = Date.now();
    options.signal?.throwIfAborted();
    try {
        const state = lstatSync(file, { throwIfNoEntry: false });
        if (state?.isFile() && state.size <= 1024) {
            const { latest, checkedAt, digest } = JSON.parse(readFileSync(file, 'utf8'));
            const parsed = parseSemver(latest);
            if (parsed && latest === versionString(parsed) && (channel === 'latest' || !parsed.prerelease.length) &&
                (digest === undefined || (typeof digest === 'string' && DIGEST.test(digest))) &&
                Number.isSafeInteger(checkedAt) && checkedAt <= now && now - checkedAt < intervalHours * 3600_000) {
                return { current, latest, checkedAt, digest, newer: isNewer(latest, current) };
            }
        }
    }
    catch (err) {
        options.warn?.(`ignoring unreadable update cache: ${err.message}`);
    }
    const endpoint = channel === 'stable' ? 'releases/latest' : 'releases?per_page=10';
    const json = await getText(`${origin}/${endpoint}`, 2 * 1024 * 1024, 15_000, options.signal);
    let body;
    try {
        body = JSON.parse(json);
    }
    catch {
        throw new Error('invalid JSON from release API');
    }
    const releases = channel === 'stable' ? [body] : Array.isArray(body) ? body : [];
    let best;
    for (const release of releases) {
        if (!release || release.draft || typeof release.tag_name !== 'string')
            continue;
        const parsed = parseSemver(release.tag_name);
        if (!parsed || (channel === 'stable' && (release.prerelease || parsed.prerelease.length)))
            continue;
        const latest = versionString(parsed);
        if (best && !isNewer(latest, best.latest))
            continue;
        const asset = Array.isArray(release.assets) ? release.assets.find(a => a?.name === PLATFORM.asset) : undefined;
        const digest = asset?.digest;
        if (digest != null && (typeof digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(digest))) {
            throw new Error('invalid release asset digest');
        }
        best = { current, latest, checkedAt: Date.now(), digest: digest?.slice(7), newer: isNewer(latest, current) };
    }
    if (!best)
        throw new Error(`release API returned no valid ${channel} version`);
    const temp = `${file}.${process.pid}-${randomUUID()}`;
    try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(temp, JSON.stringify(best), { flag: 'wx', mode: 0o600 });
        renameSync(temp, file);
    }
    catch (err) {
        options.warn?.(`could not save update check: ${err.message}`);
        if (existsSync(temp))
            rmSync(temp, { force: true });
    }
    return best;
}
