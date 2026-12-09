import { isIP } from "node:net"
import { powershell } from "./platform.js"
import { endpoint, isLoopback } from "./usage.js"

export interface WindowsNetworkEvent {
  timestamp: number
  pid: number
  protocol: "tcp" | "udp"
  direction: "outbound"
  outcome: "allowed" | "blocked"
  address: string
  port: number
  remote: string
}

export interface WindowsNetworkStatus {
  state: "pending" | "active" | "partial" | "unavailable"
  reason?:
    | "access-denied"
    | "read-failed"
    | "no-matching-events"
    | "record-limit"
    | "process-scope"
    | "log-reset"
  eventCount: number
  /** 已知跳过数的下界。日志轮转或未捕获的短命进程无法计数。 */
  dropped: number
  lastPollAt?: number
  cursor?: string
}

interface Batch {
  events: WindowsNetworkEvent[]
  reason?: WindowsNetworkStatus["reason"]
  cursor?: string
  rootCreated?: number
  dropped: number
}

const intervalMs = 30000
const maxRecords = 512
const maxScope = 128
const scopeToleranceMs = 5000
const recordId = /^(0|[1-9][0-9]{0,18})$/

/** 只查询业务进程树当前可确认的 PID。查询读取既有日志，不更改系统审计策略。 */
function query(
  root: number,
  since: number,
  confirmedAt: number,
  after?: string,
  identity?: number,
): string {
  return `
$ErrorActionPreference='Stop'
$root=${root}; $since=${since}; $cursor=[long]'${after ?? "0"}'
function result($data) { [pscustomobject]$data | ConvertTo-Json -Depth 4 -Compress }
function noMatches($errorRecord) { $errorRecord.FullyQualifiedErrorId -like 'NoMatchingEventsFound,*' }
try {
  $tail=Get-WinEvent -LogName Security -MaxEvents 1
} catch {
  if (noMatches $_) { result @{cursor='0'; rows=@(); reset=($cursor -gt 0)} }
  elseif ($_.Exception -is [UnauthorizedAccessException] -or $_.CategoryInfo.Category -eq 'PermissionDenied') { result @{error='access-denied'} }
  else { result @{error='read-failed'} }
  exit
}
$end=[long]$tail.RecordId
$reset=$cursor -gt $end
if ($reset) { $cursor=0 }
try {
  $snapshot=@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate)
  $processes=@{}; $children=@{}
  foreach ($p in $snapshot) {
    if ($null -eq $p.CreationDate) { continue }
    $id=[int]$p.ProcessId; $parent=[int]$p.ParentProcessId
    $processes[$id]=([datetimeoffset]$p.CreationDate).ToUnixTimeMilliseconds()
    if (-not $children.ContainsKey($parent)) { $children[$parent]=[System.Collections.Generic.List[int]]::new() }
    $children[$parent].Add($id)
  }
  $created=$processes[$root]
  if ($null -eq $created -or $created -lt ($since-${scopeToleranceMs}) -or $created -gt ${confirmedAt} -or (${identity ?? 0} -ne 0 -and $created -ne ${identity ?? 0})) {
    result @{error='process-scope'}
    exit
  }
  $scope=@{}; $scope[$root]=$created
  $queue=[System.Collections.Generic.List[int]]::new(); $queue.Add($root)
  $limited=$false
  for ($i=0; $i -lt $queue.Count; $i++) {
    $parent=$queue[$i]
    foreach ($child in $children[$parent]) {
      if ($scope.ContainsKey($child) -or $processes[$child] -lt $scope[$parent]) { continue }
      if ($scope.Count -ge ${maxScope}) { $limited=$true; break }
      $scope[$child]=$processes[$child]; $queue.Add($child)
    }
    if ($limited) { break }
  }
  $ids=$queue.ToArray()
  $filters=[System.Collections.Generic.List[string]]::new()
  for ($i=0; $i -lt $ids.Length; $i+=8) {
    $clauses=@(for ($j=$i; $j -lt [math]::Min($i+8,$ids.Length); $j++) {
      "Data[@Name='ProcessID']='" + $ids[$j] + "'"
    })
    $filters.Add("<Select Path='Security'>*[System[(EventID=5156 or EventID=5157) and EventRecordID &gt; " + $cursor + " and EventRecordID &lt;= " + $end + " and TimeCreated[@SystemTime &gt;= '${new Date(since).toISOString()}']]][EventData[Data[@Name='Direction']='%%14593' and (" + ($clauses -join ' or ') + ")]]</Select>")
  }
  $rows=@(); $truncated=$false
  if ($end -gt $cursor) {
    $filter=[xml]("<QueryList><Query Id='0' Path='Security'>" + ($filters -join '') + "</Query></QueryList>")
    try {
      $records=@(Get-WinEvent -FilterXml $filter -MaxEvents ${maxRecords + 1})
      $truncated=$records.Length -gt ${maxRecords}
      $rows=@($records | Select-Object -First ${maxRecords} | ForEach-Object {
        $entry=$_
        $data=@{}
        foreach ($field in ([xml]$entry.ToXml()).Event.EventData.Data) { $data[$field.Name]=[string]$field.'#text' }
        $owner=[int]$data.ProcessID
        if ($scope.ContainsKey($owner) -and $null -ne $entry.TimeCreated) {
          $when=([datetimeoffset]$entry.TimeCreated).ToUnixTimeMilliseconds()
          if ($when -ge $scope[$owner]) {
            @{id=[string]$entry.RecordId; time=$when; pid=$owner; code=$entry.Id; direction=$data.Direction; protocol=$data.Protocol; address=$data.DestAddress; port=$data.DestPort}
          }
        }
      })
    } catch {
      if (-not (noMatches $_)) { throw }
    }
  }
  result @{cursor=[string]$end; rows=$rows; reset=$reset; scopeLimited=$limited; rootCreated=$created; truncated=$truncated}
} catch {
  if ($_.Exception -is [UnauthorizedAccessException] -or $_.CategoryInfo.Category -eq 'PermissionDenied') { result @{error='access-denied'} }
  else { result @{error='read-failed'} }
}
`
}

