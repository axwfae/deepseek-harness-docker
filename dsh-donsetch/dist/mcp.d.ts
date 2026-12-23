/**
 * MCP JSON-RPC 2.0 client over stdio, speaking to a supervised
 * `donsetch mcp` child process. Ported from the battle-tested
 * donsetch pi-extension with the same discipline: newline-delimited
 * frames, per-request timeouts, real cancellation (the server gets
 * notifications/cancelled and the in-flight work actually stops),
 * EPIPE-safe streams, and stderr isolation.
 */
export interface McpTool {
    name: string;
    description?: string;
    inputSchema?: Record<string, unknown>;
}
export interface McpResult {
    content?: Array<{
        type?: string;
        text?: string;
        [key: string]: unknown;
    } & Record<string, unknown>>;
    isError?: boolean;
    [key: string]: unknown;
}
export interface McpOptions {
    /** Command argv for the donsetch binary, e.g. [bin, 'mcp']. */
    cmd: string[];
    callTimeoutMs: number;
    bootTimeoutMs: number;
    cwd?: string;
    /** Test seam: extra env vars. */
    env?: NodeJS.ProcessEnv;
}
/** The Rust CLI treats unrelated DONSETCH_* variables as config warnings. */
export declare function daemonEnv(): NodeJS.ProcessEnv;
/** Native binaries run directly. Windows batch wrappers require cmd.exe.
 * Pass the path through one quoted environment expansion, with delayed
 * expansion off. Only fixed subcommands ever enter the command string. */
export declare function daemonCommand(cmd: string[], env?: NodeJS.ProcessEnv): {
    file: string;
    args: string[];
    options: {
        env: NodeJS.ProcessEnv;
        windowsVerbatimArguments?: undefined;
    };
} | {
    file: string;
    args: string[];
    options: {
        env: {
            DSH_DONSETCH_WRAPPER: string;
        };
        windowsVerbatimArguments: boolean;
    };
};
/**
 * The MCP client owns ONE child process at a time. start() spawns and
 * initializes; after an exit the client resets to the stopped state
 * and every in-flight request is rejected with an exit error. Callers
 * restarted via start() later get a fresh child.
 */
export declare class McpClient {
    readonly tools: McpTool[];
    serverVersion: string | null;
    lastError: string | null;
    private readonly opts;
    private proc;
    private nextId;
    private pending;
    private buffer;
    private stderrTail;
    private starting;
    constructor(options: McpOptions);
    get running(): boolean;
    get healthy(): boolean;
    /** Fail locally instead of leaving an over-limit frame without a matching reply. */
    private write;
    private makeRequest;
    /** Spawn a fresh child, handshake, and pull tools/list. */
    start(): Promise<void>;
    private launch;
    private initialize;
    private listTools;
    /**
     * Call a registered tool. When the signal aborts we tell the real
     * server to stop the in-flight work, not just abandon it.
     */
    callTool(name: string, args: unknown, signal?: AbortSignal, timeoutMs?: number): Promise<McpResult>;
    /** Bounded diagnostics for the host, never forwarded into tool errors. */
    stderrTailText(): string;
    private rejectPending;
    /** Close stdin first so the daemon can clean up its browser sessions. */
    dispose(graceMs?: number): Promise<void>;
    kill(): void;
}
