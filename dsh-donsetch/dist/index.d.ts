/**
 * Cordis bundle for DeepSeek Harness. The native web_search provider and
 * dynamically registered tools share one serving daemon. Only the plugin
 * controls replacement, and no host packages are imported at runtime.
 */
import type { Context } from '@deepseek-ai/cordis';
import { type UpdateChannel } from './binary.js';
export declare const name = "donsetch";
export declare const inject: readonly ["tools"];
export type { UpdateChannel };
export interface DonsetchConfig {
    /** Model-facing tool prefix; default donsetch. */
    toolPrefix?: string;
    /** Release channel for auto-updates. */
    channel?: UpdateChannel;
    /** Auto-download+swap newer donsetch releases. Default true. */
    autoUpdate?: boolean;
    /** Minimum gap between update checks, hours. Default 24. */
    updateIntervalHours?: number;
    /** Per-call MCP timeout, ms. Default 180000. */
    callTimeoutMs?: number;
    /** Initialize + tools/list timeout, ms. Default 20000. */
    bootTimeoutMs?: number;
    /** Fall back to a donsetch already on PATH when download fails. */
    fallbackToPath?: boolean;
    /** donsetch release pinned for fresh installs (floor, not ceiling). */
    pinnedVersion?: string;
}
/** Allow the daemon's own deadline plus response time, bounded by its largest supported budget. */
export declare function callTimeoutFor(name: string, args: unknown, baseMs: number): number;
/** How one tool's `url` field is typed, read from its wire schema. */
export type UrlFieldForm = 'absent' | 'single' | 'batch';
/**
 * Classify a registered tool's `url` field from the JSON Schema document
 * the model sees: absent, one URL per call, or the batch union (web_fetch
 * accepts a string OR an array of up to 12 URLs/handles). A degraded
 * open `json` node reports 'absent' so the guard below stays silent
 * instead of guessing about a field whose type it cannot read.
 */
export declare function urlFieldForm(parameters: unknown): UrlFieldForm;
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
export declare function stringifiedArrayUrlError(pub: string, form: UrlFieldForm, args: unknown): string | null;
export declare function donsetchConfigPath(): string;
export declare function donsetchKeysPath(): string;
export declare function apply(ctx: Context, rawConfig?: DonsetchConfig): {
    dispose(): Promise<void>;
};
