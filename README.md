<div align="center">
  <img src="./docs/assets/tedcub-icon.png" alt="Tedcub App Icon" width="112" height="112" />
  <h1>Tedcub</h1>
  <p><strong>Built-in Free Model Aggregators + Bring-Your-Own-AI, Local-First Desktop Chat OS — Flagship Reference App of <a href="https://github.com/hooosberg/SOP.md">SOP.md</a></strong></p>
  <p>
    <a href="https://github.com/hooosberg/tedcub/releases/latest"><img src="https://img.shields.io/github/v/release/hooosberg/tedcub?label=Release&color=111827" alt="Latest Release" /></a>
    <a href="https://github.com/hooosberg/tedcub/releases/latest/download/Tedcub-macOS.dmg"><img src="https://img.shields.io/badge/macOS-Download%20DMG-0ea5e9?logo=apple&logoColor=white" alt="Download macOS DMG" /></a>
    <a href="https://github.com/hooosberg/tedcub/releases/latest/download/Tedcub-Windows-x64.zip"><img src="https://img.shields.io/badge/Windows%2010%2F11-Download%20ZIP-2563eb?logo=windows&logoColor=white" alt="Download Windows x64 ZIP" /></a>
    <a href="https://github.com/hooosberg/SOP.md"><img src="https://img.shields.io/badge/Powered%20by-SOP.md%20v0.3-10b981" alt="Powered by SOP.md" /></a>
    <a href="./paper/SOP_Tedcub_Technical_Report_EN.md"><img src="https://img.shields.io/badge/Technical%20Report-v3.1%20(EN%20%7C%20%E4%B8%AD%E6%96%87)-0f766e" alt="Technical Report v3.1" /></a>
    <a href="https://doi.org/10.5281/zenodo.25184179"><img src="https://zenodo.org/badge/DOI/10.5281/zenodo.25184179.svg" alt="Zenodo Report DOI" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-555555" alt="License: MIT" /></a>
    <img src="https://img.shields.io/badge/Language-EN%20%7C%20%E4%B8%AD%E6%96%87-6366f1" alt="Bilingual EN / 中文" />
  </p>
  <p>
    <strong>English</strong> ·
    <a href="./README.zh-CN.md">简体中文</a> ·
    <a href="./paper/SOP_Tedcub_Technical_Report_EN.md">Technical Report (v3.1)</a> (<a href="https://hooosberg.com/sop/report/?utm_source=tedcub&utm_medium=readme">Web Edition</a> · <a href="https://doi.org/10.5281/zenodo.25184179">Zenodo DOI</a> · <a href="./paper/SOP_Tedcub_Technical_Report_CN.md">中文报告</a>) ·
    <a href="https://github.com/hooosberg/tedcub/releases/latest/download/Tedcub-macOS.dmg">Download macOS (.dmg)</a> ·
    <a href="https://github.com/hooosberg/tedcub/releases/latest/download/Tedcub-Windows-x64.zip">Download Windows (.zip)</a> ·
    <a href="https://github.com/hooosberg/SOP.md">SOP.md Protocol Core</a> ·
    <a href="https://github.com/hooosberg/tedcub-robot">Tedcub Robot (Embodied)</a> ·
    <a href="./THIRD_PARTY_NOTICES.md">Open-Source Notices</a>
  </p>
</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/hero-squad-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/hero-squad-light.png" />
    <img src="./docs/assets/hero-squad-light.png" alt="Tedcub Multi-Agent Group Chat with Pixel Avatars & Live Task Map" width="940" />
  </picture>
</p>

