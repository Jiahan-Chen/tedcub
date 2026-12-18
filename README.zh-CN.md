<div align="center">
  <img src="./docs/assets/tedcub-icon.png" alt="Tedcub 图标" width="112" height="112" />
  <h1>Tedcub</h1>
  <p><strong>内置免费模型聚合框架 + 自带 AI 的本地优先 SOP 桌面聊天 OS — <a href="https://github.com/hooosberg/SOP.md">SOP.md</a> 开源协议的旗舰参考实例</strong></p>
  <p>
    <a href="https://github.com/hooosberg/tedcub/releases/latest"><img src="https://img.shields.io/github/v/release/hooosberg/tedcub?label=Release&color=111827" alt="最新版本" /></a>
    <a href="https://github.com/hooosberg/tedcub/releases/latest/download/Tedcub-macOS.dmg"><img src="https://img.shields.io/badge/macOS-%E4%B8%8B%E8%BD%BD%20DMG-0ea5e9?logo=apple&logoColor=white" alt="下载 macOS DMG" /></a>
    <a href="https://github.com/hooosberg/tedcub/releases/latest/download/Tedcub-Windows-x64.zip"><img src="https://img.shields.io/badge/Windows%2010%2F11-%E4%B8%8B%E8%BD%BD%20ZIP-2563eb?logo=windows&logoColor=white" alt="下载 Windows x64 便携包" /></a>
    <a href="https://github.com/hooosberg/SOP.md"><img src="https://img.shields.io/badge/底层协议-SOP.md%20v0.3-10b981" alt="底层协议 SOP.md" /></a>
    <a href="./paper/SOP_Tedcub_Technical_Report_CN.md"><img src="https://img.shields.io/badge/联合技术报告-v3.1%20(EN%20%7C%20%E4%B8%AD%E6%96%87)-0f766e" alt="联合技术报告 v3.1" /></a>
    <a href="https://doi.org/10.5281/zenodo.25184179"><img src="https://zenodo.org/badge/DOI/10.5281/zenodo.25184179.svg" alt="Zenodo 报告 DOI" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-555555" alt="MIT 开源协议" /></a>
    <img src="https://img.shields.io/badge/双语界面-EN%20%7C%20%E4%B8%AD%E6%96%87-6366f1" alt="中英双语" />
  </p>
  <p>
    <a href="./README.md">English</a> ·
    <strong>简体中文</strong> ·
    <a href="./paper/SOP_Tedcub_Technical_Report_CN.md">联合技术报告 (v3.1)</a>（<a href="https://hooosberg.com/sop/report/?utm_source=tedcub&utm_medium=readme">网页学术版</a> · <a href="https://doi.org/10.5281/zenodo.25184179">Zenodo DOI</a> · <a href="./paper/SOP_Tedcub_Technical_Report_EN.md">English</a>） ·
    <a href="https://github.com/hooosberg/tedcub/releases/latest/download/Tedcub-macOS.dmg">下载 macOS (.dmg)</a> ·
    <a href="https://github.com/hooosberg/tedcub/releases/latest/download/Tedcub-Windows-x64.zip">下载 Windows (.zip)</a> ·
    <a href="https://github.com/hooosberg/SOP.md">SOP.md 底层协议仓</a> ·
    <a href="https://github.com/hooosberg/tedcub-robot">Tedcub Robot 具身机器人仓</a> ·
    <a href="./THIRD_PARTY_NOTICES.md">第三方开源鸣谢</a>
  </p>
</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/hero-squad-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/hero-squad-light.png" />
    <img src="./docs/assets/hero-squad-light.png" alt="Tedcub 多角色像素头像群聊与实时任务脑图" width="940" />
  </picture>
</p>

