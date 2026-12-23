/** Each request owns its connection. The same deadline covers DNS,
 * redirects, headers and streaming the final response. */
import { type IncomingMessage } from 'node:http';
export declare function get<T>(url: string, timeoutMs: number, signal: AbortSignal | undefined, consume: (response: IncomingMessage, signal: AbortSignal) => Promise<T>): Promise<T>;
export declare function getText(url: string, maxBytes: number, timeoutMs: number, signal?: AbortSignal): Promise<string>;
