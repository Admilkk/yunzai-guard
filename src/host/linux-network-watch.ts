import type { EgressPolicy } from "../shared/types.js"
import type { LinuxNetworkScope, LinuxNetworkCounter } from "../sandbox/linux-network.js"

export interface LinuxNetworkSummary {
  ruleId?: string
  target: string
  blocked: boolean
  packets: number
  bytes: number
}

/** 按规则记录内核计数的增量，每代仅持有一套策略。 */
export class LinuxNetworkWatch {
  readonly #scope: LinuxNetworkScope
  readonly #targets: Map<string, string>
  readonly #last = new Map<string | null, LinuxNetworkCounter>()
  readonly #emit: (summary: LinuxNetworkSummary) => void
  #timer?: ReturnType<typeof setInterval>
  #inflight?: Promise<void>
  #closing?: Promise<void>
  #closed = false
  #state: "active" | "partial" = "active"

  constructor(
    scope: LinuxNetworkScope,
    policy: EgressPolicy,
    emit: (summary: LinuxNetworkSummary) => void,
  ) {
    this.#scope = scope
    this.#targets = new Map(
      policy.rules.map(rule => [
        rule.id,
        [rule.protocol?.toUpperCase(), rule.address, rule.port && `端口 ${rule.port}`]
          .filter(Boolean)
          .join(" / ") || "任意 IP 流量",
      ]),
    )
    this.#emit = emit
  }

  get status() {
    return { state: this.#state, source: "linux-nftables" }
  }

  start(): void {
    if (this.#closed || this.#closing || this.#timer) return
    this.#timer = setInterval(() => void this.#sample(), 10000)
    this.#timer.unref()
  }

  #sample(): Promise<void> {
    return (this.#inflight ??= Promise.resolve()
      .then(async () => {
        let state: "active" | "partial" = "active"
        for (const counter of await this.#scope.readCounters()) {
          const last = this.#last.get(counter.id)
          this.#last.set(counter.id, counter)
          const packets = counter.packets - (last?.packets ?? 0)
          const bytes = counter.bytes - (last?.bytes ?? 0)
          if (packets < 0 || bytes < 0) {
            state = "partial"
            continue
          }
          if (packets === 0 || counter.action === "allow") continue
          this.#emit({
            ruleId: counter.id ?? undefined,
            target:
              counter.id === null
                ? "未匹配预设规则的 IP 流量"
                : (this.#targets.get(counter.id) ?? counter.id),
            blocked: counter.action === "deny",
            packets,
            bytes,
          })
        }
        this.#state = state
      })
      .catch(() => {
        this.#state = "partial"
      })
      .finally(() => {
        this.#inflight = undefined
      }))
  }

  /** 业务范围退出后读取最后一批计数，再释放内核策略。 */
  close(): Promise<void> {
    if (this.#closed) return Promise.resolve()
    return (this.#closing ??= this.#finishClose().finally(() => {
      this.#closing = undefined
    }))
  }

  async #finishClose(): Promise<void> {
    clearInterval(this.#timer)
    this.#timer = undefined
    await this.#inflight
    await this.#sample()
    await this.#scope.close()
    this.#closed = true
  }
}