> **为什么是 [SOP.md](https://github.com/hooosberg/SOP.md) 的参考实例？**
> **[SOP.md](https://github.com/hooosberg/SOP.md)** 定义了面向多步 AI Agent 协作的纯文本工作流契约、时间衰减痕量避坑路由（`trails.log`）与跨会话断点状态（`run.yaml`）；**Tedcub** 则是将这套协议直接落地为**人人开箱可用的桌面聊天工作台**——内置免费模型聚合保底框架、多智能体像素群聊、分段长记忆与按房权限闸门，打开就像微信一样顺手。

---

## 核心功能模块

| 功能模块 | Tedcub 的核心能力与痛点解决 |
| :--- | :--- |
| **内置免费模型聚合器 & 刚性保底链** | **没有付费订阅也能直接开聊**。内置 **9Router → ZenGate** 双路零成本在线免费聚合保底链（按实盘推理质量优选免费模型），支持在线故障自动接力代答、受管服务自动清理，以及**全局至少保留 1 个可用 AI** 的刚性防死锁保护。 |
| **四象限模块化按房自由路由** | 清晰划分 **免费保底模型（`9Router` / `ZenGate`）**、**本机外接 CLI（`Antigravity agy` 20 模型含 `xhigh` / `Claude Code` / `Codex` / `OpenCode`，开启前自动体检）**、**独立模型 API** 与 **离线本地模型（纯 CLI 懒启停 `Ollama`，专供断网场景且不混入在线保底）**。每个聊天窗独立热切「模块 + 模型」，多房并发互不串流。 |
| **10 秒单按钮自驱动引导 + 单页管控** | 欢迎页点击 **「一键自动配置并启动」** 即可自动扫描本机 CLI、配通 **9Router → ZenGate** 免费保底链并输出实时终端进度；所有模型开关、体检与复制运维提示词收敛于极简单页 **「模型与上下文」**。 |
| **多角色像素群聊 + 任务脑图 + DAG 并发** | 对话中随时拉起像素头像 AI 搭档群聊分工，右侧任务脑图实时呈现待命 / 运行 / 完成状态；支持无依赖步骤 **DAG 并发波次执行**、中途暂停、插话纠偏与断点续传，绝不推倒重来。 |
| **Token 优化与 API 等价市值用量账单** | 左侧主导航轨直达独立全屏 **Token 优化** 工作台：支持**按当前模型自动匹配最佳分段甜点区**、与官方客户端实时省流对比仪表盘与每日曲线，并将包括免费模型 / 本地 Ollama 在内的全部消耗统一折算为**官方 API 等价市值**与模型/通道明细。 |
| **局域网手机端（PWA）与防休眠协同** | 默认关闭、按需一键开启的**手机端局域网访问**：支持同 Wi-Fi / Tailscale 下 **iPhone 相机扫码 + 6 位访问码**直连并添加到主屏幕全屏运行，联动 **DarkWake 免疫的 Mac 插电防休眠策略**（`ac-only` / `always` / `off`）及**跟随系统自适应中英双语**。 |
| **省流长记忆引擎 & 零浪费跨聊引用** | **60k/90k EOQ U 型切段** + 字节冻结 System 前缀（段内跨轮 KV 缓存恢复 **87%–88.4%**、未缓存输入直降 **86%**）+ **`<5ms` 确定性交接棒**（中英长短段硬锚点 20/20 留存）+ **三档工具按需加载**（聊天态 Schema **-83.5%**）。高置信度话题守卫防止闲聊乱塞上下文，需要时支持 AI **按需查近聊目录**或由你 **`@搭档` / `@群聊`** 秒级带入进度摘要。 |
| **按房安全授权 · 双模定时 · 单房防休眠** | 首次安装默认收紧为安全**「只读观察」**，聊天框旁直连三档权限胶囊与独立目录授权；内置 SQLite 持久化**双模定时插件**（0 Token 消耗通知 vs 自动唤醒执行 + 禅意提示音）；对话右上角支持**单房防休眠开关**（macOS `caffeinate -i` / Windows `SetThreadExecutionState`，任务结束自动复位）；外接插件（如 macOS 专属 **iOS 模拟器**）按需安装、关闭标签停服归零。 |
| **SOP.md 原生内核 & 沉浸阅读体验** | 原生内嵌 **[SOP.md](https://github.com/hooosberg/SOP.md)**（`sop-md`），搭配全宽对称正文、Markdown 内嵌图片与窄栏高清视频预览、内置零隐私 `app-screenshot-studio` 截屏技能及本机 SQLite 存档与回收站恢复。 |

<details>
<summary><strong>近期重要版本演进（v0.1.1 – v0.1.36）</strong></summary>

- **v0.1.36 — 对齐 `SOP.md v0.3.14` 与 `AgentLimb v0.9.6`、6 层抗记忆投毒写回门禁、视觉与感官膜双维脱水及 4 层安灯熔断**：将具身机器人项目（`hooosberg/tedcub-robot`）实盘验证的四大可靠性支柱系统化反哺至 Tedcub 生态（`FEAT-20261218-01`）：同步内嵌 `SOP.md v0.3.14`（`81b76e9`）并在 `SopHub.appendTrail` / `backpropFieldNote`（`hub.ts`）落地 6 层抗记忆投毒门禁（拦截空值、瞬态网络/限流误写永久 `[x]`、无证据来源、越界目标、同日重复与超长注入）；新增视觉与工具感官膜（`sensory-membrane.ts` + `pi-runtime.ts`），历史截图只保留最新 2 帧（图像载荷直降 -82%）、超长网页/无障碍树/桌面 JSON 脱水摘要（文本体积直降 -89%）；升级 `TurnProgressMonitor`（`turn-progress-monitor.ts`）支持 4 层结构化错因直认（无缝对接 `AgentLimb v0.9.6` 的 `[agent_protocol]` / `[browser_permission]` / `[bridge_runtime]` / `[target_page]` 标签与 `UNCHANGED_STATE` 防无效点击增量告警）及同错因连续 5 次自动安灯拉闸；固化永久回归门禁 `npm run test:embodied-backport` 并补齐四开源仓（`SOP.md` / `tedcub` / `AgentLimb` / `tedcub-robot`）互链索引。
- **v0.1.35 — 三层结构化回合自愈、半截播报断尾盲区封堵、同房重编译串行宽限与有上限 3 次定时复查兜底**：在 `agy-acp-client.ts` / `gemini-cli.ts` / `harness-auth/types.ts` 新增 `textCharsSinceLastDenial`、`textCharsSinceLastToolError` 与一等 `resourceDeferred` 信号，彻底根治前半轮进度播报掩盖尾部算力/权限拦截或工具报错导致任务被误判 `ok: true` 原地烂尾的问题；在 `resource-gate.ts` 新增同房串行等待宽限 `sameRoomWaitTimeoutMs`（默认 `90s`），避免同一房间并行重编译在 `20s` 处自相拦截，并将算力让路从 SOP `[x]` 永久禁令中拆出优先回合内即时续接；新增服务端独立自愈模块 `turn-recovery.ts`（联动 `sop-kernel` 与 `scheduler-runner.ts`），任意可恢复异常即时续接仍未收口时跳过误切段并自动挂起最多 **3** 次递增退避 `self_check` 接力（算力延后槽空秒级提前唤醒；手动停止/交互选择/永久鉴权错误/死循环熔断/已自设复查严格豁免；用户插话接管自动撤销过期兜底；第 `3/3` 次强制产出确定性进度与卡点收尾单），同步固化永久回归门禁 `npm run test:recovery`（`BUG-20261217-02`）。
- **v0.1.34 — Windows/macOS 原生桥注入竞态修复、设置表单重聚焦防覆写与长任务超时自动进度收尾**：彻底修复 GitHub Issue #2 并同步加固双端壳层：`shells/windows/Program.cs` 将 `ConfigureWebView2` 改为 `async Task` 并在首次导航前 `await` 预注脚本，补齐 `NavigationCompleted` 缺失补注与 `shell.log` 报错上报；Windows 与 macOS 注入脚本均优先挂载 `window.TedcubNativeShell` 并对 `document.documentElement` 做空值与 `DOMContentLoaded` 兜底；前端 `LlmSettingsDialog.tsx` 抽离 `shouldSeedLlmSettingsForm` 守卫，弹窗编辑期间不再被 `tedcub:window-focus` 触发的 `/api/health` 刷新覆写路径/API Key；内核层新增 0-tool `terminal_failure_wrapup` 与确定性进度兜底报告并修正跨子回合累计工具步数（`BUG-20261216-02`、`BUG-20261217-01`）。
- **v0.1.33 — 对齐 `SOP.md v0.3.13`、记忆与路径双层净化、联邦 `extra_runs_dirs` 活跃工单扫描与诊断口径拆分**：同步内嵌上游 `SOP.md v0.3.13`（`89965a9`），过期 `[~]` 冷却轨迹在运行态自然淡出不再污染活跃提示；加固 `hot-context.ts` 与 `agy-acp-client.ts` 路径/资产源头提取与加载自愈（反斜杠规范化前拦截残片、屏蔽 `/dev/*`/`/api/*`/裸用户目录与多项目容器目录、保护带 `.gitignore` 真实项目）；`SopHub.listActiveRuns()`（`hub.ts`）支持解析声明式 `extra_runs_dirs` 并自动过滤 `completed/done/abandoned/cancelled` 工单；`diagnostics.ts` 拆分正常长耗时工具回合（>30s 构建/渲染标为 `ok · 含长耗时工具`）与真实模型/内核卡顿，并固化回归门禁 `npm run test:memory-hygiene`（`BUG-20261216-01`）。
- **v0.1.32 — 按模型绑定最优切段覆盖、广义 EOQ 预测对齐、跨段静态前缀置顶与底部极简「一键复测优化」**：在 `sop-kernel` 新增 `modelTokenOverrides`（按 `provider::model` 绑定各模型最新复测/手动档位，切模型互不干扰、未测过自动沿用 Antigravity / Claude Code / Codex 三巨头定期维护的内置最优解），内置广义 EOQ 预测公式 `computeGeneralizedEoqPrediction`（含 200K 悬崖、中小窗口与谷底稳健三道护栏）及零额外消耗的本机实盘遥测汇总 `summarizeModelTraceTelemetry`；重构 `rollover.ts` 跨段提示词为严格由静到动（将身份、SOP 中枢索引与固定纪律置顶于段 ID、热上下文与接力棒之前），段内仍 100% 字节冻结、跨段大幅压缩冷启重写税；后端新增 `POST /api/token-optimization/open-calibrator` 幂等复用单例隐藏通讯录搭档「Token 省流校准师」（`inContacts: false`），「省流与账单」底部收敛为现状 + 黑盒说明 + **「一键复测优化」** 极简闭环（`FEAT-20261215-06`）。

- **v0.1.31 — 零云支出通用远程访问底座、独立「手机与远程访问」菜单及外部软件自助对接提示词**：新增 `StaticCompressionCache`（Brotli/Gzip 静态资源压缩，主包从约 1.85 MB 压缩至约 471 KB br）、本机反代/隧道免密越权封堵（`isDirectLoopbackRequest` 识别 `cloudflared` / `frpc` / Tailscale Funnel / `nginx`）、`LanLoginRateLimiter`（`429 + Retry-After` 防爆破）及 `customRemoteUrl` 自定义远程地址扫码配对与 HTTPS `Secure` Cookie（`FEAT-20261215-04`）；将「手机与远程访问」升级为设置独立一级菜单，内置四方案对比指引（Wi-Fi 局域网、Tailscale/EasyTier 虚拟组网、NAS/FRP/Cloudflare Tunnel/Tailscale Funnel 自定义远程地址、向日葵/ToDesk/RustDesk 远程桌面）与防休眠协同；并在「设置 → 模型与通道」底部新增**「想接入其他外部软件 / CLI？」**一键复制提示词卡片（`LlmSettingsDialog.tsx`），全量校准中英双语适配。

- **v0.1.30 — 聊天气泡双向锚点闭环、定时任务零僵尸指针、iOS 模拟器 60fps 原生 MJPEG 推流、内嵌 AgentLimb v0.9.4 及省流账单全卡片联动**：落地聊天气泡双向阅读锚点闭环（`FEAT-20261215-02/03`、`BUG-20261215-08`：未读首条 AI 头像置顶、流式封顶、智能 `↓` 与贴底短暂 `↑`、`localStorage` 持久化）；彻底根治已清理/归档/取消关注房间的僵尸定时诈尸拉回与跨房串人问题，启动自动扫净孤儿定时且右侧栏删除即刻熔断在途任务（`BUG-20261215-09`）；升级 iOS 模拟器侧车直连与 `/api/stream` 60fps 原生 MJPEG 透传（配套 `antigravity-ios-simulator v1.2.0`）及 10s 健康缓存（`BUG-20261215-07`）；内置同步 `vendor/agentlimb v0.9.4`（SSE 3s 瞬断宽限、35s 心跳回收、`upload_file` 动态挂载重试、`javascript_eval` 可控超时）与 `check:core-capabilities` 漂移门禁（`FEAT-20261215-01`）；统一省流与账单页默认对比 `Antigravity` 全卡片联动及隔离运行时只读白名单加固（`BUG-20261215-06`）。

- **v0.1.29 — Chrome 扩展断连精准识别、三方式安装与全态常驻 GitHub 恢复入口、拖拽授权弹窗深浅自适应及开发态热检重载**：修复 `core-capabilities.ts` 在扩展被卸载或停用后受历史 `~/.agentlimb/paired-clients.json` 误判仍显示已连接的问题（暴露 `bridgeRunning` / `liveConnected`，`BUG-20261215-05`）；升级 **设置 → 能力与扩展**（`PluginsDialog.tsx`），未安装/断连时清晰提供「Chrome 应用商店 + GitHub/本地扩展文件夹 + AI 引导」三种方式，已连接或关闭开关时自动收起向导，并在浏览器操控、电脑桌面控制（`cua-driver`）与 iOS 模拟器卡片全态常驻轻量 **Chrome 应用商店 / GitHub** 恢复入口（`BUG-20261215-04`、`BUG-20261215-05`）；修复 `PermissionAssistant.swift`「拖拽授权助手」弹窗卡片在深浅色模式下的动态语义底色适配（`BUG-20261215-03`）；新增开发态 `Cmd + R` 过期后端热检与左轨开发刷新入口（`isDevMode` / `backendStale` + `POST /api/dev/reload-core`，`DEV-20261215-01`）。

- **v0.1.28 — 开箱即用核心操控能力内置、7 菜单极简设置信息架构、macOS 算力红绿灯校准与 iOS 模拟器零空转分级回收**：内核原生整合 **电脑桌面操控（`cua-driver` Universal）** 与 **Chrome 浏览器操控（`AgentLimb`，支持真实配对文件与多端口 `/health` 探测，`BUG-20261215-01`）** 并拉齐外接 CLI 与直连模型 API 双通道，在 `main.swift` 补齐辅助功能与屏幕录制原生权限检测；将设置面板从 9 项收敛重构为 7 项极简结构（`SettingsWindow.tsx`、`SystemDashboardPanel.tsx`、`PluginsDialog.tsx`），统一本机与 AI 权限入口并去重折叠重叠外部 MCP；校准 macOS `load1m` 红绿灯阈值（`2.5×` / `4.5×`）、新增单人保底放行与 `xcodebuild`/`ffprobe` 只读豁免并根治 ACP 权限排队自锁竞态（`BUG-20261215-02`）；升级 iOS 模拟器插件 30s 截图缓存快路径、侧边栏折叠 30s/90s 分级停服归零、`/api/frame` `204` 防复活护栏，并联动上游发布 [antigravity-ios-simulator v1.1.0](https://github.com/hooosberg/antigravity-ios-simulator/releases/tag/v1.1.0)（无头被动模式与 `sim-gate` 无缝热移交）。

- **v0.1.27 — macOS 13+ 双架构通用兼容（M 系列 + Intel）、25 MB 极简瘦身包、12 项发包硬门禁、像素头像内联渲染与全量依赖锁版**：重构 `shells/macos/build-app.sh` 为显式双目标 **Universal 通用二进制**（`arm64-apple-macos13.0` + `x86_64-apple-macos13.0` + `lipo`、`LSMinimumSystemVersion = 13.0`、弱链接 `NSGlassEffectView`），彻底根治高版本构建机 SDK 在 macOS 15 Sequoia 等正常 M 系列及 Intel Mac 上显示禁止符号（🚫）无法安装的致命问题（`BUG-20261214-03`）；剔除内嵌开发期单架构原生包，实现内嵌 Mach-O 归零并将 `Tedcub-macOS.dmg` 由 97 MB 瘦身至 **25 MB**；升级 `main.swift` Node.js >=22.5 跨架构探测引导与 `--self-check` 无头双架构自检，并固化 12 项全链路发布验尸脚本（`scripts/verify-macos-release.mjs`）自动挂载至 `build-dmg.sh`；将 `PersonaAvatar` 由 `<img>` data-URI 重构为带 `useId()` 蒙版隔离的 React 内联 `<svg>`，根治 macOS `WKWebView` 静止侧栏像素头像变空框（`BUG-20261214-02`）；升级切段接力棒全段红线扫描与英文断句保留（修复 10+ 轮长段首轮英文硬约束丢失）、校准 Token 优化页模拟被动压缩对照基线并精修关于页横排更新栏（`BUG-20261214-04`）；全工作区移除 `^` 浮动版本锁死精确依赖并同步输出 `package-lock.json` 与 Windows CI `npm ci` 防漂移（`REL-20261214-01`）。

- **v0.1.26 — 独立「权限管理」治理面板、算力排队秒级唤醒、主管零阻塞交接与 `@` 浮层崩溃根治**：新增独立「设置 → 权限管理」三段式治理面板（`PermissionsSettingsPanel.tsx`，收口新建默认权限、主管每日 30 单软免审及批准后当日免审、默认调度模式、主管新建员工默认权限与在任主管一览），并通过 `/api/rooms/turn-events` 全局 SSE 持久同步异步审批卡（`BUG-20261213-16` / `FEAT-20261213-02`）；升级算力排队空闲即刻 FIFO 秒级唤醒（`waitForResource`）、侧栏与气泡「后台运行 / 算力排队」双态实时码表胶囊及用户 `@` 当轮立即可读授权（`FEAT-20261213-03`）；落地轻量「最后派单指针」与零阻塞 `action="handoff"` 动态改投在途及 `self_check` 终审回执（`supervisor-handoff-plugin.ts`）和员工极简主管标签（`FEAT-20261213-04`）；从根源消除 `@` 搭档浮层 `React Error #185` 死循环黑屏（`BUG-20261214-01`：稳定模块级空数组常量、原始值布局依赖、根节点 `AppErrorBoundary` 兜底与 `overflow: clip`），并将 `@` 浮层提示精简收口为顶部单行（`FEAT-20261214-01`）。

- **v0.1.25 — 新建角色构建期置顶防回弹与侧边栏置顶折叠上限调优**：修复草稿新建搭档首轮 `<persona_init>` 名字/头像生成期间点击置顶会被开轮旧快照帧（`speaker_resolved` / `turn_status` / `aborted`）回弹覆盖的竞态（`BUG-20261213-15`）：后端 `ActiveTurnHub` 新增按 `updatedAt` 协调的 `pickNewerRoomSnapshot` 与 `syncRoom` 实时同步，`engine.ts` 推帧前实时回查 `kernel.getRoom`；前端 `room-status.ts` 新增 `mergeFreshRoomSnapshot` / `mergeFreshRoomList` 结合 `App.tsx` 序列化乐观置顶保护全面收敛 `setRooms`；同步将侧边栏置顶区默认折叠上限 `PINNED_COLLAPSED_LIMIT` 由 `2` 调优至 `5` 并补齐双语提示与前后端回归用例。

- **v0.1.24 — 宿主机算力红绿灯与失控搜索子进程协同治理**：新增跨平台硬件自适应算力红绿灯（`resource-gate.ts` 按 CPU 核数与内存自动计算重算力槽位 `heavySlots`、锁定 `scanSlots = 1`）、绿灯 0 Token / 黄红灯尾部 2 行实况注入插件（`resource-traffic-light-plugin.ts`）以及外接 CLI 与直连模型 API 双通道统一排队/错峰延后机制（`BUG-20261213-14`）；`scripts/detach.mjs` 启动长任务自动登记跨房共享 `runtime-jobs.json` 账本并同步暴露于 `/api/health`；`process-guard.ts` 与 `agy-acp-client.ts` 新增累计 CPU ≥75s 的失控递归 `grep`/`find` 子进程精准回收与 turn 结束空闲清扫。

- **v0.1.23 — 定时任务双轨分流、内联秒表胶囊、`.app` 包访达精准定位、`SOP.md v0.3.12` 正式内嵌与上游同步硬门禁**：新增 `isProgrammaticWaitTask` 双轨分流规则（AI 短时 `once+execute` <= 5h 与 `self_check` 完结即回收，与长周期/人工定时任务彻底隔离，`BUG-20261213-10`）；将等待倒计时收拢为 AI 回复下方的极简内联秒表胶囊与侧边栏呼吸动效（`BUG-20261213-11`、`BUG-20261213-13`），支持点击直达右侧高亮卡片并去除右上角弹窗打扰；修复 macOS `.app` 等复合文件包预览误判及点击「打开所在文件夹」却误启动应用的问题（`BUG-20261213-12`，统一走 `selectFile` / `open -R` 在访达定位选中）；正式将 `SOP.md v0.3.12`（`93bcfa1`）打入双端发行包，并在 `build-dmg.sh` 与 `export-oss.mjs` 前置 `sync-sop-core.mjs --check` 上游内核对齐门禁。

- **v0.1.22 — Token 优化与 API 等价市值账单、局域网手机端（PWA）与 DarkWake 免疫防休眠、系统自适应语言、跨房记忆隔离及 Mac 关窗重开加固**：左侧主导航轨新增全屏 **Token 优化与用量账单**视图（`TokenOptimizationStage.tsx`、`model-token-profile.ts`），支持按模型自动匹配分段甜点区、与官方客户端省流对比仪表盘及每日消耗曲线，并将免费聚合池与本地 Ollama 等全部用量统一按官方 API 等价市值呈现；新增默认关闭、扫码 + 6 位访问码鉴权的**局域网手机端访问**（`lan-access.ts`、`MobileNavDrawer.tsx`、PWA 主屏模式）并联动 DarkWake 免疫的 Mac 插电防休眠策略；界面语言新增**跟随系统（自适应）**并补齐诊断面板与本地通道英文适配；修复 macOS 关窗后点 Dock 图标闪退与内核自重启断连自愈（`main.swift`），加固 `hot-context.ts` 跨房 `topic` 隔离（多目录与宽容器防护、`hits <= 24` 封顶、过滤工具链/过程媒体与 Windows 噪声路径）并同步 `SOP.md` 僵尸活跃任务检测（`BUG-20261213-09`），修正真首包 `ttftMs` 统计与多工具长回合诊断阈值。

- **v0.1.21 — 三层跨房权限、双通道工具单一真源、回合内水位接力、回收站统一与苹果公证直装发布**：新增唯一跨房权限闸门（`room-access.ts`，老板 Root / 主管 Sudo / 员工 User 三层）并由 MCP 与原生工具双通道共用，新增主管专用 `tedcub_workspace` 单向派单、多主管平等会商护栏、主管红框头像与升降职、侧栏统一激活排序及深色模式 75 处补全；合并 `mcp-bridge.ts` 与直连 `tools.ts` 为唯一 `tedcub_*` 工具面并补齐受控 `run_command`；落地回合内水位接力（`turn-watermark.ts` 携带推理结论与已读/已改文件清单换段、触顶 0-工具收尾汇报）、有界防中断续跑、`tedcub_restart_core` 空闲平滑自重启与 `scripts/detach.mjs` 独立后台脱离器；统一聊天隐藏与回收站三层机制（批量 `trash`/`restore` 与温和提示文案），修复 `@` 浮层滚动穿透，新增 `Esc` 中止二次确认与 `ms → s → Xm XXs → Xh XXm XXs` 耗时进位；同时升级 `Tedcub-macOS.dmg` 为 **Developer ID 签名 + 苹果公证装订**直装免拦截包（含内嵌资源零路径/零密钥验尸与设置页隐藏内部原始 Bundle ID）。

- **v0.1.20 — 默认保底工作目录、定时状态徽标与独立产品单向导流**：新增跨平台默认保底工作目录解析（优先系统「文稿/Tedcub」，遇 macOS TCC 权限拦截时静默退回 `~/Tedcub`），保持按房权限收敛与 System 前缀 KV 缓存零抖动；定时插件新增当天/过期状态徽标并过滤已完成内部 `self_check` 噪声；精简通用设置与插件弹窗文案，并在关于页、欢迎引导底栏与双语 README 补齐同作者 Mac 效率工具单向导流与 UTM 归因。

- **v0.1.19 — 无损原地自动更新与双端用户数据彻底隔离**：彻底统一 macOS 用户数据目录为 `~/Library/Application Support/Tedcub/data`（消除开发包与正式内嵌包切换导致的数据错位，内置一次性无损迁移兜底）；后端优先加载数据目录内的持久化 `.env`，确保自定义配置跨版本升级不丢失；升级 `TedcubUpdater.swift` 与服务端优雅停服链路（`kernel.dispose()` 关闭 SQLite + 更新前自动在 `update-backups/` 留存最近 3 份核心快照 + 同步等待后端进程退出释放端口后仅原子替换 `.app` 程序本体）；同步统一 Windows 备用脚本 `Start-Tedcub-Web.bat` 与 `Tedcub.exe` 共用 `%APPDATA%\Tedcub\data`，确保双端升级零数据丢失。

- **v0.1.18 — Windows 10/11 原生桌面端、双端自动发包、大图与 PDF 自由平移缩放及贡献者鸣谢**：合入社区开发者 [@q5146242431](https://github.com/q5146242431) 贡献的原生 **Windows 10/11 WebView2 桌面壳**（PR [#1](https://github.com/hooosberg/tedcub/pull/1)，含 Win32 Job Object 进程树防孤儿与 `SetThreadExecutionState` 防休眠），加固 Windows `.cmd`/`.bat` 传参安全（`resolvePlatformSpawn`），新增 GitHub Actions 云端自动构建与挂载 `Tedcub-Windows-x64.zip` 便携包流水线；升级侧栏图片/SVG 与 PDF 预览为 1:1 光标锚定捏合缩放与抓手四向平移（`usePanZoomViewport`）；并在 **「设置 → 关于」** 新增「致谢贡献者」与 GitHub 主页直链。

- **v0.1.17 — 目标感知死循环护栏与多标签浏览器操作防误杀**：重构 `TurnProgressMonitor`，将 `computer`、`browser_batch`、`tab_activate` 及桌面键鼠操作纳入推进信号，把 `javascript_eval` 移出纯等待黑名单并增设输出停滞与目标重复度校验（彻底消除跨多标签正常网页运营时的误熔断，同时仍精准拦截停滞空转）；在 `formatToolDetail` 中保留 MCP 紧凑目标标识（`tabId` / `action` / `ref` / `selector` / `browser`），区分跨目标探测容错与同目标死磕熔断，并降噪 `read_file` 越界只读试探报错。

- **v0.1.16 — 结构化工具报错透传与 AgentLimb 协同升级**：重构 ACP `extractToolOutputPreview` 与 CLI `truncatePreview`，递归保留对象/数组型工具报错（`content[].text`、`error.message`、`_meta.error`、`rawOutput.isError`），消除时间轴与诊断日志空白红错吞字问题；补充折叠时间轴兜底摘要并同步静态规则 `ref` 传参规范（联调适配 AgentLimb `v0.9.1`）。

- **v0.1.15 — 意图级 `[x]` 护栏单次跳过自动续跑、死循环熔断、3 小时+ 接力与 `SOP.md v0.3.11`**：将 `trails [x]` 重构为精准行为意图边界并支持 ACP 同会话自动跳过续跑；新增通用黑盒 `TurnProgressMonitor` 熔断器（拦截重复相同报错与无进展轮询空转，活跃长任务支持柔性续期）；升级 `self_check` 至 24–48 跳并引入唤醒前 0-Token 本地 PID/日志体检；消除探测误报红叉与内部 `output.txt` 噪声卡片；同步内置 `SOP.md v0.3.11` 内核。

- **v0.1.14 — 多阶段通道探活熔断、流式断点无缝还原与六层架构检视器**：将单一超时切模型升级为行业标准多阶段连通性探活与熔断健康引擎（`healthy` / `flaky` / `cooling` / `unavailable`，支持多轮退避重试与半开复检，避免上游短期波动误切模型），并在模型设置页新增一键通道健康评估；新增轻量 SQLite 流式轮次断点落盘（`inflight-recovery`），切房或刷新重连秒级还原已输出正文与思考瀑布流（不再从头重播）；精修执行态分类避免探活/工具自愈被误报为异常；重构插件与架构面板对齐 Tedcub 六层拓扑；校准 `@` 提及置顶与实时运行态排序。

- **v0.1.13 — PDF 自适应预览、MCP 排障增强、切段防误触发与本地安全加固**：新增基于 `pdfjs-dist` 的右侧分栏/全屏自适应最大宽度 PDF 预览器；补全 `tedcub-memory` MCP 多别名容错（`tedcub_register_asset` 等）、`file://` + `#L行号` 路径兼容与 `tool-errors.jsonl` 诊断过滤面板；加固外接 CLI 累计流量水位归一化与禁用 `/compact` 提示规则；优化侧栏置顶折叠与运行态排序；默认锁定 `127.0.0.1` 回环监听、限制本机 CORS 并扩充敏感密钥路径拦截。

- **v0.1.12 — 预编译低功耗内核、macOS 原生音频桥接、关于页更新与群聊 `@` 智能统筹**：后端预编译为单文件 `dist/server.mjs`（去除常驻 `tsx` / `esbuild` 空转进程、核心内存直降 47.7%、闲置零周期唤醒），收紧 `agy acp` 守护池（75s / 1 进程 + 休眠前清理）并解除 `coreaudiod` 防休眠锁与后台零帧降频；新增 macOS 原生 `NSSound` 提示音桥接、HTTP `206` Range 音频流与 WebAudio 停滞自愈；重构关于页内联检查更新与左下角更新红点；建群列表对齐聊天热度排序、打通轻量聚合群解散原位回归、`@` 默认多选（单选粘性 / 多选一次性释放）与 `@所有人` 单线主控三态自决（直答 / 聚焦 `tedcub-review` 会审+主控汇报 / `tedcub-squad` 任务脑图）。
- **v0.1.11 — 四象限模型分类校准**：将 **Ollama** 明确移出自动保底池，划归独立 **「离线本地模型」** 分区，避免本地小模型在有网环境下抢占 **9Router → ZenGate** 在线保底链。
- **v0.1.10 — 模块化按房路由、按房授权、防休眠开关与外接 iOS 插件**：上线按房独立「模块 + 模型」路由与单页「模型与上下文」；新增外接 CLI 开启前体检、多跳在线代答、全局至少保留 1 个可用 AI 保护；默认权限收紧为 `readonly` 并接入输入框旁三档权限胶囊；新增单对话右上角防休眠自动复位开关（`caffeinate -i`）、外接按需 `ios-simulator` 插件、`agy` 20 模型全集（含 `xhigh`）与刷新重连最新回复同步。
- **v0.1.9 — 内置免费聚合器与单按钮 Auto-Bootstrap**：接入 **9Router** 作为首选免费本地聚合器，串联 **ZenGate** 双路免费兜底；落地 **Ollama** 纯 CLI 按需懒启停（闲置零功耗、自动过滤失效模型、输入框原生 `ollama pull`）与单按钮自动引导面板。
- **v0.1.7 – v0.1.8 — 双模定时插件、法器提示音与桌面工作台精修**：新增 SQLite 持久化定时调度（`once`/`interval`/`cron`，区分零消耗通知与唤醒执行）、CC0 禅意法器提示音、CJK 中文全角标点加粗补全、拖放路径直传、紧凑缩略图及窄栏自研视频控制条。
- **v0.1.5 – v0.1.6 — 内核运行指纹平滑重启与截屏技能**：新增 `/api/health` 旧核空闲自动重启与零隐私 `app-screenshot-studio` 截屏技能，优化删除安全策略精准度。
- **v0.1.1 – v0.1.4 — 通用黑盒省流、DAG 波次与按需跨聊**：落地 60k/90k 切段与冻结 System 前缀（KV 缓存命中 87%–88.4%）、三档工具按需加载（初始 17 工具档 -71%；现 20 工具档为 -83.5%）、DAG 并发波次、`@群聊` 实时进度引用与全宽对称排版。

</details>

---

## 界面实拍预览

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/assets/showcase-avatars-sidebar.png" alt="多角色像素头像通讯录与群聊列表" /><br />
      <sub><strong>1. 缤纷像素小头像搭档与群聊</strong> — 按任务自动生成专属像素队友，群内临时角色与外层通讯录分层管理不爆炸。</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/assets/welcome-zh-fallback.png" alt="一键自动引导与内置免费模型聚合器" /><br />
      <sub><strong>2. 一键自动配置 + 内置免费聚合器</strong> — 自动扫描本机 CLI 并串联 <strong>9Router → ZenGate</strong> 免费模型保底链，零会员费也能开箱就聊。</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/assets/token-opt-zh.png" alt="Tedcub Token 优化仪表盘与模型自动匹配" /><br />
      <sub><strong>3. Token 优化与模型分段甜点区</strong> — 按当前模型自动匹配最佳切段阈值，直观对比官方客户端净省比例与每日消耗曲线。</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/assets/usage-bill-zh.png" alt="Tedcub 用量账单与官方 API 等价市值统计" /><br />
      <sub><strong>4. 用量账单与官方 API 等价市值</strong> — 精确统计新鲜输入、KV 缓存命中与输出，免费/本地模型同样折算官方 API 等价市值。</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/assets/mobile-companion-zh.png" alt="Tedcub 局域网手机端扫码访问与 iPhone PWA" /><br />
      <sub><strong>5. 局域网手机端（扫码直连 / PWA）& 防休眠</strong> — 按需开启后用 iPhone 相机扫码配对，插电自动保活不断连、合盖/拔电安心休眠。</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/assets/dmg-installer.png" alt="Tedcub macOS 精装 DMG 安装窗口" /><br />
      <sub><strong>6. 苹果公证精装 macOS 银色安装盘</strong> — Developer ID 签名公证免拦截，拖入 Applications 即完成安装。</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/assets/welcome-prompt-en.png" alt="单页模型管控与 AI 运维提示词" /><br />
      <sub><strong>7. 单页模块化管控 & 外部 AI 运维</strong> — 四类通道一目了然，随时按房切模型，或复制一行提示词交给外部 AI 安装插件与升级。</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/assets/windows-desktop-preview.png" alt="Tedcub Windows 11 原生 WebView2 桌面端实拍" /><br />
      <sub><strong>8. Windows 10/11 原生 WebView2 桌面端</strong> — 轻量原生 <code>Tedcub.exe</code>，支持解压即用便携包，像素搭档与原生标题栏开箱即顺手。</sub>
    </td>
  </tr>
</table>

---

## 10 秒快速上手（macOS & Windows）

1. **前置条件**：电脑已安装 **Node.js 22+**（macOS 自动兼容 Homebrew / `nvm` / `volta` / `fnm` / `mise` / `asdf`；Windows 支持官方安装包 / `winget` / `nvm-windows` / `volta`，并复用系统内置 **Microsoft Edge WebView2 Runtime**）。**即使暂时没有购买任何付费 AI 会员也能直接使用**；如果已有 `Antigravity`、`Claude Code`、`Codex`、`OpenCode`、独立 API 或离线 `Ollama CLI`，同样可一键接管。
2. **安装打开**：
   - **macOS（Apple 芯片 & Intel）**：
     ```bash
     brew install --cask hooosberg/tap/tedcub
     ```
     或直接下载 [**`Tedcub-macOS.dmg`**](https://github.com/hooosberg/tedcub/releases/latest/download/Tedcub-macOS.dmg)，打开银色 **Tedcub** 安装盘，将 **Tedcub** 拖入 **Applications** 并启动（右上角可一键切换 **EN / 中文**）。
   - **Windows 10/11（64 位）**：下载 [**`Tedcub-Windows-x64.zip`**](https://github.com/hooosberg/tedcub/releases/latest/download/Tedcub-Windows-x64.zip) 解压后直接双击 **`Tedcub.exe`** 运行；或克隆仓库执行 `npm install && npm run desktop:windows`，使用系统自带 .NET `csc.exe` 与 WebView2 原地编译启动（零 Electron 膨胀）。详见 [shells/windows/README.md](./shells/windows/README.md)。
3. **一键自动配置并启动**：点击欢迎页的 **「一键自动配置并启动」**，Tedcub 会实时输出终端进度并自动完成：
   - 扫描本机已登录的外接 CLI（`agy` / `claude` / `codex` / `opencode`）免密钥直连；
   - 串联内置 **9Router → ZenGate** 双路免费在线聚合保底链，保证零花费也能稳定开聊；
   - 零功耗顺带探测本机是否已备好离线 **Ollama CLI**（断网专用，不混入在线保底）。
4. **按房热切与日常调节**：在聊天框左下角即可按当前房间独立切换 **模块 + 模型** 与 **只读 / 询问 / 全自动** 三档权限；打开极简单页 **「设置 → 模型与上下文」** 即可开关通道、一键体检或复制运维提示词。

---

## 与 SOP.md 的生态关系与架构

```mermaid
flowchart LR
    U["用户（桌面聊天界面）"] <--> TC["Tedcub 桌面操作系统<br/>按房路由 · 像素群聊 · 任务脑图"]
    TC <--> SK["SOP.md 底层协议内核<br/>github.com/hooosberg/SOP.md<br/>稀疏激活 · trails.log · run.yaml"]
    TC <--> PI["Pi Agent Core + 按房权限闸门<br/>SQLite 存档 · 分段交接棒 · 只读默认"]
    PI <--> AI["四象限 AI 引擎<br/>9Router · ZenGate · agy/claude/codex/opencode · API · Ollama（离线）"]
```

---

## 技术分享：无损省流聊天机制 × U 型成本曲线与 KV 缓存优化

> **无需手动 `/compact` · SQLite 原文无损存档 · 60k/90k 有界切段**
> 传统 AI 客户端要么让用户手动敲 `/compact` 压缩，要么在对话中途对历史做有损摘要压缩，容易丢细节或卡死界面。**Tedcub 两种都不用**——用户看到的是永远不断片的完整原话时间轴（全部原文落盘本地 SQLite）；后台则通过**「前缀字节锁死 + 双轨水位计 + 60k/90k 无感切段 + <5ms 接力棒」**四步机制，在 550 次工具调用实盘中让总吞吐直降 **48%–57%**（0% 撞 ≥200k 悬崖）、段内跨轮 KV 缓存命中率恢复至 **87.0%–88.4%**。

### 前后台双层视角：用户无感不断片，后台默默省钱

```mermaid
flowchart TB
    subgraph Front["上层 · 你看到的聊天窗口（永远不断片，不做有损压缩）"]
        direction LR
        T1["第1轮：查代码"] --> T8["第8轮：跑测试"] --> T9["第9轮：做网页（无缝衔接）"]
    end
    subgraph Back["底层 · 1:1 模型分段（60k 任务间隙 / 90k 硬线静默换段）"]
        direction LR
        S1["seg_001 · 64.2k 封箱<br/>原文永久存进本地 SQLite"] -->|"1–3ms 接力棒 + 最后2轮原话"| S2["seg_002 · 从 ~23k 起飞<br/>新 CLI Session + 锁死新前缀"]
    end
    Front -. "静默映射（无需手动 /compact）" .-> Back
```

### 一步步看懂这套机制（Markdown 图解版）

**第一步 · 前缀字节锁死 + 动态状态追尾（KV 命中 `0.0%` → `88.4%`）**
大模型 Prefix Cache 要求从第 0 个字节开始严格一致。Tedcub 把每轮变化的步骤进度、12 条 LRU 封顶资产（此前曾涨到 121 条 / 1.4 万字）和动态 SOP 激活块统一踢到末尾 `dynamicTurnContext`，确保整段头部一字不改：

```text
Prompt 布局：[ 🔒 冻结人设与 SOP ] + [ 🔒 只增不改历史对话 ] + [ ⚡ 尾插状态 + 新问题 ]
             └──────────────── 88.4% 复用 KV 缓存 ─────────────────┘   └── 只算这 ~11.6% ──┘

真实 ACP 单轮未缓存输入对比：
改造前（动态状态放第0字节）  ████████████████████  31,416 tok  (0.0% 命中 · 耗时 8.30s)
Tedcub 第2轮（头部锁死）     ██                     2,941 tok  (87.0% 命中)
Tedcub 第3轮（头部锁死）     █                      2,679 tok  (88.4% 命中 · 耗时 2.77s, 提速 67%)
```

**第二步 · 双轨黑盒水位计（外接 CLI 首轮误切率 `98.0%` → `3.9%`）**
外接黑盒 CLI（`agy` / `claude` / `codex` / `opencode`）上报的 `inputTokens` 往往是单轮内部几十次工具调用的**累计总流量**。Tedcub 区分直连 API（`per-step`）与外接 CLI（`turn-cumulative` 按 `toolCount + 1` 折算真实水位），彻底消除误切：

```text
单轮真实窗口 vs 假累计流量（39 次工具调用）：
CLI 原生累加值               ████████████████████  171.0k tok  (假溢出 -> 误触发切段)
Tedcub ÷ (39 + 1) 折算       ███████                61.5k tok  (真实窗口水位)

51 轮真实历史回放（v0.1.26 首轮误切率）：
改造前                       ████████████████████  98.0% (50/51 轮误切)
Tedcub（防抖 + 120k 防爆线） █                      3.9% (2/51 原始 · 暖续复用 64.7%，冷启动省 ~85.8 万 tokens)
```

**第三步 · U 型等效成本曲线（为什么偏偏选 `60k 软切 / 90k 硬切`）**
基于 **5 个真实多步工作流、共 3,241 步**的执行样本（平均每步增长 `g = 2,139 tokens/步`，冷启动底座 `21,651 tokens`），我们测出了一条清晰的**U 型等效成本曲线**：

<p align="center">
  <img src="./docs/assets/context-kv-u-curve.png" alt="Tedcub 上下文 U 型成本曲线与跨轮 KV 缓存实测对比图" width="940" />
</p>

1. **左墙（`<35k` 切段太早）**：每轮全价重算冷启动输入，跨轮 KV 缓存复用率直接归零（`0%`）。
2. **右墙（一直不切）**：550 次工具调用下平均窗口涨到 `161k–225k`（峰值 `277k–364k`），**32%–60%** 的步骤撞上 `>=200k` 双倍扣额悬崖，总吞吐飙到 **4,677 万–5,763 万 tokens**。
3. **甜点区（`50k–90k`，默认 `60k 软切 / 90k 硬切`）**：撞 `>=200k` 悬崖降到 **0%**，550 次工具调用总吞吐直接砍半：

```text
550 次工具调用总吞吐对比（生产实盘对照）：
单会话硬扛上限（60% 撞 200k）       ████████████████████  5,763 万 tokens
单会话硬扛下限（32% 撞 200k）       ████████████████      4,677 万 tokens
Tedcub 分段实盘（改造前均窗~40k，0% 撞 200k） ████████     2,454 万 tokens  (总吞吐 -48% 至 -57%)
```

**第四步 · 低于 5ms 的确定性交接棒 + 三档工具按需加载（`-83.5%`）**
切段瞬间同步从工具记录与房间状态提取修改路径、拍板决策与中英双语红线约束（耗时 `0.35–2ms`，替代阻塞 `2.4–5.3s` 的同步大模型摘要，润色放到后台异步完成）；自管通道按 `chat`（3 工具）/ `work`（13 工具）/ `full`（20 工具）按需加载：

```text
切段后处理耗时对比：
同步 LLM 摘要（阻塞界面）     ████████████████████  2,436–5,280 ms (界面卡顿等待)
Tedcub 确定性接力棒           ▏                     0.35–2 ms (提速 >99.9%，零阻塞)

三档工具按需加载（v0.1.26 Schema 体积）：
chat 档（3 个工具）           ███                   Schema 体积直降 83.5%
work 档（13 个工具）          █████████████         常规代码读写与文件编辑
full 档（20 个工具）          ████████████████████  复杂 SOP 多步编排
```

| 实测维度（脱敏汇总指标） | 改造前 / 原生单会话基线 | Tedcub 实测验证（`v0.1.26`） | 实测变化 |
| :--- | :--- | :--- | :--- |
| **550 次工具调用总吞吐** *(生产实盘)* | `4,677 万–5,763 万` tokens（`32%–60%` 撞 >=200k） | `2,454 万` tokens（`0%` 撞 >=200k，改造前均窗 ~40k） | 总吞吐 **-48% 至 -57%** |
| **51 轮真实历史回放** | `98.0%`（50/51）首轮误切 | `3.9%`（2/51）原始切段，暖续复用 `64.7%` | 仅冷启动输入省 **~85.8 万** tokens |
| **真实 ACP 前缀缓存恢复**（`N=3`） | `0.0%` 改造前 Bug（未缓存 `31,416`） | **`87.0%` / `88.4%`**（未缓存 `2,941` / `2,679`） | 未缓存输入 **-86.4% 至 -87.6%** |
| **稳态响应速度与交接棒留存** | `8.30s` 冷启 / `2,436–5,280ms` 同步总结 | **`2.77s`** 热续 / **`0.35–2ms`**（20/20 留存） | 响应提速 **67%**，后处理降 **>99.9%** |

### 极简主干源码结构

```
packages/
├── sop-kernel/        # 本地 SQLite 聊天库、60k/90k 无损切段、定时存储、全文检索与 SOP.md 内核
├── harness-auth/      # 按房与全局统一工具授权闸门（首次默认安全只读）
├── provider-plugins/  # 四象限模块化模型注册表（9Router / ZenGate / 外接 CLI / 独立 API / Ollama 离线）
├── harness-pi/        # Pi Agent Core 运行时、Auto-Bootstrap、多跳保底路由、懒启停与按需插件
├── server/            # 本地 Hono HTTP/SSE 服务、定时执行器、SleepGuard 防休眠与 /api/mcp 桥接
└── web-chat/          # React + Tailwind + Radix UI 中英双语桌面端、任务脑图与右侧插件宿主
shells/
├── macos/             # 原生 Swift WKWebView 轻量壳、自动更新器与银色安装盘 DMG 打包脚本
└── windows/           # 原生 WebView2 轻量桌面壳（Tedcub.exe）与 PowerShell 一键构建脚本
skills/
└── app-screenshot-studio/ # 内置零隐私 macOS 真机截图与鼠标教程工坊技能
vendor/
└── sop-md/            # 内置 SOP.md 核心协议（同步自 hooosberg/SOP.md）
```

---

## 从源码构建

需要 **Node.js 22+**。

```bash
npm install
npm run typecheck
npm run test:clis
npm run build:web

# 启动本地开发服务与界面
npm run dev

# 打包独立 macOS 应用与银色安装盘 DMG
npm run build:macos:app
npm run package:macos:dmg

# 构建并启动 Windows 原生 WebView2 桌面端，或打包可分发便携压缩包（Tedcub-Windows-x64.zip）
npm run build:windows:app
npm run desktop:windows
npm run package:windows:zip
```

---

## 相关生态、贡献者与开源协议

- **联合技术报告（v3.1）**：[《当程序性长期记忆遇上有界上下文经济学：`SOP.md` 与 `Tedcub` 的双向协同设计》](./paper/SOP_Tedcub_Technical_Report_CN.md)（[English](./paper/SOP_Tedcub_Technical_Report_EN.md) · [网页学术版](https://hooosberg.com/sop/report/?utm_source=tedcub&utm_medium=readme) · [Zenodo DOI: `10.5281/zenodo.25184179`](https://doi.org/10.5281/zenodo.25184179) · [可复现基准脚本 (`paper/`)](./paper)）
- **工作流开发阶段**：[宿主机验证与目录权限](docs/workflow-host-execution.md)
- **底层协议、具身兄弟仓与配套执行端**：[**SOP.md**](https://github.com/hooosberg/SOP.md)（工作流契约、`trails.log` 避坑路由、6 层抗投毒治理与断点续跑规范） · [**Tedcub Robot**](https://github.com/hooosberg/tedcub-robot)（真物理 MuJoCo 具身智能工作台与三赛道基准 · [产品页](https://hooosberg.com/apps/tedcub-robot/?utm_source=tedcub&utm_medium=readme)） · [**AgentLimb**](https://agentlimb.com/?utm_source=tedcub&utm_medium=readme)（[GitHub](https://github.com/hooosberg/AgentLimb)，MIT 开源浏览器 MCP 插件） · [**Tedcub 中文官网**](https://tedcub.hooosberg.com/zh?utm_source=tedcub&utm_medium=readme) · [**AI 自动化实战课（¥549 合集）**](https://hooosberg.com/courses/?utm_source=tedcub&utm_medium=readme)
- **同作者生态项目与桌面工具**：
  <table>
    <tr>
      <td width="34%" align="center" valign="top">
        <a href="https://github.com/hooosberg/tedcub-robot">
          <img src="https://raw.githubusercontent.com/hooosberg/tedcub-robot/main/docs/assets/tedcub-robot-icon.png" alt="Tedcub Robot" width="60" height="60" />
        </a><br />
        <strong><a href="https://github.com/hooosberg/tedcub-robot">Tedcub Robot</a></strong> · <a href="https://hooosberg.com/apps/tedcub-robot/?utm_source=tedcub&utm_medium=readme">产品页</a><br />
        <sub>基于 <code>SOP.md</code> 的真物理 MuJoCo 具身智能实验工作台（Apache-2.0）。</sub>
      </td>
      <td width="33%" align="center" valign="top">
        <a href="https://needlevox.hooosberg.com/zh?utm_source=tedcub&utm_medium=readme">
          <img src="https://needlevox.hooosberg.com/product-icons/needlevox.png" alt="轻声说 NeedleVox" width="60" height="60" />
        </a><br />
        <strong><a href="https://needlevox.hooosberg.com/zh?utm_source=tedcub&utm_medium=readme">轻声说 NeedleVox</a></strong> · <a href="https://github.com/hooosberg/NeedleVox-App">GitHub</a><br />
        <sub>Vibe Coding 极速离线 Mac 语音录入工具（~4 MB 本机运行）。</sub>
      </td>
      <td width="33%" align="center" valign="top">
        <a href="https://leantake.hooosberg.com/zh?utm_source=tedcub&utm_medium=readme">
          <img src="https://leantake.hooosberg.com/product-icons/leantake.png" alt="恰录 LeanTake" width="60" height="60" />
        </a><br />
        <strong><a href="https://leantake.hooosberg.com/zh?utm_source=tedcub&utm_medium=readme">恰录 LeanTake</a></strong> · <a href="https://github.com/hooosberg/LeanTake-App">GitHub</a><br />
        <sub>零等待 Mac 轻量录屏与免费虚拟摄像头工具（4.6 MB）。</sub>
      </td>
    </tr>
  </table>
- **贡献者致谢**：特别感谢 [**xin (@q5146242431)**](https://github.com/q5146242431) 贡献的原生 Windows 10/11 WebView2 桌面端壳层与跨平台适配（[PR #1](https://github.com/hooosberg/tedcub/pull/1)）。
  <p>
    <a href="https://github.com/hooosberg"><img src="https://github.com/hooosberg.png?size=64" width="44" height="44" alt="hooosberg" /></a>
    <a href="https://github.com/q5146242431"><img src="https://github.com/q5146242431.png?size=64" width="44" height="44" alt="xin (@q5146242431)" /></a>
  </p>
- **开源协议**：本项目采用 [MIT 协议](./LICENSE) 开源。
- **鸣谢清单**：完整第三方开源组件与许可证请查阅 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)（包含 Pi Agent Core、SOP.md、DiceBear Pixel Art 像素头像、Hono、React、Radix UI、Tailwind CSS、Lucide 等）。
