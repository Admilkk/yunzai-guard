import { type Description } from "./descriptions.js";
type Replace = (object: object, key: string, name: string, value: unknown) => void;
/** Node 每次实际派发 HTTP 请求前会调用 dispatcher，含重定向及连接复用。 */
export declare function installFetch(replace: Replace, active: () => boolean, inspect: (description: Description, plugin: string) => void, attribution: () => string): void;
export {};
