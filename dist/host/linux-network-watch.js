/** 按规则记录内核计数的增量，每代仅持有一套策略。 */
export class LinuxNetworkWatch {
    #scope;
    #targets;
    #last = new Map();
    #emit;
    #timer;
    #inflight;
    #closing;
    #closed = false;
    #state = "active";
    constructor(scope, policy, emit) {
        this.#scope = scope;
        this.#targets = new Map(policy.rules.map(rule => [
            rule.id,
            [rule.protocol?.toUpperCase(), rule.address, rule.port && `端口 ${rule.port}`]
                .filter(Boolean)
                .join(" / ") || "任意 IP 流量",
        ]));
        this.#emit = emit;
    }
    get status() {
        return { state: this.#state, source: "linux-nftables" };
    }
    start() {
        if (this.#closed || this.#closing || this.#timer)
            return;
        this.#timer = setInterval(() => void this.#sample(), 10000);
        this.#timer.unref();
    }
    #sample() {
        return (this.#inflight ??= Promise.resolve()
            .then(async () => {
            let state = "active";
            for (const counter of await this.#scope.readCounters()) {
                const last = this.#last.get(counter.id);
                this.#last.set(counter.id, counter);
                const packets = counter.packets - (last?.packets ?? 0);
                const bytes = counter.bytes - (last?.bytes ?? 0);
                if (packets < 0 || bytes < 0) {
                    state = "partial";
                    continue;
                }
                if (packets === 0 || counter.action === "allow")
                    continue;
                this.#emit({
                    ruleId: counter.id ?? undefined,
                    target: counter.id === null
                        ? "未匹配预设规则的 IP 流量"
                        : (this.#targets.get(counter.id) ?? counter.id),
                    blocked: counter.action === "deny",
                    packets,
                    bytes,
                });
            }
            this.#state = state;
        })
            .catch(() => {
            this.#state = "partial";
        })
            .finally(() => {
            this.#inflight = undefined;
        }));
    }
    /** 业务范围退出后读取最后一批计数，再释放内核策略。 */
    close() {
        if (this.#closed)
            return Promise.resolve();
        return (this.#closing ??= this.#finishClose().finally(() => {
            this.#closing = undefined;
        }));
    }
    async #finishClose() {
        clearInterval(this.#timer);
        this.#timer = undefined;
        await this.#inflight;
        await this.#sample();
        await this.#scope.close();
        this.#closed = true;
    }
}
//# sourceMappingURL=linux-network-watch.js.map
// Guard 自有导出登记。
import { registerModule as __guardRegisterExports } from "../protect/objects.js"
__guardRegisterExports("host/linux-network-watch.ts", { LinuxNetworkWatch })
