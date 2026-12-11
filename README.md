<div align="center">

# Yunzai Guard

🛡️ **_TRSS-Yunzai / 玖璃的进程接管、行为审计与函数完整性防护插件_**

[![CI](https://github.com/Admilkk/yunzai-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/Admilkk/yunzai-guard/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Admilkk/yunzai-guard?style=flat&logo=github)](https://github.com/Admilkk/yunzai-guard/releases)
[![License](https://img.shields.io/github/license/Admilkk/yunzai-guard?style=flat&logo=gnu)](LICENSE)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D23.11-3C873A?style=flat&logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat&logo=typescript&logoColor=white)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20macOS-blue?style=flat)
[![QQ 群](https://img.shields.io/badge/QQ%20群-833016696-12B7F5?style=flat&logo=qq&logoColor=white)](https://qun.qq.com/universal-share/share?ac=1&authKey=EcUQyFcyHxJ43n%2BIQ32YofDTWJF4Xcy9zLmsWWy2sMmBAezWtiQfrH%2FV6TqGRcdm&busi_data=eyJncm91cENvZGUiOiI4MzMwMTY2OTYiLCJ0b2tlbiI6InNsT1NRTkVWb1UyMWRRbDdBMnFVaS93YU5mMENjVEJldmg1QmVvRVVaWUpWVU11Z2ZSWC8vWFZ0R01kcDZyZ2EiLCJ1aW4iOiIyMTczMzAyMTQ0In0%3D&data=Mey29tuFq8ImC1yGNKOZHwKJHLVEr2eCx2Vnm0VvLr1AnusAaT_pDx4kDq73WWsCK2BYs9oUbf4juF7cRTLbnw&svctype=4&tempid=h5_group_info)

💬 交流与反馈 QQ 群：[**833016696**](https://qun.qq.com/universal-share/share?ac=1&authKey=EcUQyFcyHxJ43n%2BIQ32YofDTWJF4Xcy9zLmsWWy2sMmBAezWtiQfrH%2FV6TqGRcdm&busi_data=eyJncm91cENvZGUiOiI4MzMwMTY2OTYiLCJ0b2tlbiI6InNsT1NRTkVWb1UyMWRRbDdBMnFVaS93YU5mMENjVEJldmg1QmVvRVVaWUpWVU11Z2ZSWC8vWFZ0R01kcDZyZ2EiLCJ1aW4iOiIyMTczMzAyMTQ0In0%3D&data=Mey29tuFq8ImC1yGNKOZHwKJHLVEr2eCx2Vnm0VvLr1AnusAaT_pDx4kDq73WWsCK2BYs9oUbf4juF7cRTLbnw&svctype=4&tempid=h5_group_info)

</div>

---

Yunzai Guard 以独立插件形式运行，**不修改 Yunzai 核心与业务插件源码**。它接管 Yunzai 工作进程，在业务代码加载前安装监控，记录插件的网络、文件、子进程、原生扩展与关键函数变化，并按规则审计、拒绝或重建进程。

> [!IMPORTANT]
> 默认的 `managed` 模式与业务插件共享 JS 环境，用于**观察与审计**，不是针对恶意代码的安全边界。需要强隔离时请使用[系统隔离](https://github.com/Admilkk/yunzai-guard/blob/main/docs/SANDBOX.md)。完整边界见[安全说明](SECURITY.md)。

## 安装 💡

**环境要求**：Windows x64 / Windows 11 ARM64（ARM64 需要 .NET Framework 4.8.1）、Linux x64 / ARM64 或 macOS（实验）、Node.js `>=23.11.0`，以及能正常启动的 [TRSS-Yunzai](https://github.com/TimeRainStarSky/Yunzai) 或 [玖璃（JiuLi）](https://github.com/HL-z7/JiuLi)。PM2 可选（`>=5.0.0`，fork 单实例）。

在 Yunzai 根目录执行（推荐）：

```sh
git clone --depth=1 -b release https://github.com/Admilkk/yunzai-guard.git ./plugins/yunzai-guard
```

`release` 分支是编译好的发布版，免编译即可使用。之后直接发送 `#guard更新`、在控制台点“立即更新”，或在插件目录 `git pull` 都能更新。Windows 首次启动会下载并校验固定版本的 Node 运行时。

Linux ARM64 和 Windows 11 ARM64 均支持直接启动 Guard。Linux 使用匹配架构的静态 bubblewrap；Windows ARM64 使用固定 SHA-256 的 ARM64 Node 和对应的进程身份辅助器。Linux ARM64 也支持 PM2 自动接管，临时 Inspector 激活要求通过身份核验的官方 ARM64 Node。Windows ARM64 的 PM2 自动接管尚未开放。详见 [ARM64 支持与验证边界](https://github.com/Admilkk/yunzai-guard/blob/main/docs/ARM64.md)。

<details><summary>也可以下载发布包</summary>

从 [Releases](https://github.com/Admilkk/yunzai-guard/releases) 下载对应平台的包，解压为 `plugins/yunzai-guard`，同样支持 `#guard更新` 与控制台更新：

| 资产                                 | 说明                                               |
| ------------------------------------ | -------------------------------------------------- |
| `yunzai-guard-v*-win-x64.zip`        | Windows x64 包，内置对应架构的固定 Node 运行时     |
| `yunzai-guard-v*-win-arm64.zip`      | Windows ARM64 专包，内置对应架构的固定 Node 运行时 |
| `yunzai-guard-v*-linux-x64.tar.gz`   | Linux 包                                           |
| `yunzai-guard-v*-linux-arm64.tar.gz` | Linux ARM64 包（AArch64），不与 x64 混用           |
| `yunzai-guard-v*-macos.tar.gz`       | macOS 包                                           |
| `node-v24.22.1-win-x64.exe`          | 与 Windows x64 包一致的独立 Node 运行时            |
| `node-v24.22.1-win-arm64.exe`        | 与 Windows ARM64 包一致的独立 Node 运行时          |
| `SHA256SUMS.txt`                     | 全部资产的 SHA-256 校验和                          |

</details>

<details><summary>从源码安装（开发用）</summary>

main 分支是源码，需要自行编译；控制台和 `#guard更新` 只提示新版本，请自行 `git pull` 后重新安装依赖。

```sh
git clone --depth=1 --branch main https://github.com/Admilkk/yunzai-guard.git ./plugins/yunzai-guard
npm --prefix plugins/yunzai-guard ci --include=dev
```

`npm ci` 会自动编译运行入口与控制台面板，请保留开发依赖并允许安装脚本。

</details>

安装完成后照常启动：

```sh
node app.js
```

> [!NOTE]
> Windows 上 Guard 使用固定的官方 Node `24.22.1` 运行受控宿主，不更换系统 Node。依次使用发布包内置的 `runtime/` 副本、本地缓存，最后才从 nodejs.org 下载，三者都按固定 SHA-256 校验。

首次普通启动会交接给受管进程（PID 会变化），交接前的行为不在监控范围内。需要从核心入口前就建立监控时使用：

```sh
node plugins/yunzai-guard/dist/launcher.js
```

TRSS 官方 Docker 脚本（`node . start`）与 `node . daemon` 守护模式会原地接管，无需改启动命令。PM2、systemd 的用法见[运行环境](https://github.com/Admilkk/yunzai-guard/blob/main/docs/ENVIRONMENTS.md)。

## 功能介绍 📖

<details><summary>行为审计与规则</summary>

- 默认 `audit`：空规则，只记录不拦截。
- 规则按顺序**第一条匹配生效**，支持全局与逐插件配置，动作为 `audit` / `deny` / `restart`。
- 审计事件脱敏后存入 `data/yunzai-guard/events.sqlite`（Node 内置 SQLite，无需额外数据库）。
- 日志清理有容量和保留天数两种方式，可同时启用：审计事件按 `audit.maxBytes × maxFiles` 与 `audit.maxDays`，宿主日志 `host.log` 按 `log.maxBytes` 与 `log.maxDays`；默认只按容量。

| 类型       | 覆盖入口                                                                            |
| ---------- | ----------------------------------------------------------------------------------- |
| 网络访问   | `http(s)`、`http2`、`fetch`、`net`/`tls`、UDP、`WebSocket`、`EventSource`、DNS 查询 |
| 端口监听   | `net.Server#listen`、UDP 端口绑定                                                   |
| 文件访问   | fs 路径入口（回调、同步、Promise、流），默认记录修改类操作                          |
| 进程与线程 | `child_process` 全部入口、`Worker`，可识别的 Node 子进程继承监控                    |
| 原生扩展   | `process.dlopen` 加载记录与拒绝；内部读写与连接由系统层观察或系统隔离覆盖           |
| 系统层观察 | 宿主从进程外采样进程树的读写字节与外部 TCP 连接                                     |
| 插件调用   | 核心加载器的导入、实例化、方法调用与定时任务                                        |
| 函数变更   | 关键 Bot/加载器函数与业务模块导出函数的替换和 Hook                                  |

详见[监控说明](https://github.com/Admilkk/yunzai-guard/blob/main/docs/MONITORING.md)。

</details>

<details><summary>Guard 自保护</summary>

- 工作进程内禁止经受控入口修改 Guard 目录、`data/yunzai-guard` 与运行时清单，业务规则无法关闭。
- 命令只固定拒绝明确识别出的 Guard 文件修改、删除、覆盖、移动及权限修改。普通 Git 查询、新进程、脚本及解析不完整的命令默认只审计，不推测为 Guard 写入；显式业务规则仍生效。
- 监控包装、反射入口与 Guard 自有函数加固，替换会被拒绝。
- 宿主独立校验控制消息签名与事件策略，不信任工作进程自报的动作。

</details>

<details><summary>Web 控制台</summary>

宿主启动后在终端打印地址（本机通常为 `http://127.0.0.1:21733/`）。首次登录时，在面板获取一次性验证码，然后在宿主的 `data/yunzai-guard/login-code.txt` 中读取。也可以由主人发送 `#guard登录`（`#guard登陆`、`#guard面板` 同样可用），宿主会私聊发送一次性登录链接，5 分钟内有效，仅可使用一次。使用反向代理或端口映射时，请在「系统设置 → 会话与面板」中填写外部访问地址。同一处关闭聊天登录会撤销尚未使用的链接。

- 首页“需要处理”按插件、行为、目标和规则合并近期记录，可直接放行、拦截或标记“保持现状”。新目标或配置变化后重新提示。
- 插件权限：单独或批量配置，支持“限制联网”“限制外部命令”“恢复继承全局规则”快捷套餐。
- 事件审计：按插件、类型、动作、时间筛选，可直接放行并记录或拦截指定行为。网络路径脱敏时，快捷按钮会明确标注站点范围；精确路径可在规则编辑器补全。
- 多选记录可批量处理，一次确认、保存和业务重启。有未保存更改时，快捷操作加入现有草稿；重叠规则先提示冲突。
- 保存前显示生效方式，宿主重启项单独提示。“操作记录”保存在宿主，刷新或换设备后仍可撤销，支持恢复上次应用成功的配置及原有注释；有后续修改时先核对差异。
- “插件没反应”集中检查拦截、配置应用和业务启动状态，区分插件记录与全局故障；没有关联记录时显示“未定位”。
- 告警支持一键静默同类提醒 1 小时，到期自动恢复，也可随时取消；实时日志与可信设备管理保持可用。

远程访问请使用 HTTPS 反向代理。

</details>

<details><summary>本地演示</summary>

```bash
npm run dev:demo
```

终端会打印本机登录链接。演示使用独立目录和示例数据，仅监听 `127.0.0.1`，模拟业务进程，不启动机器人。可实际测试待办、草稿、批量应用和操作记录。

启动故障场景用 `npm run dev:demo -- --scenario startup`，应用失败场景用 `npm run dev:demo -- --scenario apply-failure`。在演示终端输入 `stop` 退出。

</details>

<details><summary>告警、行为画像与插件来源</summary>

- **告警**：拦截、重启、熔断、函数被改动、画像异常、插件来源变化与版本更新推给主人，也可以发到 Webhook，支持签名。同类告警自动限流合并。
- **行为画像**：学习每个插件的常规行为，之后出现新行为、频率突增、非常规时段活动或批量新目标时提示，并给出风险分。默认关闭，在「运行设置 → 行为画像」开启。
- **插件来源**：Git 安装的插件会定期检查是否与仓库一致，被改动时通知。
- 以上都可以在控制台逐项开关、调整阈值，详见[监控说明](https://github.com/Admilkk/yunzai-guard/blob/main/docs/MONITORING.md#告警与行为画像)。

</details>

<details><summary>版本更新</summary>

- 宿主每 5 分钟读取一次公开 Release（ETag 条件请求，未变化不占用 GitHub 限额），发现新版本后给主人发一条消息，同一版本只通知一次。
- 主人发送 `#guard更新` 更新到最新版，`#guard回滚` 还原上一版本；`#guard强制更新` 重新安装最新版，并允许跨主版本。控制台「总览」页同样可以检查、更新和强制更新，CLI 为 `update [--force]`。
- 更新按改动范围热替换：只改控制台时业务不中断；需要重启业务进程的更新默认在空闲时执行，等待期间再次发送 `#guard更新` 即马上生效。详见[升级、停用和回退](https://github.com/Admilkk/yunzai-guard/blob/main/docs/LIFECYCLE.md)。
- 下载发布包后先核对 `SHA256SUMS.txt`，业务进程停止后再替换文件；新版本无法上线时自动还原，上一版本保留在 `.update/previous`。
- 冷启动（`node app.js`）的宿主会自动用新文件重新启动自己；launcher、PM2、systemd 托管的宿主需由管理器或你重启后才完全生效。
- 用 release 分支 Git 安装的同样可以自动更新与还原；main 分支源码安装只提示新版本。检查间隔与通知可在「运行设置 → 版本更新」调整。

</details>

<details><summary>进程管理与隔离</summary>

- 宿主统一管理重启、崩溃恢复和熔断。
- 可选 Windows AppContainer / Linux bubblewrap 系统隔离，限制整个业务进程的文件与网络。
- 独立插件沙箱（实验功能）。

</details>

## 配置与命令 ⚙️

配置文件位于 Yunzai 根目录 `data/yunzai-guard/settings.yaml`，推荐通过控制台修改，保存后按字段自动生效（见[配置生效](https://github.com/Admilkk/yunzai-guard/blob/main/docs/PERMISSIONS.md#配置生效)）；控制台保存时会保留文件中的注释与顺序。

- `settings.yaml`：只写要修改的项，没写的项使用当前版本的默认值。直接编辑文件后需重启机器人。
- `settings.default.yaml`：每次启动按当前版本重新生成，列出全部配置项、默认值与说明，仅供参考；新版本增加的配置项会自动出现在这里。也可查看仓库中的[完整示例](settings.example.yaml)。
- `settings.json`：1.3 及更早版本使用的格式。升级后首次启动会自动转换为 `settings.yaml`，原文件保留并由 Guard 同步更新，供回退到旧版本时读取，请勿再编辑它。

```sh
node plugins/yunzai-guard/dist/cli.js status   # 查看状态
node plugins/yunzai-guard/dist/cli.js doctor   # 检查并准备依赖
node plugins/yunzai-guard/dist/cli.js restart  # 重建工作进程
node plugins/yunzai-guard/dist/cli.js check-update  # 立即检查新版本
node plugins/yunzai-guard/dist/cli.js update [--force]  # 更新到最新发布
node plugins/yunzai-guard/dist/cli.js rollback  # 还原到上一版本
node plugins/yunzai-guard/dist/cli.js resume   # 解除熔断
node plugins/yunzai-guard/dist/cli.js stop     # 停止
```

> [!TIP]
> 熔断时 PM2 仍可能显示 `online`，业务状态以 `status` 为准。PM2 开启自动重启时，持久停止请用 `pm2 stop <应用>`。

## 文档 📚

| 指南                                          | 内容                                     |
| --------------------------------------------- | ---------------------------------------- |
| [运行环境](https://github.com/Admilkk/yunzai-guard/blob/main/docs/ENVIRONMENTS.md)              | 平台要求、普通启动、PM2 与 systemd       |
| [权限规则](https://github.com/Admilkk/yunzai-guard/blob/main/docs/PERMISSIONS.md)               | 默认观察、全局和逐插件配置、配置生效方式 |
| [监控说明](https://github.com/Admilkk/yunzai-guard/blob/main/docs/MONITORING.md)                | 覆盖入口、文件与原生扩展、完整性检查     |
| [系统隔离](https://github.com/Admilkk/yunzai-guard/blob/main/docs/SANDBOX.md)                   | 整个工作进程的文件、网络与回收边界       |
| [独立插件沙箱](https://github.com/Admilkk/yunzai-guard/blob/main/docs/NATIVE-PLUGIN-SANDBOX.md) | 实验功能、原路径数据和 Redis 授权        |
| [维护指南](https://github.com/Admilkk/yunzai-guard/blob/main/docs/LIFECYCLE.md)                 | 升级、停用、卸载和回退                   |
| [更新日志](CHANGELOG.md)                      | 版本变更                                 |

## 开发 🛠️

```sh
npm ci
npm run check         # TypeScript 与分层检查
npm test              # 构建并运行快速回归
npm run format:check
npm run package       # 生成发布资产到 release/
```

平台测试用 `npm run test:platform`，全部测试用 `npm run test:all`。面板开发使用 `npm run dev:web`。

## 反馈与贡献 🤝

- 交流群：QQ [**833016696**](https://qun.qq.com/universal-share/share?ac=1&authKey=EcUQyFcyHxJ43n%2BIQ32YofDTWJF4Xcy9zLmsWWy2sMmBAezWtiQfrH%2FV6TqGRcdm&busi_data=eyJncm91cENvZGUiOiI4MzMwMTY2OTYiLCJ0b2tlbiI6InNsT1NRTkVWb1UyMWRRbDdBMnFVaS93YU5mMENjVEJldmg1QmVvRVVaWUpWVU11Z2ZSWC8vWFZ0R01kcDZyZ2EiLCJ1aW4iOiIyMTczMzAyMTQ0In0%3D&data=Mey29tuFq8ImC1yGNKOZHwKJHLVEr2eCx2Vnm0VvLr1AnusAaT_pDx4kDq73WWsCK2BYs9oUbf4juF7cRTLbnw&svctype=4&tempid=h5_group_info)
- 缺陷与建议：[Issues](https://github.com/Admilkk/yunzai-guard/issues)
- 安全问题：请走[私密漏洞报告](https://github.com/Admilkk/yunzai-guard/security/advisories/new)，见 [SECURITY.md](SECURITY.md)
- 提交 PR 前请运行上面的检查命令。

## 许可证 📄

本项目以 [GPL-3.0](LICENSE) 许可发布。随附的第三方组件保留各自的许可证。

## 致谢 💖

- [TRSS-Yunzai](https://github.com/TimeRainStarSky/Yunzai) / [玖璃](https://github.com/HL-z7/JiuLi)
- [bubblewrap](https://github.com/containers/bubblewrap)
