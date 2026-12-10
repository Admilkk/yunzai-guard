export interface WindowsTcpRow {
    localPort: number;
    remote: string;
    remotePort: number;
    owner: number;
    state: string;
}
/** 保留未知状态供启动检查拒绝；不能因漏掉畸形 TCP 行而误认端口归属。 */
export declare function parseWindowsTcpTable(stdout: string): WindowsTcpRow[];
/** Windows 自带的只读 TCP 快照；-q 包含非监听的 BOUND 项，不调用 NetTCPIP/CIM。 */
export declare function readWindowsTcpTable(): Promise<WindowsTcpRow[]>;
