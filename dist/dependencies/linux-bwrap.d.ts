/** 按运行架构验证随包文件；绝不把 x64 二进制用作 ARM 的后备。 */
export declare function bundledBubblewrap(repository: string, architecture?: NodeJS.Architecture): string;
/** 优先使用系统包的安全策略；缺失时使用随插件提供的无 setuid 静态程序。 */
export declare function prepareBubblewrap(repository: string, requested?: string, network?: "none" | "host"): string;