export function parseWindowsNetworkBatch(output: string, since: number): Batch {
  const batch = JSON.parse(output) as Record<string, unknown>
  if (
    batch.error === "access-denied" ||
    batch.error === "process-scope" ||
    batch.error === "read-failed"
  )
    return { events: [], dropped: 0, reason: batch.error }
  if (
    typeof batch.cursor !== "string" ||
    !recordId.test(batch.cursor) ||
    !Array.isArray(batch.rows) ||
    batch.rows.length > maxRecords
  )
    throw new TypeError("Invalid Windows WFP query response")
  const rootCreated = batch.rootCreated
  if (
    rootCreated !== undefined &&
    (typeof rootCreated !== "number" || !Number.isSafeInteger(rootCreated))
  )
    throw new TypeError("Invalid Windows WFP process creation time")

  const events: WindowsNetworkEvent[] = []
  const seen = new Set<string>()
  // Get-WinEvent returns newest entries first. This also preserves record order for equal timestamps.
  for (const row of batch.rows.reverse()) {
    if (
      !row ||
      typeof row.id !== "string" ||
      !recordId.test(row.id) ||
      BigInt(row.id) > BigInt(batch.cursor) ||
      seen.has(row.id) ||
      !Number.isSafeInteger(row.time) ||
      row.time < since ||
      !Number.isSafeInteger(row.pid) ||
      row.pid < 1 ||
      row.direction !== "%%14593" ||
      (row.code !== 5156 && row.code !== 5157) ||
      (row.protocol !== "6" && row.protocol !== "17") ||
      typeof row.address !== "string" ||
      row.address.length > 64 ||
      !isIP(row.address) ||
      isLoopback(row.address) ||
      typeof row.port !== "string" ||
      !/^\d{1,5}$/.test(row.port)
    )
      continue
    const port = Number(row.port)
    if (port < 1 || port > 65535) continue
    seen.add(row.id)
    events.push({
      timestamp: row.time,
      pid: row.pid,
      protocol: row.protocol === "6" ? "tcp" : "udp",
      direction: "outbound",
      outcome: row.code === 5156 ? "allowed" : "blocked",
      address: row.address,
      port,
      remote: endpoint(row.address, port),
    })
  }
  const dropped = batch.truncated === true ? 1 : 0
  const reason = batch.reset
    ? "log-reset"
    : dropped
      ? "record-limit"
      : batch.scopeLimited
        ? "process-scope"
        : undefined
  return { events, cursor: batch.cursor, rootCreated, dropped, reason }
}

