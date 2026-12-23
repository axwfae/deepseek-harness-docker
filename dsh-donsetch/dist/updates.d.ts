import { type ResolvedBinary, type UpdateChannel } from './binary.js';
interface Options {
    channel: UpdateChannel;
    updateIntervalHours: number;
    signal: AbortSignal;
    current: () => Promise<string>;
    activate: (binary: ResolvedBinary) => Promise<void>;
    warn: (message: string) => void;
}
/** One check at a time, including installation. A restart resumes the
 * unused part of the interval. Long intervals need more than one Node timer. */
export declare function startUpdates(options: Options): () => string[];
export {};
