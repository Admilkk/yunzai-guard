export interface WindowsNetworkEvent {
    timestamp: number;
    pid: number;
    protocol: "tcp" | "udp";
    direction: "outbound";
    outcome: "allowed" | "blocked";
    address: string;
    port: number;
    remote: string;
}
export interface WindowsNetworkStatus {
    state: "pending" | "active" | "partial" | "unavailable";
    reason?: "access-denied" | "read-failed" | "no-matching-events" | "record-limit" | "process-scope" | "log-reset";
    eventCount: number;
    /** 已知跳过数的下界。日志轮转或未捕获的短命进程无法计数。 */
    dropped: number;
    lastPollAt?: number;
    cursor?: string;
}
interface Batch {
    events: WindowsNetworkEvent[];
    reason?: WindowsNetworkStatus["reason"];
    cursor?: string;
    rootCreated?: number;
    dropped: number;
}
export declare function parseWindowsNetworkBatch(output: string, since: number): Batch;
export declare function readWindowsNetworkEvents(root: number, since: number, after?: string, rootCreated?: number, confirmedAt?: number): Promise<Batch>;
/** 读取 WFP 机会性证据。权限受限、证据不足或已停止时均保留原 TCP 采样路径。 */
export declare class WindowsNetworkEvents {
    #private;
    constructor(root: number, startedAtMs: number, onEvent: (event: WindowsNetworkEvent) => void, read?: typeof readWindowsNetworkEvents);
    get status(): WindowsNetworkStatus;
    start(): void;
    sample(): Promise<void>;
    stop(): void;
}
export {};
