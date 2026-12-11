# ARM64 支持

这里的 ARM64 指 64 位 AArch64，不包括 32 位 ARM/armv7。Android/Termux 也不是 Linux OS 沙箱的支持环境。

## Linux ARM64

- 可直接启动 Guard launcher 使用 managed、审计和控制面板，也可使用 Linux OS 沙箱。需要项目支持的 ARM64 Node。
- OS 沙箱选用匹配当前 Node 架构的静态 bubblewrap，并校验 ELF machine、大小和 SHA-256。ARM64 使用独立的 manifest 与二进制；不退回 x64 或 managed。
- AArch64 seccomp、命名空间与 cgroup v2/nftables scoped egress 保留原先的安全要求。缺少所需内核功能或权限时，按原规则拒绝，不放宽隔离。
- 包名为 `yunzai-guard-v<VERSION>-linux-arm64.tar.gz`，不使用 x64 包替代。编译好的 `release` Git 分支包含两个 Linux 架构的原生组件。
- Linux ARM64 支持通过 `process-identity` 自动接管 PM2。需要启动临时 Inspector 时，PM2 daemon 须使用已核验的 Node.js 官方 `v24.22.1` `linux-arm64`（glibc）归档中的 `node`。辅助程序通过 pidfd 和 `/proc` 核验直接父进程及实际运行的 ELF 镜像。未核验的 Node 构建无法触发临时 Inspector。

## Windows 11 ARM64

- 使用 ARM64 Node 与 .NET Framework 4.8.1，直接启动 Guard launcher。Guard 使用对应架构的固定官方 Node 24.22.1，并验证 SHA-256。专用 ARM64 进程身份辅助器验证 ARM64 PE，只处理已持有的本机子进程，不开放 Inspector。
- 支持常规 managed 启动和 AppContainer / Job Object OS 沙箱。WFP 过滤复用经过固定 SHA-256 校验的托管 broker。动态出站过滤的实测不等同 Windows Security 5156/5157 现场日志采集已经验收。
- 包名为 `yunzai-guard-v<VERSION>-win-arm64.zip`。更新以运行中的 Node 架构选包；原生 ARM64 Node 不会回退到 x64。如果继续用 Windows 仿真的 x64 Node，更新仍选择 x64 包，不会自动迁移到 ARM64。
- 如从旧版切换到原生 ARM64，先停止原实例，再安装与启动 ARM64 包；不要同时启动两份 Guard。面向非正常退出的恢复、升级回滚和后续启动也要经过原生硬件验收。

## 未开放的模式

Windows ARM64 的原生身份辅助器仅用于本机子进程生命周期。Windows PM2 自动接管和 Windows 私有 AppContainer Node 实验模式仍仅支持 x64。Windows ARM64 可直接启动 `node plugins/yunzai-guard/dist/launcher.js`。macOS 仍为实验性 managed 模式，不提供 Linux OS 沙箱。

## 构建与发布验证

Linux 的 ARM64 bubblewrap 使用 Zig 0.16.0 构建为 aarch64-linux-musl 静态二进制，来自固定摘要的 bubblewrap 0.12.0 和 Alpine libcap 2.78。Alpine APK 签名与数据归档摘要已核对；源码包、公钥及锁定的散列随仓库保存。维护者可用以下命令复核预构建文件：

```sh
node scripts/build-bubblewrap.mjs
node scripts/build-bubblewrap.mjs --build tests/runs/<fresh-directory> /path/to/zig --arch arm64
node scripts/build-process-identity.mjs --build --target linux-arm64 --output tests/runs/<another-fresh-directory>
```

稳定版的 Release workflow 固定源码提交。Linux ARM64 在真机上执行原生 bubblewrap、OS 沙箱和 cgroup v2/nftables 出站回归，不用 x64 交叉编译结果代替。Windows 在真 ARM64 runner 生成生产包并用同一份 ZIP 执行启动、TCP/资源采样、更新、回滚与崩溃恢复；待发资产逐项核验文件、架构与摘要。未验收的压缩包不上传为 Actions artifact，发布默认关闭。参见 [GitHub 托管 runner](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)。

## PM2 接管验收

在 QEMU 全系统运行的 Debian 12 ARM64（内核 `6.1.0-58-arm64`）上，用普通用户运行官方 Node.js `24.22.1` 和 PM2 `6.0.14`。`managed` 场景在已有其他应用的 daemon 中接管目标应用，`os-sandbox` 场景使用新启动的 daemon。两个场景均从原始 `app.js` 入口完成交接并上线，各执行一次 `pm2 restart` 和 `pm2 reload`。断言覆盖应用 ID、旧宿主和工作进程退出，以及同一 daemon 下的另一个应用持续运行。为了适应全系统模拟的速度，本次使用单轮操作和延长后的测试等待时间。

同一环境的原生协议探针通过 9 个场景，涵盖真实 Inspector 激活、关闭 SIGUSR1 激活的配置、未知 Node 镜像、父进程身份不符、请求格式及截止时间验证。兼容性工作流包含 Linux ARM64 和 PM2 `6.0.14` 的冒烟项。

最终发布包在该虚拟机上通过 PM2 冷启动接管复测和 6 项 Inspector 回归。预检的 HTTP 探测超时后，Guard 停止尝试激活并保留已打开的 Inspector。回归还确认 Guard 能关闭自己创建的临时端点。
