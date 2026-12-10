import type { EgressPolicy } from "../shared/types.js";
import type { LinuxNetworkScope } from "../sandbox/linux-network.js";
export interface LinuxNetworkSummary {
    ruleId?: string;
    target: string;
    blocked: boolean;
    packets: number;
    bytes: number;
}
/** 按规则记录内核计数的增量，每代仅持有一套策略。 */
export declare class LinuxNetworkWatch {
    #private;
    constructor(scope: LinuxNetworkScope, policy: EgressPolicy, emit: (summary: LinuxNetworkSummary) => void);
    get status(): {
        state: "partial" | "active";
        source: string;
    };
    start(): void;
    /** 业务范围退出后读取最后一批计数，再释放内核策略。 */
    close(): Promise<void>;
}
