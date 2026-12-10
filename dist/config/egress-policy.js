import { isIP } from "node:net";
import { keys, number, object, string } from "./validation.js";
function networkAction(value, location) {
    if (value !== "audit" && value !== "allow" && value !== "deny")
        throw new TypeError(`${location} 须为 audit、allow 或 deny`);
    return value;
}
/** 只允许系统防火墙可以直接匹配的地址及协议。 */
export function parseEgressPolicy(value) {
    const location = "settings.sandbox.egress";
    const input = object(value, location);
    keys(input, ["rules", "defaultAction"], location);
    const rows = input.rules === undefined ? [] : input.rules;
    if (!Array.isArray(rows) || rows.length > 128)
        throw new TypeError(`${location}.rules 须为至多 128 项的列表`);
    const ids = new Set();
    const rules = rows.map((row, index) => {
        const at = `${location}.rules[${index}]`;
        const rule = object(row, at);
        keys(rule, ["id", "action", "address", "port", "protocol"], at);
        const id = string(rule.id, `${at}.id`, 64);
        if (!/^[A-Za-z0-9_.-]+$/.test(id) || ids.has(id))
            throw new TypeError(`${at}.id 无效或重复`);
        ids.add(id);
        const result = { id, action: networkAction(rule.action, `${at}.action`) };
        if (rule.address !== undefined) {
            const address = string(rule.address, `${at}.address`, 64);
            const [ip, prefix, surplus] = address.split("/");
            const family = isIP(ip);
            if (!family ||
                ip.includes("%") ||
                surplus !== undefined ||
                (prefix !== undefined &&
                    (!/^\d{1,3}$/.test(prefix) || Number(prefix) > (family === 4 ? 32 : 128))))
                throw new TypeError(`${at}.address 须为 IP 或 CIDR`);
            result.address = address;
        }
        if (rule.port !== undefined)
            result.port = number(rule.port, 0, `${at}.port`, 1, 65535);
        if (rule.protocol !== undefined) {
            if (rule.protocol !== "tcp" && rule.protocol !== "udp")
                throw new TypeError(`${at}.protocol 须为 tcp 或 udp`);
            result.protocol = rule.protocol;
        }
        return Object.freeze(result);
    });
    return Object.freeze({
        rules: Object.freeze(rules),
        defaultAction: networkAction(input.defaultAction === undefined ? "audit" : input.defaultAction, `${location}.defaultAction`),
    });
}
//# sourceMappingURL=egress-policy.js.map
// Guard 自有导出登记。
import { registerModule as __guardRegisterExports } from "../protect/objects.js"
__guardRegisterExports("config/egress-policy.ts", { parseEgressPolicy })