> **Built on [SOP.md](https://github.com/hooosberg/SOP.md)** — While **[SOP.md](https://github.com/hooosberg/SOP.md)** defines the open plain-text workflow contract, bounded time-decaying routing memory (`trails.log`), and resumable execution checkpoints (`run.yaml`), **Tedcub** is its real-world desktop reference implementation: turning multi-agent SOP orchestration, built-in free model fallback routing, segmented memory, and per-room permission gates into an everyday chat workbench.

---

## Core Capabilities & Architecture

| Module / Capability | What Tedcub Delivers |
| :--- | :--- |
| **Built-in Free Model Aggregators & Auto-Failover** | Works out of the box even with **no paid AI subscription**. Integrates a 2-tier zero-cost online aggregator chain (**9Router → ZenGate**) with curated free models ranked by reasoning quality, automatic online failover, managed resident cleanup, and a rigid **minimum-1-active-AI** guard. |
| **4-Category Modular Per-Room AI Routing** | Cleanly splits models into **Free Fallback** (`9Router` / `ZenGate`), **External CLIs** (`Antigravity agy` 20-model lineup incl. `xhigh`, `Claude Code`, `Codex`, `OpenCode` with pre-enable health gates), **Custom API** (OpenAI-compatible), and **Offline Local AI** (lazy pure-CLI `Ollama` strictly separated from online fallback). Each room switches **Module + Model** independently and runs concurrently. |
| **1-Click Auto-Bootstrap & Single-Page Controls** | Launch with a single **"Auto-Configure & Launch"** button that scans installed local CLIs, wires the **9Router → ZenGate** free fallback chain with live terminal logs, and checks optional offline Ollama — managed cleanly in a single-page **Models & Context** panel. |
| **Multi-Agent Group Pipelines & Task Mindmap** | Spin up pixel-avatar AI teammates in a group chat, track real-time execution states on the **Task Mindmap**, run independent steps in **DAG parallel waves** (`dependsOn`), pause or steer mid-flight, and resume cleanly without restarting from scratch. |
| **Token Optimization & API Market-Value Usage** | Dedicated **Token Optimization** view in the primary rail with **model-aware rollover sweet spots** (auto-matching Claude / Codex / Gemini / local models), live savings gauge vs official clients, daily billable curves, and **Usage & Value** breakdown converting even free/local models into official API equivalent market value. |
| **LAN Mobile Companion & AC Sleep Guard** | Opt-in **LAN Mobile Access** (default off) lets iPhone/mobile Safari join via **QR scan + 6-digit passcode** as a full-screen PWA on the same Wi-Fi or Tailscale — paired with **DarkWake-safe Mac Auto-Sleep** (`ac-only` / `always` / `off`) and adaptive **System / EN / 中文** language switching. |
| **Token-Saving Memory & Zero-Waste Cross-Chat** | **60k/90k EOQ U-curve rollover** + byte-frozen system prefix (**87%–88.4% cross-turn KV-cache recovery**, **-86% uncached input**) + **`<5 ms` deterministic handoff batons** (20/20 bilingual hard-anchor recall) + **3-tier lazy tool schemas** (**-83.5% chat schema overhead**). A high-confidence topic guard prevents casual chat bloat while **on-demand cross-chat recall** and **`@partner` / `@group`** pull in neighboring progress instantly. |
| **Per-Room Security, Scheduler & Sleep Guard** | Tightened fresh-install baseline (**Read-Only** by default) with a 3-tier permission switcher right next to the composer; SQLite-persistent **dual-mode scheduler** (0-token `notify` vs auto-`execute` + CC0 chimes); per-room top-right **Prevent Sleep** toggle (`caffeinate -i` on macOS / `SetThreadExecutionState` on Windows, with auto-reset); plus on-demand plugins like **iOS Simulator** (macOS only, zero idle process on tab close). |
| **SOP.md Native Core & Clean Reading** | Natively embeds **[SOP.md](https://github.com/hooosberg/SOP.md)** (`sop-md`), full-width symmetric prose, inline local image & narrow-pane video previews, built-in zero-PII `app-screenshot-studio` skill, and local SQLite history with Trash recovery. |

<details>
<summary><strong>Recent Milestone Highlights (v0.1.1 – v0.1.36)</strong></summary>

- **v0.1.36 — `SOP.md v0.3.14` & `AgentLimb v0.9.6` Parity, 6-Layer Anti-Poisoning Memory Governance, Sensory Membrane Token Dehydration & 4-Layer Andon Breaker**: Backported four production reliability pillars from embodied robotics (`hooosberg/tedcub-robot`) across the ecosystem (`FEAT-20261218-01`): bundled `SOP.md v0.3.14` (`81b76e9`) and enforced its 6-layer anti-poisoning writeback gate in `SopHub.appendTrail` / `backpropFieldNote` (`hub.ts`) blocking empty/transient/ungrounded/out-of-scope/duplicate/oversized entries; added a vision & tool sensory membrane (`sensory-membrane.ts` + `pi-runtime.ts`) retaining only the latest 2 historical screenshots (-82% image payload) while dehydrating bulky raw browser/a11y/desktop JSON payloads (-89% text bloat); upgraded `TurnProgressMonitor` (`turn-progress-monitor.ts`) with 4-layer structured fault classification (directly recognizing `AgentLimb v0.9.6`'s `[agent_protocol]` / `[browser_permission]` / `[bridge_runtime]` / `[target_page]` tags and `UNCHANGED_STATE` delta warnings) plus a 5-consecutive-same-fault Andon circuit breaker; added permanent regression gate `npm run test:embodied-backport`; and cross-linked all 4 Tedcub open-source repos (`SOP.md`, `tedcub`, `AgentLimb`, `tedcub-robot`).
- **v0.1.35 — 3-Tier Structured Turn Auto-Recovery, Mid-Task Silent Drop Fix & Same-Room Heavy Build Grace Window**: Eliminated the ACP mid-task silent-drop blind spot (`agy-acp-client.ts`, `gemini-cli.ts`, `harness-auth/types.ts`) by tracking `textCharsSinceLastDenial`, `textCharsSinceLastToolError`, and first-class `resourceDeferred` signals so partial progress updates spoken earlier in a turn can never mask a trailing permission/compute denial or tool failure as `ok: true`; added `sameRoomWaitTimeoutMs` (default `90s`) in `resource-gate.ts` so back-to-back heavy builds inside the same room queue cleanly instead of self-aborting at `20s`, and separated compute-queue deferral from permanent SOP `[x]` blocks with immediate in-turn retry; introduced a dedicated server-side 3-tier recovery module (`turn-recovery.ts` + `sop-kernel` + `scheduler-runner.ts`) that skips premature segment rollover and schedules up to **3** bounded backoff `self_check` retries (with instant `waitForResource` wakeup on compute deferral, strict exemptions for manual stop / interactive prompts / permanent auth errors / loop-guard stops / existing self-checks, auto-cancellation on user takeover, and a mandatory deterministic final wrap-up report on attempt `3/3`); and added permanent regression gate `npm run test:recovery` (`BUG-20261217-02`).
- **v0.1.34 — Windows/macOS Native Bridge Race Fix, Settings Form Focus-Refresh Guard & Graceful Long-Task Abort Wrap-up**: Fixed GitHub Issue #2 across both desktop shells and Web UI: awaited `AddScriptToExecuteOnDocumentCreatedAsync` in `shells/windows/Program.cs` before first navigation, added `NavigationCompleted` fallback re-injection and `shell.log` error reporting, and hardened both Windows and macOS `document_start` bridge scripts to mount `window.TedcubNativeShell` first while guarding `document.documentElement` with `DOMContentLoaded` fallback; extracted `shouldSeedLlmSettingsForm` in `LlmSettingsDialog.tsx` so background `/api/health` refreshes on `tedcub:window-focus` (e.g. closing a folder picker or switching windows to copy an API key) never overwrite in-progress settings edits; and added 0-tool `terminal_failure_wrapup` + deterministic fallback progress reports (`turn-watermark.ts` / `engine.ts`) with accurate cross-segment cumulative tool counts when long tasks hit timeout or loop-guard cutoffs (`BUG-20261216-02`, `BUG-20261217-01`).
- **v0.1.33 — `SOP.md v0.3.13` Parity, Memory Hygiene Hardening, Federated `extra_runs_dirs` & Long-Tool Diagnostics Split**: Bundled upstream `SOP.md v0.3.13` (`89965a9`) so expired `[~]` cooldown trails fade cleanly without leaking into active routing summaries; hardened `HotContextStore` and tool-path extraction (`hot-context.ts`, `agy-acp-client.ts`) to reject trailing escape/shell/regex fragments, pseudo-paths (`/dev/*`, `/api/*`, bare home/root mounts), and multi-project container folders before normalization while auto-purging legacy dirty entries on load; added declarative `extra_runs_dirs` scanning and terminal-state filtering in `SopHub.listActiveRuns()` (`hub.ts`); split normal long-running tool turns (>30s build/render commands) from true model/kernel stalls in `diagnostics.ts` (marked `ok` with long-tool detail instead of false `slow` alerts); and added permanent regression gate `npm run test:memory-hygiene` (`BUG-20261216-01`).
- **v0.1.32 — Per-Model Token Calibration Overrides, Generalized EOQ Alignment, Cross-Segment Static Prefix Hoisting & One-Click Calibrator**: Added per-model `modelTokenOverrides` (`provider::model`) binding in `sop-kernel` so switching models always recalls each model's latest calibrated or pinned soft limit while unbound models stay on maintained built-in optimal baselines (Antigravity, Claude Code, Codex); added `computeGeneralizedEoqPrediction` (with >200K cliff, mid/local window, and U-curve valley guardrails) and zero-waste read-only local trace telemetry (`summarizeModelTraceTelemetry`); hoisted cross-segment static prompt blocks (`identity + sharedGroup + SOP hub + fixed rules`) strictly ahead of segment-level anchors (`activeSegmentId + hotContext + carryoverBaton`) in `rollover.ts` to cut cross-segment cold-start rewrites; added `POST /api/token-optimization/open-calibrator` reusing a singleton non-contacts calibration assistant; and streamlined the bottom of **Token Optimization** (`TokenOptimizationStage.tsx`) into a clean status + black-box note + one-click **Calibrate Now** flow (`FEAT-20261215-06`).

- **v0.1.31 — Zero-Cost Universal Remote Access Foundation, Dedicated Mobile & Remote Tab & Self-Service External Integration Prompt**: Added `StaticCompressionCache` (Brotli/Gzip static bundle compression shrinking the main web bundle from ~1.85 MB to ~471 KB br), hardened loopback detection (`isDirectLoopbackRequest`) against reverse-proxy bypasses (`cloudflared` / `frpc` / Tailscale Funnel / `nginx`), added `LanLoginRateLimiter` (429 + `Retry-After`) and `customRemoteUrl` QR pairing with HTTPS `Secure` cookies (`FEAT-20261215-04`); promoted **Mobile & Remote** into its own top-level Settings tab with a 4-option comparison guide (Wi-Fi LAN, Tailscale/EasyTier Mesh VPN, Custom Remote URL via NAS/FRP/Cloudflare Tunnel/Tailscale Funnel, and Remote Desktop apps) alongside DarkWake-safe Mac Auto-Sleep; and added a self-service **"Connect another app or CLI?"** copyable integration prompt card in **Settings → Models & Channels** (`LlmSettingsDialog.tsx`) with full EN/ZH parity.

- **v0.1.30 — Bidirectional Chat Scroll Anchoring, Zero-Zombie Scheduler, Native MJPEG iOS Simulator Streaming, Bundled AgentLimb v0.9.4 & Token Savings Baseline**: Added bidirectional reading-anchor navigation (`FEAT-20261215-02/03`, `BUG-20261215-08` — jumps to first unread AI bubble top, clamps streaming jumps, shows smart `↓` and brief bottom `↑` buttons, persists anchors in `localStorage`); eliminated zombie scheduled tasks across clear/archive/unfollow/delete flows with startup orphan cleanup and in-flight cancellation on sidebar delete (`BUG-20261215-09`); upgraded iOS Simulator sidecar integration to native MJPEG 60fps streaming (`antigravity-ios-simulator v1.2.0`) with direct localhost connection and 10s health caching (`BUG-20261215-07`); synced bundled `vendor/agentlimb` to `v0.9.4` (SSE 3s grace window, 35s zombie reaper, `upload_file` retry, `javascript_eval` timeout) with startup auto-alignment and `check:core-capabilities` drift gate (`FEAT-20261215-01`); and unified Token & Billing comparison baseline on Antigravity across all cards with isolated runtime read-only allowlist hardening (`BUG-20261215-06`).

- **v0.1.29 — Accurate Extension Disconnect Detection, 3-Way Install & Always-On Recovery Links, Adaptive Drag-Grant Dialog & Dev Hot-Reload Diagnostics**: Fixed `core-capabilities.ts` false-positive Chrome connection detection when the extension is uninstalled or disabled in Chrome while stale `~/.agentlimb/paired-clients.json` records remain (`bridgeRunning` / `liveConnected`, `BUG-20261215-05`); redesigned **Settings → Capabilities & Extensions** (`PluginsDialog.tsx`) to show 3 clear install paths when disconnected (Chrome Web Store, GitHub + unpacked folder, and AI-guided setup), collapse heavy setup wizards once connected or toggled off, and keep lightweight **Chrome Web Store** & **GitHub** recovery links visible across all states for Browser Control, Desktop Control (`cua-driver`), and iOS Simulator (`BUG-20261215-04`, `BUG-20261215-05`); updated `PermissionAssistant.swift` to resolve dynamic semantic layer colors under Light/Dark macOS appearances (`BUG-20261215-03`); and added dev-mode stale-backend detection (`isDevMode` / `backendStale` + `POST /api/dev/reload-core`) so `Cmd + R` seamlessly reloads updated backend builds (`DEV-20261215-01`).

- **v0.1.28 — Out-of-the-Box Core Capabilities, 7-Menu Minimalist Settings IA, macOS Traffic-Light Calibration & Zero-Idle iOS Simulator Lifecycle**: Natively integrated **Desktop Control** (`cua-driver` Universal binary) and **Chrome Browser Control** (`AgentLimb`, paired-client & multi-port `/health` detection, `BUG-20261215-01`) across both external CLIs and direct model APIs (`core-capabilities.ts`), alongside macOS Accessibility & Screen Recording live checks in `main.swift`; consolidated Settings from 9 menus into 7 streamlined sections (`SettingsWindow.tsx`, `SystemDashboardPanel.tsx`, `PermissionsSettingsPanel.tsx`, `PluginsDialog.tsx`) unifying TCC + AI permissions and folding overlapping external MCP entries; calibrated macOS host compute traffic-light thresholds (`2.5×`/`4.5×` `load1m`), guaranteed single-worker admission (`heavyUsed === 0 && scanUsed === 0`), exempted read-only `xcodebuild`/`ffprobe` probes, and eliminated ACP permission re-entry self-deadlocks (`BUG-20261215-02`); and upgraded the iOS Simulator pane + coupled [antigravity-ios-simulator v1.1.0](https://github.com/hooosberg/antigravity-ios-simulator/releases/tag/v1.1.0) with 30s cached screenshot fast paths, tiered hidden idle reaping (30s Node stop / 90s safe VM shutdown), `/api/frame` `204` sleep guards, and seamless `sim-gate` warm handoffs.

- **v0.1.27 — Universal macOS 13+ Compatibility (Apple Silicon + Intel), 25 MB Slim DMG, 12-Gate Release Verifier, Inline Pixel Avatars & Exact Dependency Locking**: Rebuilt `shells/macos/build-app.sh` to explicitly compile a **Universal** binary (`-target arm64-apple-macos13.0` + `-target x86_64-apple-macos13.0` via `lipo`, `LSMinimumSystemVersion = 13.0`, weak-linked `NSGlassEffectView`) resolving the macOS 15 Sequoia / lower-SDK "prohibited icon (🚫)" launch block on Apple Silicon & Intel Macs (`BUG-20261214-03`); stripped dev-only arm64 native modules from the bundled runtime (reducing `Tedcub-macOS.dmg` from 97 MB to **25 MB** with zero single-arch embedded Mach-O), added Node.js >=22.5 version-aware discovery & `--self-check`, and wired a permanent 12-check release gate (`scripts/verify-macos-release.mjs`) into `build-dmg.sh`; switched `PersonaAvatar` from `<img>` data-URI SVGs to inline React `<svg>` with `useId()` mask isolation to fix blank idle avatars in macOS `WKWebView` (`BUG-20261214-02`); upgraded deterministic baton extraction (`summary.ts`) to scan full segments with English sentence boundaries so Turn-1 hard constraints survive 10+ turn English/Chinese segments, clarified simulated passive-compression baselines on the Token Optimization dashboard, and refined About settings layout (`BUG-20261214-04`); and locked all workspace `package.json` dependencies to exact versions with synced `package-lock.json` and `npm ci` in Windows Release CI (`REL-20261214-01`).

- **v0.1.26 — Governance Panel, Sub-Second Traffic-Light Wakeup, Zero-Blocking Manager Handoff & `@` Mention Crash Fix**: Consolidated AI authorization into a standalone 3-section **Settings → Permissions** panel (`PermissionsSettingsPanel.tsx`, `harness-auth` `governance` config, soft 30/day manager dispatch allowance with one-tap daily override, and live manager roster + global SSE pending approval sync via `/api/rooms/turn-events`); upgraded host compute queueing with FIFO sub-second wakeup on slot/PID release (`waitForResource`), dual-state sidebar & bubble stopwatch capsules (Background Running vs Compute Queued), expanded film-script heavy detection, and immediate same-turn `@` read access; introduced lightweight pointer-based `supervisorRoomId` ownership with zero-blocking `action="handoff"` dynamic in-flight/scheduled receipt rerouting (`supervisor-handoff-plugin.ts`) and minimal employee manager badges; and eliminated the `@` popover `React Error #185` render-loop crash (`BUG-20261214-01`: stable module-level empty defaults, primitive layout dependencies, root `AppErrorBoundary`, and `overflow: clip`) while streamlining the `@` popup hint into a clean single top line.

- **v0.1.25 — Mid-Initialization Room Pin Reconciliation & Expanded Pinned Sidebar Limit**: Fixed a race condition where pinning a newly created draft room before its first-turn `<persona_init>` name/avatar completed could revert mid-turn when stale `speaker_resolved` / `turn_status` / `aborted` frames arrived; added monotonic `updatedAt` room-snapshot reconciliation in `ActiveTurnHub` (`pickNewerRoomSnapshot`, `syncRoom`), live `kernel.getRoom` re-reads in `engine.ts`, and timestamp-aware `mergeFreshRoomSnapshot` / `mergeFreshRoomList` with serialized optimistic pin protection in `App.tsx` (`BUG-20261213-15`); and raised the default collapsed pinned sidebar limit (`PINNED_COLLAPSED_LIMIT`) from `2` to `5` with synchronized bilingual labels and regression coverage.

- **v0.1.24 — Host Compute Traffic Light & Runaway Search Reaper**: Added a cross-platform hardware-adaptive host compute gate (`resource-gate.ts`, auto-scaling `heavySlots` from CPU cores/RAM and locking `scanSlots = 1`) with a zero-token green-light tail context plugin (`resource-traffic-light-plugin.ts`, injecting a compact 2-line host status alert only on yellow/red load) and unified FIFO queuing / staggered deferral across both external CLI and direct model API channels (`BUG-20261213-14`); updated `scripts/detach.mjs` to auto-register background heavy/scan jobs in a cross-room `runtime-jobs.json` ledger exposed at `/api/health`; and added runaway recursive `grep`/`find` descendant detection (`>=75s` CPU) and idle turn-end orphan search reaping (`process-guard.ts`, `agy-acp-client.ts`).

- **v0.1.23 — Dual-Track Scheduler UX, Inline Waiting Stopwatch, macOS Bundle Finder Reveal, `SOP.md v0.3.12` Parity & Release Sync Gate**: Separated short-lived programmatic continuations (`isProgrammaticWaitTask`, AI `once+execute` <= 5h or `self_check`) from long-term user/cron schedules with auto-reclamation on completion/startup (`BUG-20261213-10`); streamlined the inline waiting stopwatch capsule under AI replies with matching sidebar breathing dots (`BUG-20261213-11`, `BUG-20261213-13`), click-to-highlight card jumping, and pure chat-native notifications without toast/OS popups; fixed macOS `.app` package bundle detection and Finder reveal (`BUG-20261213-12`, selecting bundles via `selectFile` / `open -R` instead of launching them); bundled `SOP.md v0.3.12` (`93bcfa1`) into the standalone app; and added `sync-sop-core.mjs --check` release parity gating across `build-dmg.sh` and `export-oss.mjs`.

- **v0.1.22 — Token Optimization & API Market-Value Usage, LAN Mobile Companion (PWA) + Sleep Guard, System-Adaptive Language, Cross-Room Memory Isolation & macOS Dock Reopen Hardening**: Added a dedicated **Token Optimization & Usage** workspace in the left rail (`TokenOptimizationStage.tsx`, `model-token-profile.ts`) with automatic per-model rollover sweet-spot matching, client comparison gauge, daily savings charts, and **API Market-Value** billing across all models (showing official equivalent market value even for free aggregators & local Ollama); launched opt-in **LAN Mobile Access** (`lan-access.ts`, QR + 6-digit pairing, `MobileNavDrawer.tsx`, PWA manifest) paired with **DarkWake-safe Mac Auto-Sleep** (`ac-only` / `always` / `off`); added **Follow System** adaptive language switching (`preferences.tsx`, `i18n.ts`) with complete EN/ZH parity across diagnostics & model pills; hardened macOS Dock reopen & WebContent auto-recovery (`main.swift` `isReleasedWhenClosed = false`), isolated cross-room `hot-context.ts` topics with multi-directory & broad-container guards, capped runaway `hits <= 24`, filtered toolchain & ephemeral media/temp noise (including Windows paths), and synced `SOP.md` stale active-run detection (`BUG-20261213-09`), fixed true first-token `ttftMs` measurement (`agy-acp-client.ts`), and calibrated multi-tool bottleneck thresholds (`diagnostics.ts`).

- **v0.1.21 — 3-Tier Cross-Room Permissions, Dual-Channel Tool Unification, Mid-Turn Watermark Baton, Unified Trash & Notarized macOS Release**: Added a single pure cross-room access gate (`room-access.ts`, Root Owner / Sudo Manager / User Employee tiers) closing cross-room wake, raw-chat read, SOP-state write, schedule-hijack, and missing-header fallback gaps (F2/F9–F12) across both MCP and direct tool paths, plus manager-only `tedcub_workspace` dispatch, multi-manager equal deliberation without auto-hijacking pipelines, red manager avatar rings, right-click/profile rank promotion & demotion, and unified pinned/unpinned sidebar activity sorting; unified `mcp-bridge.ts` and direct `tools.ts` onto one single-source `tedcub_*` surface with guarded `run_command`; added in-turn context watermark rollover (`turn-watermark.ts`) carrying reasoning conclusions & read/edited file batons plus zero-tool wrap-up, bounded self-iteration auto-recovery, `tedcub_restart_core`, and `scripts/detach.mjs`; unified 3-layer chat hiding & Trash recovery (`trash`/`restore` batch operations, gentle UI copy), `@` popup scroll-containment, `Esc` stop confirmation dialog, and `ms → s → Xm XXs → Xh XXm XXs` duration formatting; and shipped Apple **Developer ID signed & notarized** `Tedcub-macOS.dmg` alongside automated embedded-resource Zero-PII/secrets verification and hidden raw internal bundle IDs in Settings UI.

- **v0.1.20 — Default Fallback Workspace, Scheduler Badges & Companion App Attribution**: Added a TCC-safe default fallback workspace (`~/Documents/Tedcub` with silent fallback to `~/Tedcub`) with strict per-room auth convergence and KV-cache invariance; added future/today/expired schedule status badges in the Scheduler tab and filtered completed internal `self_check` noise; streamlined General Settings & Plugins copy; and added non-intrusive one-way companion app links with UTM attribution across About, Onboarding, and OSS READMEs.

- **v0.1.19 — Lossless In-Place Auto-Updater & Unified Cross-Platform User Data Isolation**: Permanently decoupled user data from the macOS `.app` bundle across both source-tree and standalone release builds (always targeting `~/Library/Application Support/Tedcub/data` with one-time non-destructive migration); prioritized persistent user `.env` inside `dataDir` so custom environment settings survive app upgrades; added automatic pre-update safety snapshots (retaining the latest 3 copies in `update-backups/`), graceful SQLite `kernel.dispose()` shutdown, and coordinated Node core exit waiting in `TedcubUpdater.swift` so updates only replace the app binary without touching user data; unified Windows fallback `Start-Tedcub-Web.bat` onto `%APPDATA%\Tedcub\data` alongside `Tedcub.exe`.

- **v0.1.18 — Native Windows 10/11 Desktop Shell, Portable Release CI, Pan-Zoom Previews & Contributors**: Integrated native **Windows 10/11 WebView2** desktop shell (`shells/windows/Tedcub.exe`, Win32 Job Object process tree cleanup, `SetThreadExecutionState` sleep guard, and cross-platform CLI path/shim support contributed in PR [#1](https://github.com/hooosberg/tedcub/pull/1) by [@q5146242431](https://github.com/q5146242431)), hardened Windows `.cmd`/`.bat` argument resolution (`resolvePlatformSpawn`), added automated `Tedcub-Windows-x64.zip` GitHub Release CI, added adaptive 1:1 Image/SVG/PDF pan-zoom & pinch-to-zoom previewing (`usePanZoomViewport`), and added a **Contributors** acknowledgements card in **Settings → About**.

- **v0.1.17 — Target-Aware Loop Guard & Multi-Tab Browser Automation Resilience**: Refined `TurnProgressMonitor` to classify interactive browser/GUI actions (`computer`, `browser_batch`, `tab_activate`, GUI inputs) as forward progress, separated `javascript_eval` from passive waits with output-stagnation & target-repetition checks (eliminating false `polling_spin_loop` aborts during multi-tab workflows while still stopping genuine stagnant loops), preserved compact MCP target hints (`tabId`, `action`, `ref`, `selector`, `browser`) in `formatToolDetail` so cross-tab probing gets wider tolerance than same-target repeats, and silenced benign `read_file` `invalid line range` probe misses.

- **v0.1.16 — Structured Tool-Error Diagnostics & AgentLimb Compatibility Alignment**: Refactored `extractToolOutputPreview` (ACP) and `truncatePreview` (CLI) to recursively preserve structured JSON/array error payloads (`content[].text`, `error.message`, `_meta.error`, `rawOutput.isError`) without blank-red-badge truncation; added fallback summary lines for collapsed timelines; aligned static MCP guidance for numeric `ref` inputs and `tabs_context` pre-flight inspection (tested against AgentLimb `v0.9.1`).

- **v0.1.15 — Intent-Aware `[x]` Guardrail Auto-Continue, Loop Breaker, 3h+ `self_check` & `SOP.md v0.3.11`**: Replaced raw substring trail checks with action-intent boundaries (`SopKernel.guardToolCall`) and automatic same-session ACP skip-and-continue (`sopGuardBlocked`); added universal black-box `TurnProgressMonitor` (halts repeated identical errors & zero-progress polling spins, with active-progress grace extensions); raised `self_check` scheduling to 24–48 hops with 0-token local OS PID/log probing; silenced probe-miss noise & internal `output.txt` chips; vendored `SOP.md v0.3.11`.

- **v0.1.14 — Multi-Probe Channel Circuit Breaker, In-Flight Checkpoint Recovery & 6-Layer Architecture Inspector**: Replaced brittle timeout-only failover with an industry-standard staged connectivity probe & circuit-breaker engine (`healthy` / `flaky` / `cooling` / `unavailable`, multi-attempt backoff & half-open verification) plus one-click channel evaluation in Settings; added lightweight SQLite in-flight turn checkpoints (`inflight-recovery`) with instant zero-replay snapshot & thinking-waterfall restoration when switching rooms; refined execution-status classification (eliminating false error banners during connectivity probes/tool self-recovery); aligned the Plugins & Architecture Inspector with Tedcub's 6-layer topology; and unified `@` mention pinned/live-running sorting.

- **v0.1.13 — Adaptive PDF Preview, MCP Diagnostics, Rollover Guard & Loopback Hardening**: Added lazy-loaded `pdfjs-dist` adaptive fit-width PDF previewer for split & fullscreen panes; added multi-alias fault tolerance in `tedcub-memory` MCP (`tedcub_register_asset`, search/SOP tools), `file://` + line-anchor artifact resolution, and full `tool-errors.jsonl` diagnostics filtering; reinforced Turn-1 anti-thrash rollover watermark & suppressed bogus `/compact` hints; refined pinned-room collapse/sorting; and locked local server binding to `127.0.0.1` with localhost-only CORS and expanded secret-path filtering.

- **v0.1.12 — Low-Power Precompiled Core, Native Audio Bridge, About Updater & Smart Group `@` Orchestration**: Precompiled backend into `packages/server/dist/server.mjs` (eliminating resident `tsx` & `esbuild` idle processes, -47.7% core RAM, 0 idle timer wakeups), tightened `agy acp` idle pool (`75s` / `1` daemon + sleep trim), fixed `coreaudiod` sleep locks & WebView background throttling; added macOS native `NSSound` notification bridge + HTTP `206` Range audio streaming + WebAudio stall watchdog; redesigned **About** inline update check with bottom-left Settings badge dot; aligned group-creation member list with chat recency, streamlined lightweight manual groups, unified `@` multi-select (sticky 1-member vs one-shot multi-mention), and upgraded `@all` into 3-way AI-judged coordination (Direct Reply vs `tedcub-review` focused angles + lead report vs `tedcub-squad` Task Map).
- **v0.1.11 — Clean 4-Category Model Taxonomy**: Separated **Ollama CLI** into a dedicated **Offline Local Models** category so small air-gapped local models never hijack online **9Router → ZenGate** auto-fallback routing.
- **v0.1.10 — Modular Per-Room Routing, Per-Room Auth, Prevent Sleep & On-Demand iOS Simulator**: Added per-room **Module + Model** routing, single-page **Models & Context**, pre-enable CLI health checks, global minimum-1-AI rigid guard, default `readonly` + 3-tier composer permission switcher, per-room **Prevent Sleep** auto-reset (`caffeinate -i`), on-demand `ios-simulator` plugin, full 20-model `agy` list (incl. `xhigh`), and reliable refresh-reconnect reply sync.
- **v0.1.9 — Built-in Free Model Aggregator & 1-Click Auto-Bootstrap**: Integrated **9Router** as primary local free aggregator alongside **ZenGate**, pure-CLI lazy start/stop for **Ollama** (zero idle power, retired model filtering, in-composer `ollama pull`), and single-button **Auto-Bootstrap** onboarding.
- **v0.1.7 – v0.1.8 — Dual-Mode Scheduler, Sound System & Workbench Polish**: Added persistent **0-token Notify vs Execute** scheduler (`once`/`interval`/`cron`), CC0 meditation chimes, full CJK Markdown bolding, drag-and-drop local path forwarding, inline compact thumbnails, and custom narrow-pane video controls.
- **v0.1.5 – v0.1.6 — Auto-Restart Core Fingerprint & Built-in Screenshot Skill**: Added `/api/health` stale-core detection with idle auto-restart, zero-PII `app-screenshot-studio` skill, and scoped deletion safety rules.
- **v0.1.1 – v0.1.4 — Black-Box Token Engine, DAG Waves & On-Demand Cross-Chat**: Delivered 60k/90k U-curve rollover, byte-frozen KV cache prefixes (87%–88.4% hit rate), 3-tier lazy tool schemas (-71% initial 17-tool tier; now -83.5% on 20-tool), DAG parallel squad waves, `@group` mentions, and full-width symmetric reading.

</details>

---

## Visual Tour

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/assets/showcase-avatars-sidebar.png" alt="Multi-Agent Crew & Pixel Avatars Sidebar" /><br />
      <sub><strong>1. Colorful Pixel-Art AI Crew</strong> — Spin up reusable partners & multi-agent group chats with DiceBear pixel avatars and clean contact separation.</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/assets/welcome-light-en.png" alt="1-Click Auto-Bootstrap & Free Model Aggregator Setup" /><br />
      <sub><strong>2. 1-Click Auto-Bootstrap & Built-in Free Models</strong> — Auto-scans local CLIs (<code>agy</code>, <code>claude</code>, <code>codex</code>, <code>opencode</code>) and wires <strong>9Router → ZenGate</strong> free models out of the box.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/assets/token-opt-en.png" alt="Tedcub Token Optimization & Model-Aware Sweet Spot View" /><br />
      <sub><strong>3. Token Optimization & Model Sweet-Spot Control</strong> — Auto-matches optimal rollover thresholds per model with live vs-official savings gauges & daily curves.</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/assets/usage-bill-en.png" alt="Tedcub Usage & API Market-Value Billing View" /><br />
      <sub><strong>4. API Market-Value Usage & Provider Breakdown</strong> — Converts raw tokens, KV cache reads, and free/local model runs into transparent official API equivalent value.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/assets/mobile-companion-en.png" alt="Tedcub LAN Mobile Companion & iPhone PWA" /><br />
      <sub><strong>5. LAN Mobile Companion (QR + PWA) & Sleep Guard</strong> — Toggle on to pair iPhone Safari over Wi-Fi/Tailscale with 6-digit code & AC-only auto-sleep protection.</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/assets/dmg-installer.png" alt="Tedcub macOS DMG Installer Window" /><br />
      <sub><strong>6. Clean Notarized macOS Installer</strong> — Apple Developer ID signed & notarized <code>Tedcub.app</code> clearly separated on the silver installer disk.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/assets/welcome-prompt-en.png" alt="Single-Page Models & Maintenance Prompts" /><br />
      <sub><strong>7. Single-Page Modular Control & AI Maintenance</strong> — Toggle channels per category, switch models per room, or copy one prompt for external AI setup/upgrades.</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/assets/windows-desktop-preview.png" alt="Tedcub Native Windows 11 WebView2 Desktop App" /><br />
      <sub><strong>8. Native Windows 10/11 WebView2 Desktop Shell</strong> — Lightweight native <code>Tedcub.exe</code> with pixel-art crew, native titlebar, and zero Electron overhead.</sub>
    </td>
  </tr>
</table>

---

## 10-Second Quick Start (macOS & Windows)

1. **Prerequisite**: **Node.js 22+** (macOS: Homebrew / `nvm` / `volta` / `fnm` / `mise` / `asdf`; Windows: official installer / `winget` / `nvm-windows` / `volta`, plus built-in **Microsoft Edge WebView2 Runtime** on Windows 10/11). Works immediately with built-in free model aggregators — or bring any AI CLI/API you already have (`Antigravity`, `Claude Code`, `Codex`, `OpenCode`, OpenAI-compatible API, or offline `Ollama CLI`).
2. **Install / Launch**:
   - **macOS (Apple Silicon & Intel)**:
     ```bash
     brew install --cask hooosberg/tap/tedcub
     ```
     Or download [**`Tedcub-macOS.dmg`**](https://github.com/hooosberg/tedcub/releases/latest/download/Tedcub-macOS.dmg), open the silver **Tedcub** installer disk, and drag **Tedcub** into **Applications**.
   - **Windows 10/11 (x64)**: Download [**`Tedcub-Windows-x64.zip`**](https://github.com/hooosberg/tedcub/releases/latest/download/Tedcub-Windows-x64.zip), extract it, and double-click **`Tedcub.exe`** (or clone this repo and run `npm install && npm run desktop:windows` to compile from source via built-in .NET `csc.exe` & WebView2 — zero Electron bloat). See [shells/windows/README.md](./shells/windows/README.md) for details.
3. **1-Click Auto-Bootstrap**: Launch Tedcub (one-click **EN / 中文** switching) and click **Auto-Configure & Launch**. Tedcub automatically:
   - Detects signed-in local CLIs (`agy` / `claude` / `codex` / `opencode`) with **zero extra API keys**,
   - Wires the 2-tier free online aggregator fallback (**9Router → ZenGate**) so you can start chatting free right away,
   - Optionally detects local **Ollama CLI** for pure offline/air-gapped rooms without polluting online fallback.
4. **Per-Room Switching & Maintenance**: Switch **Module + Model** and **Read-Only / Ask / Auto** permission tier directly beside the chat composer anytime, or open single-page **Settings → Models & Context** to toggle modules, add custom APIs, or copy one-click AI maintenance prompts.

---

## How Tedcub Connects to SOP.md

```mermaid
flowchart LR
    U["You (Desktop Chat UI)"] <--> TC["Tedcub Desktop OS<br/>Per-Room Routing · Pixel Group Pipelines · Task Mindmap"]
    TC <--> SK["SOP.md Protocol Core<br/>github.com/hooosberg/SOP.md<br/>activate · trails.log · run.yaml"]
    TC <--> PI["Pi Agent Core + Auth Gate<br/>Local SQLite · Segmented Batons · Per-Room Permissions"]
    PI <--> AI["4-Category AI Engine<br/>9Router · ZenGate · agy/claude/codex/opencode · API · Ollama (Offline)"]
```

---

## Engineering Deep Dive: Zero-Compression Chat & KV Cache Optimization

> **No Manual `/compact` · Lossless SQLite Transcripts · Bounded EOQ Rollover**
> Most AI clients either force users to manually run `/compact` or destructively summarize old turns mid-conversation. **Tedcub uses neither.** The user always sees one unbroken conversation saved verbatim in local SQLite — while under the hood, Tedcub cuts 550-tool-call throughput by **48%–57%** (0% ≥200k cliff hits) and recovers **87.0%–88.4%** cross-turn KV-cache hit rate inside segments using four deterministic mechanisms.

### Front-Stage vs. Back-Stage: How Seamless Segmentation Works

```mermaid
flowchart TB
    subgraph Front["Front Stage · What You See (Never Breaks, Zero Lossy Summary)"]
        direction LR
        T1["Turn 1: Inspect code"] --> T8["Turn 8: Run tests"] --> T9["Turn 9: Build UI (Seamless!)"]
    end
    subgraph Back["Back Stage · 1:1 Model Segments (60k Soft / 90k Hard Cutoff)"]
        direction LR
        S1["seg_001 · Sealed at 64.2k<br/>Saved verbatim in SQLite"] -->|"1–3ms Baton + 2-turn tail"| S2["seg_002 · Starts at ~23k<br/>New CLI session + frozen prefix"]
    end
    Front -. "Silent mapping (no manual /compact)" .-> Back
```

### Step-by-Step Visual Breakdown (Markdown Edition)

**Step 1 · Byte-Frozen Prefix + Tail State (`0.0%` → `88.4%` KV Cache Hit)**
Prefix KV Cache requires byte-for-byte identity from Byte 0. Moving dynamic step progress and `room.assets` (which previously grew up to `121` paths / `14k` tokens at Position 0) to `dynamicTurnContext` at the tail keeps the segment prefix `100%` frozen:

```text
Prompt Layout: [ 🔒 Frozen Persona & SOP ] + [ 🔒 Append-Only Chat ] + [ ⚡ Tail State + New Prompt ]
                 └─────────────── 88.4% KV Cache Hit ────────────────┘   └──── Compute ~11.6% ────┘

Uncached Input Tokens (Live ACP):
Before (Dynamic at Byte 0)   ████████████████████  31,416 tok  (0.0% KV hit · 8.30s E2E)
Tedcub Turn 2 (Frozen Head)  ██                     2,941 tok  (87.0% KV hit)
Tedcub Turn 3 (Frozen Head)  █                      2,679 tok  (88.4% KV hit · 2.77s E2E, -67%)
```

**Step 2 · Dual-Track Watermark Normalizer (`98.0%` → `3.9%` False Rollovers)**
Black-box CLIs (`agy`, `claude`, `codex`, `opencode`) report `inputTokens` summed across every internal tool call in a turn, creating fake overflows. Direct APIs report `per-step` occupancy; CLIs declare `turn-cumulative` and normalize by `toolCount + 1`:

```text
Single-Turn Watermark (39 Tool Calls):
Raw CLI Cumulative Report    ████████████████████  171.0k tok  (False overflow -> splits!)
Tedcub ÷ (39 + 1) Normalized ███████                61.5k tok  (True active window)

51-Turn Historical Replay (v0.1.26 False Turn-1 Rollovers):
Before                       ████████████████████  98.0% (50/51 turns)
Tedcub (+ 120k safety cap)   █                      3.9% (2/51 raw · 64.7% warm reuse, ~858k cold tok saved)
```

**Step 3 · The U-Shaped Cost Curve (`60k Soft / 90k Hard` Sweet Spot)**
Based on **3,241 real execution steps** across five multi-step workflows (mean growth `g = 2,139 tokens/step`, cold-start base `21,651` tokens), equivalent cost forms a sharp **U-curve**:

<p align="center">
  <img src="./docs/assets/context-kv-u-curve.png" alt="Tedcub U-Curve Context Cost and Cross-Turn KV Cache Benchmark" width="940" />
</p>

1. **Left wall (`<35k`, rolling over too early)**: Resets cold-start input every turn and drops cross-turn KV Cache reuse to `0%`.
2. **Right wall (never segmenting)**: On a 550-tool-call workload, average context climbs to `161k–225k` (`277k–364k` peak), pushing **32%–60%** of steps into the `>=200k` 2x long-context pricing cliff (`46.77M–57.63M` total tokens).
3. **Sweet spot (`50k–90k`, default `60k soft / 90k hard`)**: Keeps `>=200k` cliff hits at **0%** and cuts 550-tool-call throughput nearly in half:

```text
550-Tool-Call Total Throughput (Production Telemetry):
Unsegmented High (60% >=200k 2x)        ████████████████████  57.63M tokens
Unsegmented Low  (32% >=200k 2x)        ████████████████      46.77M tokens
Tedcub Segmented (~40k pre-fix, 0% 2x)  ████████              24.54M tokens  (-48% to -57%)
```

**Step 4 · `<5 ms` Deterministic Baton & 3-Tier Lazy Tool Profiles (`-83.5%`)**
At rollover, Tedcub extracts modified paths, decisions, and verbatim bilingual user constraints deterministically in `0.35–2 ms` (replacing `2.4–5.3 s` blocking LLM summaries, with optional async polish in the background), while self-managed channels load only the tool schema tier needed:

```text
Post-Turn Rollover Handoff Latency:
Sync LLM Summary (Blocking)       ████████████████████  2,436–5,280 ms (Freezes chat box)
Tedcub Deterministic Baton        ▏                     0.35–2 ms (>99.9% faster, non-blocking)

3-Tier Lazy Tool Schema Footprint (v0.1.26):
chat (3 tools)                    ███                   -83.5% schema overhead
work (13 tools)                   █████████████         Regular coding & file edits
full (20 tools)                   ████████████████████  Full SOP orchestration
```

| Benchmark (Anonymized Aggregate) | Baseline (Before / Unsegmented) | Tedcub Verified (`v0.1.26`) | Measured Delta |
| :--- | :--- | :--- | :--- |
| **550-Tool-Call Throughput** *(observational)* | `46.77M–57.63M` tokens (`32%–60%` >=200k) | `24.54M` tokens (`0%` >=200k, pre-fix ~40k avg) | **-48% to -57%** throughput |
| **51-Turn Historical Replay** | `98.0%` (50/51) false Turn-1 rollover | `3.9%` (2/51) raw / `64.7%` warm reuse | **~858k** cold tokens saved |
| **Live ACP Prefix-Cache Recovery** (`N=3`) | `0.0%` pre-fix bug (`31,416` uncached) | **`87.0%` / `88.4%`** (`2,941` / `2,679` uncached) | **-86.4% to -87.6%** uncached input |
| **Steady-State Latency & Baton Recall** | `8.30s` cold E2E / `2,436–5,280ms` sync | **`2.77s`** warm E2E / **`0.35–2ms`** (20/20 recall) | **-67%** latency, **>99.9%** faster handoff |

### Clean Core Trunk

```
packages/
├── sop-kernel/        # Local SQLite chat store, 60k/90k rollover, scheduler, search & SOP.md kernel
├── harness-auth/      # Per-room & global local tool authorization gate (readonly default)
├── provider-plugins/  # 4-category modular registry (9Router / ZenGate / CLIs / API / Offline Ollama)
├── harness-pi/        # Pi Agent Core runtime, Auto-Bootstrap, fallback router, lazy services & plugins
├── server/            # Local Hono HTTP/SSE server, scheduler runner, SleepGuard & /api/mcp bridge
└── web-chat/          # React + Tailwind + Radix UI bilingual desktop UI, Task Mindmap & plugin host
shells/
├── macos/             # Native Swift WKWebView thin shell, auto-updater & silver-disk DMG packager
└── windows/           # Native WebView2 thin desktop shell (Tedcub.exe) & PowerShell build script
skills/
└── app-screenshot-studio/ # Built-in zero-PII macOS app screenshot & cursor-tutorial skill
vendor/
└── sop-md/            # Vendored SOP.md core protocol (synced from hooosberg/SOP.md)
```

---

## Build From Source

Requires **Node.js 22+**.

```bash
npm install
npm run typecheck
npm run test:clis
npm run build:web

# Start local dev server + web UI
npm run dev

# Build standalone macOS app & branded silver-disk DMG installer
npm run build:macos:app
npm run package:macos:dmg

# Build & launch native Windows WebView2 desktop app, or package portable zip
npm run build:windows:app
npm run desktop:windows
npm run package:windows:zip
```

---

## Related Ecosystem, Contributors & License

- **Joint Technical Report (v3.1)**: [*Procedural Long-Term Memory Meets Bounded Context Economics: Co-Designing `SOP.md` and `Tedcub`*](./paper/SOP_Tedcub_Technical_Report_EN.md) ([Web Edition](https://hooosberg.com/sop/report/?utm_source=tedcub&utm_medium=readme) · [Zenodo DOI: `10.5281/zenodo.25184179`](https://doi.org/10.5281/zenodo.25184179) · [中文版](./paper/SOP_Tedcub_Technical_Report_CN.md) · [Reproducible Benchmarks (`paper/`)](./paper))
- **Core Protocol, Embodied Sibling & Browser Hands**: [**SOP.md**](https://github.com/hooosberg/SOP.md) (workflow contract, `trails.log` pitfall routing, 6-layer anti-poisoning governance & `run.yaml` checkpoints) · [**Tedcub Robot**](https://github.com/hooosberg/tedcub-robot) (real-physics MuJoCo embodied workbench & 3-track benchmark · [Overview](https://hooosberg.com/en/apps/tedcub-robot/?utm_source=tedcub&utm_medium=readme)) · [**AgentLimb**](https://agentlimb.com/?utm_source=tedcub&utm_medium=readme) ([GitHub](https://github.com/hooosberg/AgentLimb), MIT Chrome MCP bridge) · [**Tedcub Site**](https://tedcub.hooosberg.com/?utm_source=tedcub&utm_medium=readme)
- **Companion Projects by Hooosberg**:
  <table>
    <tr>
      <td width="34%" align="center" valign="top">
        <a href="https://github.com/hooosberg/tedcub-robot">
          <img src="https://raw.githubusercontent.com/hooosberg/tedcub-robot/main/docs/assets/tedcub-robot-icon.png" alt="Tedcub Robot" width="60" height="60" />
        </a><br />
        <strong><a href="https://github.com/hooosberg/tedcub-robot">Tedcub Robot</a></strong> · <a href="https://hooosberg.com/en/apps/tedcub-robot/?utm_source=tedcub&utm_medium=readme">Overview</a><br />
        <sub>Real-physics MuJoCo embodied workbench powered by <code>SOP.md</code> (Apache-2.0).</sub>
      </td>
      <td width="33%" align="center" valign="top">
        <a href="https://needlevox.hooosberg.com/?utm_source=tedcub&utm_medium=readme">
          <img src="https://needlevox.hooosberg.com/product-icons/needlevox.png" alt="NeedleVox" width="60" height="60" />
        </a><br />
        <strong><a href="https://needlevox.hooosberg.com/?utm_source=tedcub&utm_medium=readme">NeedleVox</a></strong> · <a href="https://github.com/hooosberg/NeedleVox-App">GitHub</a><br />
        <sub>~4 MB ultra-light offline Mac voice input for Vibe Coding.</sub>
      </td>
      <td width="33%" align="center" valign="top">
        <a href="https://leantake.hooosberg.com/?utm_source=tedcub&utm_medium=readme">
          <img src="https://leantake.hooosberg.com/product-icons/leantake.png" alt="LeanTake" width="60" height="60" />
        </a><br />
        <strong><a href="https://leantake.hooosberg.com/?utm_source=tedcub&utm_medium=readme">LeanTake</a></strong> · <a href="https://github.com/hooosberg/LeanTake-App">GitHub</a><br />
        <sub>4.6 MB zero-export Mac screen recorder &amp; free virtual camera.</sub>
      </td>
    </tr>
  </table>
- **Contributors**: Grateful thanks to [**xin (@q5146242431)**](https://github.com/q5146242431) for contributing the native Windows 10/11 WebView2 desktop shell and cross-platform compatibility ([PR #1](https://github.com/hooosberg/tedcub/pull/1)).
  <p>
    <a href="https://github.com/hooosberg"><img src="https://github.com/hooosberg.png?size=64" width="44" height="44" alt="hooosberg" /></a>
    <a href="https://github.com/q5146242431"><img src="https://github.com/q5146242431.png?size=64" width="44" height="44" alt="xin (@q5146242431)" /></a>
  </p>
- **License**: Released under the [MIT License](./LICENSE).
- **Acknowledgments**: See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for the complete list of open-source libraries and licenses (Pi Agent Core, SOP.md, DiceBear Pixel Art, Hono, React, Radix UI, Tailwind CSS, Lucide, and more).
