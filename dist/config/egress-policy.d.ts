import type { EgressPolicy } from "../shared/types.js";
/** 只允许系统防火墙可以直接匹配的地址及协议。 */
export declare function parseEgressPolicy(value: unknown): EgressPolicy;
