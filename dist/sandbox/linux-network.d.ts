import type { EgressAction, EgressRule } from "../shared/types.js";
export interface LinuxNetworkCounter {
    id: string | null;
    action: EgressAction;
    packets: number;
    bytes: number;
}
interface ScopeOptions {
    rules: readonly EgressRule[];
    defaultAction?: EgressAction;
    cgroupParent?: string;
}
export interface LinuxNetworkScope {
    tag: string;
    cgroupDirectory: string;
    command(executable: string, args: readonly string[]): {
        command: string;
        args: string[];
    };
    readCounters(): Promise<LinuxNetworkCounter[]>;
    close(): void;
}
/** Install an opt-in IP egress policy before a trusted launcher enters its new cgroup. */
export declare function createLinuxNetworkScope(options: ScopeOptions): LinuxNetworkScope;
export {};
