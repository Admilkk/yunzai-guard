import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parseEgressPolicy } from "../config/egress-policy.js";
const cgroupMount = "/sys/fs/cgroup";
const cgroup2Magic = 0x63677270;
const nftOptions = {
    encoding: "utf8",
    timeout: 1500,
    maxBuffer: 1024 * 1024,
    env: { LANG: "C", PATH: "/usr/sbin:/usr/bin:/sbin:/bin" },
};
const runNftAsync = promisify(execFile);
/** Format the validated numeric target for nftables. */
function addressMatch(input) {
    const [address, prefix] = input.split("/");
    const family = isIP(address);
    const target = prefix === undefined ? address : `${address}/${Number(prefix)}`;
    return `${family === 4 ? "ip" : "ip6"} daddr ${target}`;
}
/** Convert policy selectors into nftables expressions without accepting raw rule text. */
function selectors(rule) {
    const match = [];
    if (rule.address !== undefined)
        match.push(addressMatch(rule.address));
    if (rule.protocol)
        match.push(`meta l4proto ${rule.protocol}`);
    else if (rule.port !== undefined)
        match.push("meta l4proto { tcp, udp }");
    if (rule.port !== undefined)
        match.push(`th dport ${rule.port}`);
    return match.join(" ");
}
function nftPath() {
    for (const executable of ["/usr/sbin/nft", "/sbin/nft"]) {
        if (fs.existsSync(executable))
            return executable;
    }
    throw new Error("Linux network policy requires nftables");
}
function runNft(executable, args) {
    const result = spawnSync(executable, args, {
        ...nftOptions,
        timeout: 5000,
    });
    if (result.error)
        throw result.error;
    if (result.status !== 0)
        throw new Error(`nftables failed (${result.status ?? result.signal}): ${result.stderr.trim()}`);
    return result.stdout;
}
/** Apply a single batch; some nft releases reject a pipe as the -f input. */
function applyNftBatch(executable, input) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "yunzai-guard-nft-"));
    const batch = path.join(directory, "policy.nft");
    try {
        fs.writeFileSync(batch, input, { flag: "wx", mode: 0o600 });
        runNft(executable, ["-f", batch]);
    }
    finally {
        fs.rmSync(batch, { force: true });
        fs.rmdirSync(directory);
    }
}
function resolveParent(configured) {
    const line = fs
        .readFileSync("/proc/self/cgroup", "utf8")
        .split("\n")
        .find(row => row.startsWith("0::"));
    if (!line || fs.statfsSync(cgroupMount).type !== cgroup2Magic)
        throw new Error("Linux network policy requires unified cgroup v2 at /sys/fs/cgroup");
    const parent = fs.realpathSync(configured ?? path.join(cgroupMount, line.slice(3)));
    const relative = path.relative(cgroupMount, parent);
    if (path.isAbsolute(relative) ||
        relative === ".." ||
        relative.startsWith("../") ||
        fs.statfsSync(parent).type !== cgroup2Magic)
        throw new Error("Linux network policy parent must be inside the cgroup v2 mount");
    return parent;
}
/** Keep a snapshot of the installed table with volatile packet and byte totals removed. */
function readTable(output) {
    const { nftables } = JSON.parse(output);
    const counters = new Map();
    const layout = nftables.flatMap(row => {
        if (row.metainfo)
            return [];
        if (!row.counter)
            return [row];
        const { packets, bytes, ...counter } = row.counter;
        counters.set(counter.name, { name: counter.name, packets, bytes });
        return [{ counter }];
    });
    return { counters, layout: JSON.stringify(layout) };
}
/** Install an opt-in IP egress policy before a trusted launcher enters its new cgroup. */
export function createLinuxNetworkScope(options) {
    if (process.platform !== "linux")
        throw new Error("Linux network policy requires Linux");
    const { rules, defaultAction } = parseEgressPolicy({
        rules: options.rules,
        defaultAction: options.defaultAction,
    });
    const policy = rules.map(rule => ({
        id: rule.id,
        action: rule.action,
        match: selectors(rule),
    }));
    policy.push({ id: null, action: defaultAction, match: "" });
    const nft = nftPath();
    const parent = resolveParent(options.cgroupParent);
    const tag = `yunzai_guard_${randomBytes(12).toString("hex")}`;
    const cgroupDirectory = path.join(parent, tag);
    const cgroupName = path.relative(cgroupMount, cgroupDirectory);
    const matchScope = `socket cgroupv2 level ${cgroupName.split("/").length} ${JSON.stringify(cgroupName)}`;
    const setup = [
        `create table inet ${tag}`,
        `add chain inet ${tag} output { type filter hook output priority filter; policy accept; }`,
        `add chain inet ${tag} scoped_egress`,
        `add rule inet ${tag} output ${matchScope} jump scoped_egress`,
    ];
    for (const [index, rule] of policy.entries()) {
        const counter = `rule_${index}`;
        const verdict = rule.action === "deny" ? "reject" : "accept";
        setup.push(`add counter inet ${tag} ${counter}`);
        setup.push(`add rule inet ${tag} scoped_egress${rule.match ? ` ${rule.match}` : ""} counter name ${counter} ${verdict}`);
    }
    fs.mkdirSync(cgroupDirectory, { mode: 0o700 });
    const removeRules = () => {
        try {
            runNft(nft, ["delete", "table", "inet", tag]);
        }
        catch (error) {
            // A timed out CLI may have applied the transaction without receiving its ACK.
            const reply = JSON.parse(runNft(nft, ["-j", "list", "tables", "inet"]));
            if (reply.nftables.some(row => row.table?.name === tag))
                throw error;
        }
    };
    const listTable = ["-j", "list", "table", "inet", tag];
    let installedLayout;
    try {
        applyNftBatch(nft, `${setup.join("\n")}\n`);
        installedLayout = readTable(runNft(nft, listTable)).layout;
    }
    catch (error) {
        // The kernel applies a batch atomically. A terminated CLI may have lost its ACK.
        const failures = [error];
        try {
            fs.rmdirSync(cgroupDirectory);
        }
        catch (cleanupError) {
            failures.push(cleanupError);
        }
        try {
            removeRules();
        }
        catch (cleanupError) {
            failures.push(cleanupError);
        }
        if (failures.length > 1)
            throw new AggregateError(failures, `Linux network policy setup and cleanup failed for ${cgroupDirectory}`);
        throw error;
    }
    let directoryRemoved = false;
    let rulesRemoved = false;
    return {
        tag,
        cgroupDirectory,
        command(executable, args) {
            if (directoryRemoved || !path.isAbsolute(executable))
                throw new Error("Linux network scope requires an active cgroup and absolute launcher path");
            return {
                command: "/bin/sh",
                args: [
                    "-ec",
                    'printf "%s\\n" "$$" > "$1/cgroup.procs"; shift; exec "$@"',
                    "yunzai-guard-network",
                    cgroupDirectory,
                    executable,
                    ...args,
                ],
            };
        },
        async readCounters() {
            if (rulesRemoved)
                throw new Error("Linux network scope is closed");
            const { stdout } = await runNftAsync(nft, listTable, nftOptions);
            const { counters, layout } = readTable(stdout);
            if (layout !== installedLayout)
                throw new Error("Linux network policy table changed after installation");
            return policy.map(({ id, action }, index) => {
                const counter = counters.get(`rule_${index}`);
                if (!counter ||
                    !Number.isSafeInteger(counter.packets) ||
                    !Number.isSafeInteger(counter.bytes) ||
                    counter.packets < 0 ||
                    counter.bytes < 0)
                    throw new Error("Invalid Linux network counter data");
                return { id, action, packets: counter.packets, bytes: counter.bytes };
            });
        },
        close() {
            // Removal fails while any workload still occupies the cgroup. Keep filtering until then.
            if (!directoryRemoved) {
                try {
                    fs.rmdirSync(cgroupDirectory);
                }
                catch (error) {
                    if (error.code !== "ENOENT")
                        throw error;
                }
                directoryRemoved = true;
            }
            if (!rulesRemoved) {
                removeRules();
                rulesRemoved = true;
            }
        },
    };
}
//# sourceMappingURL=linux-network.js.map
// Guard 自有导出登记。
import { registerModule as __guardRegisterExports } from "../protect/objects.js"
__guardRegisterExports("sandbox/linux-network.ts", { createLinuxNetworkScope })
