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
/** Executable, accepted installs in the cache. */
export declare function installedVersions(): Semver[];
export interface ResolvedBinary {
    path: string;
    version: string;
    source: 'release' | 'path';
    fallback?: string;
}
export interface DownloadOptions {
    /** Timeouts in ms. */
    timeoutMs?: number;
    onProgress?(state: string): void;
    signal?: AbortSignal;
    channel?: 'stable' | 'latest';
    /** Digest from the release discovery response, when available. */
    digest?: string;
    /** Exclude a new update from normal boots until its handshake succeeds. */
    pending?: boolean;
}
export declare function acceptUpdate(version: string): void;
/**
 * Keep the newest `keep` installed versions (default 2 = current + one backup)
 * and delete older version directories. Versions listed in `protect` are kept
 * regardless. Returns the removed version names.
 */
export declare function pruneOldVersions(keep?: number, protect?: string[]): string[];
export declare function resolveBinary(pinned: string, allowPathFallback: boolean, options?: DownloadOptions): Promise<ResolvedBinary>;
/** Verify before extraction. A failed or interrupted update stays invisible to ordinary boots. */
export declare function downloadBinary(version: string, options?: DownloadOptions): Promise<string>;
export type UpdateChannel = 'stable' | 'latest';
export interface UpdateInfo {
    current: string;
    latest: string;
    newer: boolean;
    checkedAt: number;
    digest?: string;
}
/** Cache successful discovery per channel and origin, never the decision to
 * install. A failed download can retry without spending another API request. */
export declare function checkForUpdate(current: string, channel: UpdateChannel, intervalHours: number, options?: {
    signal?: AbortSignal;
    warn?: (message: string) => void;
}): Promise<UpdateInfo>;
export {};
