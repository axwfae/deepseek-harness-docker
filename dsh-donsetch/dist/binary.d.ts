/**
 * Binary provisioning: resolve an existing donsetch binary, download
 * and SHA256-verify one from GitHub Releases when missing, extract it
 * (system tar, present on every supported OS), and check for newer
 * releases on a throttled schedule. No deps.
 */
import { type Semver } from './version.js';
interface PlatformInfo {
    key: string;
    asset: string;
    supported: boolean;
}
export declare const PLATFORM: PlatformInfo;
export declare function cacheDir(): string;
export declare function binDir(version: string): string;
export declare function binaryAt(version: string): string;
/** Latest installed version under the cache, or null. */
export declare function installedVersions(): Semver[];
/**
 * Keep the newest `keep` installed versions (default 2 = current + one backup)
 * and delete older version directories. Versions listed in `protect` are kept
 * regardless. Returns the removed version names.
 */
export declare function pruneOldVersions(keep?: number, protect?: string[]): string[];
export interface ResolvedBinary {
    path: string;
    version: string;
    source: 'release' | 'path';
}
export interface DownloadOptions {
    /** Timeouts in ms. */
    timeoutMs?: number;
    onProgress?(state: string): void;
}
export declare function resolveBinary(pinned: string, allowPathFallback: boolean, options?: DownloadOptions): Promise<ResolvedBinary>;
/**
 * Download the pinned release asset, verify its .sha256 sidecar,
 * extract to its own versioned dir, and atomically swap it in.
 */
export declare function downloadBinary(version: string, options?: DownloadOptions): Promise<string>;
export interface HttpResult {
    ok: boolean;
    status: number;
    /** Drain and discard the body, releasing the socket. */
    drain(): Promise<void>;
    /** Full body text, capped; rejects when the cap is exceeded. */
    text(maxBytes: number): Promise<string>;
    /** Async-iterable body chunks. */
    [Symbol.asyncIterator](): AsyncIterator<Buffer>;
}
export interface UpdateInfo {
    current: string;
    latest: string;
    newer: boolean;
}
export interface UpdateCheck {
    /** Release details when the check completed; null when throttled or failed. */
    info: UpdateInfo | null;
    /** Epoch ms of this attempt; null when the throttle skipped the call. */
    checkedAt: number | null;
    /** Failure reason, null when the check completed. */
    error: string | null;
}
/**
 * Update check with attempt metadata for status reporting. Throttled to
 * `intervalHours`; failures are returned instead of swallowed so callers
 * can surface them. Never throws.
 */
export declare function checkForUpdateDetailed(currentVersion: string, channel: 'stable' | 'latest', intervalHours: number): Promise<UpdateCheck>;
/**
 * Update check, throttled to `intervalHours`. Never throws: update
 * failures must not block tool service. Returns null when nothing
 * new on the channel.
 */
export declare function checkForUpdate(currentVersion: string, channel: 'stable' | 'latest', intervalHours: number): Promise<UpdateInfo | null>;
export {};