export async function readWindowsNetworkEvents(
  root: number,
  since: number,
  after?: string,
  rootCreated?: number,
  confirmedAt = Date.now(),
): Promise<Batch> {
  if (
    process.platform !== "win32" ||
    !Number.isSafeInteger(root) ||
    root < 2 ||
    root > 0x7fffffff ||
    !Number.isSafeInteger(since) ||
    since <= 0 ||
    since > Date.now() + scopeToleranceMs ||
    !Number.isSafeInteger(confirmedAt) ||
    confirmedAt < since ||
    (after !== undefined && (!recordId.test(after) || BigInt(after) > 0x7fffffffffffffffn)) ||
    (rootCreated !== undefined && !Number.isSafeInteger(rootCreated))
  )
    return { events: [], dropped: 0, reason: "read-failed" }
  return parseWindowsNetworkBatch(
    await powershell(query(root, since, confirmedAt, after, rootCreated)),
    since,
  )
}

/** 读取 WFP 机会性证据。权限受限、证据不足或已停止时均保留原 TCP 采样路径。 */
export class WindowsNetworkEvents {
  readonly #read: typeof readWindowsNetworkEvents
  readonly #root: number
  readonly #since: number
  readonly #confirmedAt = Date.now()
  readonly #onEvent: (event: WindowsNetworkEvent) => void
  #status: WindowsNetworkStatus = { state: "pending", eventCount: 0, dropped: 0 }
  #rootCreated?: number
  #timer?: ReturnType<typeof setInterval>
  #epoch = 0
  #running = false

  constructor(
    root: number,
    startedAtMs: number,
    onEvent: (event: WindowsNetworkEvent) => void,
    read = readWindowsNetworkEvents,
  ) {
    this.#root = root
    this.#since = startedAtMs
    this.#onEvent = onEvent
    this.#read = read
  }

  get status(): WindowsNetworkStatus {
    return { ...this.#status }
  }

  start(): void {
    if (this.#timer) return
    this.#timer = setInterval(() => void this.sample(), intervalMs)
    this.#timer.unref()
    void this.sample()
  }

  async sample(): Promise<void> {
    if (!this.#timer || this.#running) return
    this.#running = true
    const epoch = this.#epoch
    try {
      const batch = await this.#read(
        this.#root,
        this.#since,
        this.#status.cursor,
        this.#rootCreated,
        this.#confirmedAt,
      )
      if (epoch !== this.#epoch) return
      this.#rootCreated ??= batch.rootCreated
      const eventCount = this.#status.eventCount + batch.events.length
      const reason = batch.reason ?? (eventCount === 0 ? "no-matching-events" : undefined)
      const state =
        reason === "access-denied" || reason === "read-failed"
          ? "unavailable"
          : reason
            ? "partial"
            : "active"
      this.#status = {
        state,
        reason,
        eventCount,
        dropped: this.#status.dropped + batch.dropped,
        lastPollAt: Date.now(),
        cursor: batch.cursor ?? this.#status.cursor,
      }
      for (const event of batch.events) {
        if (epoch !== this.#epoch) break
        try {
          this.#onEvent(event)
        } catch {
          // 宿主记录失败不影响后续采集。
        }
      }
    } catch {
      if (epoch === this.#epoch)
        this.#status = {
          ...this.#status,
          state: "unavailable",
          reason: "read-failed",
          lastPollAt: Date.now(),
        }
    } finally {
      this.#running = false
    }
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer)
    this.#timer = undefined
    this.#epoch++
  }
}
