import React, { useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Compass,
  Download,
  ExternalLink,
  FileText,
  Globe,
  Hand,
  Heart,
  Loader2,
  RefreshCw,
  ScrollText,
} from "lucide-react";
import { api, type HealthInfo } from "../api";
import { useAppPreferences } from "../preferences";
import { shellBridge, type AppUpdateState, type OsShellInfo } from "../shell-bridge";
import { triggerDevReload } from "../utils/dev-reload";
import { TedcubLogo } from "./TedcubLogo";

const APP_FALLBACK_VERSION = "0.1.36";
const APP_FALLBACK_BUILD = "044";

const CONTRIBUTORS = [
  {
    name: "xin",
    handle: "q5146242431",
    url: "https://github.com/q5146242431",
    avatarUrl: "https://github.com/q5146242431.png?size=96",
    roleZh: "原生 Windows 10/11 WebView2 桌面壳与跨平台兼容（PR #1）",
    roleEn: "Native Windows 10/11 WebView2 desktop shell & cross-platform support (PR #1)",
  },
] as const;

const COMPANION_APPS = [
  {
    id: "needlevox",
    icon: "/product-icons/needlevox.webp",
    nameZh: "轻声说 NeedleVox",
    nameEn: "NeedleVox",
    descZh: "Vibe Coding 极速离线 Mac 语音录入工具",
    descEn: "~4 MB offline Mac voice input for Vibe Coding",
    urlZh: "https://needlevox.hooosberg.com/zh?utm_source=tedcub&utm_medium=about",
    urlEn: "https://needlevox.hooosberg.com/?utm_source=tedcub&utm_medium=about",
    hostLabel: "needlevox.hooosberg.com",
  },
  {
    id: "leantake",
    icon: "/product-icons/leantake.webp",
    nameZh: "恰录 LeanTake",
    nameEn: "LeanTake",
    descZh: "零等待 Mac 轻量录屏与免费虚拟摄像头",
    descEn: "Zero-export Mac screen recorder & virtual camera",
    urlZh: "https://leantake.hooosberg.com/zh?utm_source=tedcub&utm_medium=about",
    urlEn: "https://leantake.hooosberg.com/?utm_source=tedcub&utm_medium=about",
    hostLabel: "leantake.hooosberg.com",
  },
] as const;

const ABOUT_LINKS = {
  website: "https://hooosberg.com/?utm_source=tedcub&utm_medium=about",
  privacy: "https://hooosberg.com/privacy?utm_source=tedcub&utm_medium=about",
  terms: "https://hooosberg.com/terms?utm_source=tedcub&utm_medium=about",
  github: "https://github.com/hooosberg/tedcub",
} as const;

const THIRD_PARTY_NOTICES = [
  { name: "@mariozechner/pi-ai & pi-agent-core", license: "MIT", role: "Agent Runtime Core" },
  { name: "SOP.md Core (sop-md)", license: "MIT", role: "Procedural Memory & Trails Protocol" },
  { name: "@dicebear/core & @dicebear/pixel-art", license: "MIT / CC0-1.0", role: "Deterministic Pixel Avatar Generation" },
  { name: "Hono & @hono/node-server", license: "MIT", role: "Local Core HTTP & SSE Server" },
  { name: "React & React DOM", license: "MIT", role: "UI Runtime" },
  { name: "Radix UI Primitives", license: "MIT", role: "Accessible Dialogs & Menus" },
  { name: "Tailwind CSS", license: "MIT", role: "Utility Styling System" },
  { name: "Lucide Icons", license: "ISC", role: "Vector Iconography" },
  { name: "@dnd-kit/core", license: "MIT", role: "Drag & Drop Interactions" },
  { name: "highlight.js & react-markdown", license: "BSD-3 / MIT", role: "Markdown & Code Highlighting" },
  { name: "docx-preview", license: "MIT", role: "Local Word Document Preview" },
  { name: "SheetJS (xlsx)", license: "Apache-2.0", role: "Local Spreadsheet Preview" },
  { name: "Sonner", license: "MIT", role: "Lightweight Toast Notifications" },
] as const;

export function AboutSettingsPanel({
  health,
  updateState: externalUpdateState,
  onUpdateStateChange,
}: {
  health: HealthInfo | null;
  updateState?: AppUpdateState | null;
  onUpdateStateChange?: (next: AppUpdateState | null) => void;
}) {
  const { language, t } = useAppPreferences();
  const isEn = language === "en";
  const [shellInfo, setShellInfo] = useState<OsShellInfo | null>(null);
  const [showNotices, setShowNotices] = useState(false);
  const [devReloading, setDevReloading] = useState(false);
  const [devReloadError, setDevReloadError] = useState<string | null>(null);
  const [localUpdateState, setLocalUpdateState] = useState<AppUpdateState | null>(
    externalUpdateState ?? null,
  );
  const [showUpToDateHint, setShowUpToDateHint] = useState(false);
  const [showManualError, setShowManualError] = useState(false);
  const upToDateTimerRef = useRef<number | null>(null);

  const updateState = externalUpdateState !== undefined ? externalUpdateState : localUpdateState;

  const commitUpdateState = (next: AppUpdateState | null) => {
    setLocalUpdateState(next);
    onUpdateStateChange?.(next);
  };

  useEffect(() => {
    if (externalUpdateState !== undefined) {
      setLocalUpdateState(externalUpdateState);
    }
  }, [externalUpdateState]);

  useEffect(() => {
    let active = true;
    shellBridge
      .getShellInfo()
      .then((info) => {
        if (active) setShellInfo(info);
      })
      .catch(() => {});
    shellBridge
      .getUpdateState?.()
      .then((st) => {
        if (active && st) commitUpdateState(st);
      })
      .catch(() => {});
    const onUpdateState = (ev: Event) => {
      const detail = (ev as CustomEvent<AppUpdateState>).detail;
      if (detail) commitUpdateState(detail);
    };
    window.addEventListener("tedcub:update-state", onUpdateState);
    return () => {
      active = false;
      window.removeEventListener("tedcub:update-state", onUpdateState);
      if (upToDateTimerRef.current !== null) {
        window.clearTimeout(upToDateTimerRef.current);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Always prefer live core version reported by /api/health so dev mode never displays an older .app wrapper version.
  const resolvedVersion =
    health?.app?.version ||
    (shellInfo?.appVersion && shellInfo.appVersion !== "web" ? shellInfo.appVersion : "") ||
    APP_FALLBACK_VERSION;
  const resolvedBuild =
    health?.app?.build || shellInfo?.appBuild || APP_FALLBACK_BUILD;
  const versionText = `v${resolvedVersion} (${resolvedBuild})`;
  const isDevMode = Boolean(shellInfo?.isDevMode || health?.runtime?.isDevMode);
  const shellMismatchLabel =
    isDevMode && shellInfo?.shellVersion && shellInfo.shellVersion !== resolvedVersion
      ? isEn
        ? `Shell v${shellInfo.shellVersion}`
        : `桌面壳 v${shellInfo.shellVersion}`
      : null;

  const handleDevReload = async () => {
    if (devReloading) return;
    setDevReloading(true);
    setDevReloadError(null);
    try {
      const res = await triggerDevReload();
      if (!res.ok && res.error) {
        setDevReloadError(res.error);
      }
    } catch (err) {
      setDevReloadError((err as Error).message);
    } finally {
      setDevReloading(false);
    }
  };

  const runtimeBadge = shellInfo?.isNativeDesktop
    ? shellInfo.platform === "windows"
      ? "Windows Native"
      : shellInfo.platform === "linux"
        ? "Linux Native"
        : "macOS Native"
    : shellInfo?.platform
      ? `Web (${shellInfo.platform})`
      : "Web";

  const isUpdateBusy =
    updateState?.status === "checking" ||
    updateState?.status === "downloading" ||
    updateState?.status === "verifying" ||
    updateState?.status === "installing";

  const isTransferring =
    updateState?.status === "downloading" ||
    updateState?.status === "verifying" ||
    updateState?.status === "installing";

  const hasAvailableUpdate = updateState?.status === "available" && Boolean(updateState.release);

  const flashUpToDate = () => {
    setShowUpToDateHint(true);
    if (upToDateTimerRef.current !== null) {
      window.clearTimeout(upToDateTimerRef.current);
    }
    upToDateTimerRef.current = window.setTimeout(() => {
      setShowUpToDateHint(false);
      upToDateTimerRef.current = null;
    }, 3500);
  };

  const handleCheckUpdates = async () => {
    if (isUpdateBusy) return;
    setShowUpToDateHint(false);
    setShowManualError(false);
    commitUpdateState({
      status: "checking",
      currentVersion: updateState?.currentVersion || resolvedVersion,
      currentBuild: updateState?.currentBuild || Number(resolvedBuild) || 1,
      progress: 0,
      message: isEn ? "Checking for updates…" : "正在检查更新…",
    });

    let next: AppUpdateState | null = null;
    if (shellInfo?.isNativeDesktop && shellBridge.checkForUpdates) {
      next = await shellBridge.checkForUpdates();
    } else {
      try {
        next = await api.checkAppUpdate(isEn ? "en" : "zh-CN");
      } catch (err) {
        next = {
          status: "error",
          currentVersion: resolvedVersion,
          currentBuild: Number(resolvedBuild) || 1,
          progress: 0,
          message: isEn
            ? `Failed to check updates: ${(err as Error).message}`
            : `检查更新失败：${(err as Error).message}`,
        };
      }
    }

    if (next) {
      commitUpdateState(next);
      if (next.status === "up_to_date") {
        flashUpToDate();
      } else if (next.status === "error") {
        setShowManualError(true);
      }
    }
  };

  const handleInstallUpdate = async () => {
    if (isUpdateBusy) return;
    setShowManualError(false);
    if (shellInfo?.isNativeDesktop && shellBridge.installUpdate) {
      const next = await shellBridge.installUpdate();
      if (next) {
        commitUpdateState(next);
        if (next.status === "error") setShowManualError(true);
      }
      return;
    }
    const targetUrl = updateState?.release?.releasePageUrl || updateState?.release?.downloadUrl;
    if (targetUrl) {
      window.open(targetUrl, "_blank", "noopener,noreferrer");
    }
  };

  const externalRows = [
    { label: t("about.link.website"), href: ABOUT_LINKS.website, icon: Globe },
    { label: t("about.link.privacy"), href: ABOUT_LINKS.privacy, icon: Hand },
    { label: t("about.link.terms"), href: ABOUT_LINKS.terms, icon: FileText },
    { label: t("about.link.github"), href: ABOUT_LINKS.github, icon: Code2 },
  ];

  const metaParts = [
    health?.sopCore?.version
      ? `${t("about.sopCoreLabel")} v${health.sopCore.version}`
      : null,
    runtimeBadge,
    "MIT",
  ].filter(Boolean);

  return (
    <div className="space-y-4 p-5 md:p-6">
      {/* Minimalist App Identity Hero + Inline Update Control */}
      <section className="rounded-2xl border border-slate-200/80 bg-slate-50/60 px-5 py-4">
        <div className="flex flex-col items-center justify-between gap-4 text-center sm:flex-row sm:text-left">
          <div className="flex min-w-0 flex-col items-center gap-3.5 sm:flex-row sm:items-center">
            <div className="shrink-0 overflow-hidden rounded-xl shadow-sm ring-1 ring-slate-900/10">
              <TedcubLogo className="h-12 w-12" title="Tedcub" />
            </div>

            <div className="min-w-0">
              <div className="flex flex-wrap items-center justify-center gap-2 sm:justify-start">
                <h3 className="text-[17px] font-bold tracking-tight text-slate-900">
                  Tedcub
                </h3>
                <span className="rounded-full border border-slate-200/80 bg-white px-2 py-0.5 font-mono text-[11px] font-medium text-slate-600">
                  {versionText}
                </span>
                {isDevMode && (
                  <span
                    title={shellMismatchLabel || (isEn ? "Connected to local source tree" : "开发联调版：直连本地源码")}
                    className="rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 font-mono text-[10.5px] font-medium text-sky-700"
                  >
                    {shellMismatchLabel ? `Dev · ${shellMismatchLabel}` : "Dev"}
                  </span>
                )}
              </div>
              <p className="mt-1 text-[12.5px] leading-snug text-slate-600">
                {t("about.tagline")}
              </p>
              <p className="mt-1 font-mono text-[11px] text-slate-400">
                {metaParts.join(" · ")}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center justify-center gap-2">
            {isDevMode && (
              <button
                type="button"
                disabled={devReloading}
                onClick={() => void handleDevReload()}
                title={
                  isEn
                    ? "Check backend changes, restart core when idle, and reload UI (Cmd+R)"
                    : "热检后端更新（空闲时自动平滑重启）并重载界面（⌘R）"
                }
                className="inline-flex items-center gap-1.5 rounded-full border border-sky-200 bg-sky-50 px-3 py-1.5 text-[12px] font-medium text-sky-700 transition hover:bg-sky-100 disabled:opacity-60"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${devReloading ? "animate-spin" : ""}`} />
                <span>
                  {devReloading
                    ? isEn
                      ? "Reloading…"
                      : "重载中…"
                    : health?.runtime?.backendStale
                      ? isEn
                        ? "Reload Core & UI"
                        : "刷新生效"
                      : isEn
                        ? "Dev Reload"
                        : "点刷新"}
                </span>
              </button>
            )}
            {isTransferring ? (
              <div className="flex items-center gap-1.5 rounded-full border border-slate-200/80 bg-white px-3 py-1.5 text-[12px] font-medium text-slate-700">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-slate-500" />
                <span>{updateState?.message || (isEn ? "Updating…" : "正在更新…")}</span>
              </div>
            ) : hasAvailableUpdate && updateState?.release ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleInstallUpdate()}
                  className="inline-flex items-center gap-1.5 rounded-full bg-slate-900 px-3.5 py-1.5 text-[12px] font-medium text-white shadow-sm transition hover:bg-slate-800"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>
                    {shellInfo?.isNativeDesktop
                      ? isEn
                        ? `Update to v${updateState.release.version}`
                        : `更新至 v${updateState.release.version}`
                      : isEn
                        ? `Download v${updateState.release.version}`
                        : `下载 v${updateState.release.version}`}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleCheckUpdates()}
                  title={isEn ? "Re-check for updates" : "重新检查更新"}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-full border border-slate-200/90 bg-white text-slate-500 transition hover:bg-slate-100 hover:text-slate-700"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={isUpdateBusy}
                onClick={() => void handleCheckUpdates()}
                className="inline-flex items-center gap-1.5 rounded-full border border-slate-200/90 bg-white px-3.5 py-1.5 text-[12px] font-medium text-slate-700 shadow-[0_1px_2px_rgba(15,23,42,0.04)] transition hover:bg-slate-100/80 hover:text-slate-900 disabled:opacity-60"
              >
                {updateState?.status === "checking" ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-slate-500" />
                    <span>{isEn ? "Checking…" : "正在检查…"}</span>
                  </>
                ) : showUpToDateHint ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-600" />
                    <span className="text-emerald-700">
                      {isEn ? "Up to date" : "已是最新版本"}
                    </span>
                  </>
                ) : (
                  <>
                    <RefreshCw className="h-3.5 w-3.5 text-slate-500" />
                    <span>{isEn ? "Check for Updates" : "检查更新"}</span>
                  </>
                )}
              </button>
            )}
          </div>
        </div>

        {devReloadError && (
          <p className="mt-2.5 text-center text-[11px] text-amber-700 sm:text-left">
            {devReloadError}
          </p>
        )}

        {/* Expandable Update Progress / Release Notes / Error */}
        {isTransferring && (
          <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-slate-200/80">
            <div
              className="h-full rounded-full bg-slate-900 transition-all duration-200"
              style={{
                width: `${Math.max(5, Math.round((updateState?.progress || 0) * 100))}%`,
              }}
            />
          </div>
        )}

        {!isTransferring && hasAvailableUpdate && updateState?.release && (
          <div className="mt-3 rounded-xl border border-slate-200/80 bg-white px-3.5 py-2.5 text-left text-[11.5px] leading-relaxed text-slate-600">
            <div className="flex items-center justify-between gap-2 font-medium text-slate-800">
              <span>
                {isEn ? "New version available:" : "发现新版本："}v{updateState.release.version} ({updateState.release.build})
              </span>
              {updateState.release.sizeBytes ? (
                <span className="font-mono text-[11px] text-slate-400">
                  {(updateState.release.sizeBytes / 1_000_000).toFixed(1)} MB
                </span>
              ) : null}
            </div>
            {updateState.release.notes && (
              <p className="mt-1 whitespace-pre-line text-slate-600">
                {updateState.release.notes}
              </p>
            )}
          </div>
        )}

        {!isTransferring &&
          !hasAvailableUpdate &&
          showManualError &&
          updateState?.status === "error" &&
          updateState.message && (
            <p className="mt-2.5 text-center text-[11px] text-rose-600 sm:text-left">
              {updateState.message}
            </p>
          )}
      </section>

      {/* Related Products (Above the Fold) */}
      <section className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white">
        <div className="flex items-center gap-1.5 border-b border-slate-100 px-4 py-2.5 text-[12px] font-semibold text-slate-900">
          <Compass className="h-3.5 w-3.5 text-sky-600" />
          <span>{t("about.section.companionApps")}</span>
        </div>
        <div className="px-4 py-3">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {COMPANION_APPS.map((app) => {
              const name = isEn ? app.nameEn : app.nameZh;
              const desc = isEn ? app.descEn : app.descZh;
              const href = isEn ? app.urlEn : app.urlZh;
              return (
                <a
                  key={app.id}
                  href={href}
                  target="_blank"
                  rel="noreferrer"
                  className="group flex items-center justify-between gap-3 rounded-xl border border-slate-200/80 bg-slate-50/70 px-3 py-2.5 transition hover:border-slate-300 hover:bg-slate-100/70"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <img
                      src={app.icon}
                      alt={name}
                      loading="lazy"
                      className="h-9 w-9 shrink-0 rounded-xl object-cover shadow-xs ring-1 ring-slate-900/10"
                    />
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-[12.5px] font-semibold text-slate-900">
                          {name}
                        </span>
                        <span className="truncate font-mono text-[10.5px] text-slate-400">
                          {app.hostLabel}
                        </span>
                      </div>
                      <p className="mt-0.5 line-clamp-2 text-[11.5px] leading-snug text-slate-500">
                        {desc}
                      </p>
                    </div>
                  </div>
                  <ExternalLink className="h-3.5 w-3.5 shrink-0 text-slate-400 transition group-hover:text-slate-600" />
                </a>
              );
            })}
          </div>
        </div>

        {devReloadError && (
          <p className="mt-2.5 text-center text-[11px] text-amber-700 sm:text-left">
            {devReloadError}
          </p>
        )}
      </section>

      {/* Links & Third-Party Notices */}
      <section className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white">
        <div className="border-b border-slate-100 px-4 py-2.5 text-[12px] font-semibold text-slate-900">
          {t("about.section.links")}
        </div>
        <div className="grid grid-cols-1 divide-y divide-slate-100 sm:grid-cols-2 sm:divide-y-0">
          {externalRows.map((row, idx) => {
            const Icon = row.icon;
            return (
              <a
                key={row.label}
                href={row.href}
                target="_blank"
                rel="noreferrer"
                className={`flex items-center justify-between px-4 py-2.5 text-[12.5px] text-slate-700 transition hover:bg-slate-50 ${
                  idx < 2 ? "sm:border-b sm:border-slate-100" : ""
                } ${idx % 2 === 0 ? "sm:border-r sm:border-slate-100" : ""}`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className="h-4 w-4 text-slate-400" />
                  <span>{row.label}</span>
                </span>
                <ExternalLink className="h-3.5 w-3.5 text-slate-400" />
              </a>
            );
          })}
        </div>

        <div className="border-t border-slate-100">
          <button
            type="button"
            onClick={() => setShowNotices((v) => !v)}
            className="flex w-full items-center justify-between px-4 py-2.5 text-left text-[12.5px] text-slate-700 transition hover:bg-slate-50"
          >
            <span className="flex items-center gap-2.5">
              <ScrollText className="h-4 w-4 text-slate-400" />
              <span>{t("about.link.thirdParty")}</span>
            </span>
            {showNotices ? (
              <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
            )}
          </button>
          {showNotices && (
            <div className="border-t border-slate-100 bg-slate-50/70 px-4 py-3">
              <p className="mb-2 text-[11px] text-slate-500">{t("about.thirdParty.intro")}</p>
              <div className="space-y-1.5">
                {THIRD_PARTY_NOTICES.map((item) => (
                  <div
                    key={item.name}
                    className="flex items-center justify-between gap-2 rounded-lg border border-slate-200/70 bg-white px-2.5 py-1.5 text-[11.5px]"
                  >
                    <div className="min-w-0">
                      <span className="font-medium text-slate-800">{item.name}</span>
                      <span className="ml-2 text-slate-400">{item.role}</span>
                    </div>
                    <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-500">
                      {item.license}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>

      {/* GitHub Contributors (Bottom) */}
      <section className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white">
        <div className="flex items-center gap-1.5 border-b border-slate-100 px-4 py-2.5 text-[12px] font-semibold text-slate-900">
          <Heart className="h-3.5 w-3.5 text-rose-500" />
          <span>{t("about.section.contributors")}</span>
        </div>
        <div className="px-4 py-3">
          <div className="space-y-2">
            {CONTRIBUTORS.map((contributor) => (
              <a
                key={contributor.handle}
                href={contributor.url}
                target="_blank"
                rel="noreferrer"
                className="flex items-center justify-between gap-3 rounded-xl border border-slate-200/80 bg-slate-50/70 px-3.5 py-2.5 transition hover:border-slate-300 hover:bg-slate-100/70"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div className="relative flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-full bg-slate-200 text-[12px] font-semibold text-slate-600 ring-1 ring-slate-200/90">
                    <span>{contributor.name.slice(0, 1).toUpperCase()}</span>
                    <img
                      src={contributor.avatarUrl}
                      alt={contributor.name}
                      loading="lazy"
                      onError={(e) => {
                        e.currentTarget.style.display = "none";
                      }}
                      className="absolute inset-0 h-full w-full object-cover"
                    />
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5 text-[12.5px]">
                      <span className="font-semibold text-slate-900">{contributor.name}</span>
                      <span className="rounded bg-white px-1.5 py-0.5 font-mono text-[11px] text-slate-600 ring-1 ring-slate-200/80">
                        @{contributor.handle}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[11.5px] leading-relaxed text-slate-500">
                      {isEn ? contributor.roleEn : contributor.roleZh}
                    </p>
                  </div>
                </div>
                <ExternalLink className="h-3.5 w-3.5 shrink-0 text-slate-400" />
              </a>
            ))}
          </div>
        </div>

        {devReloadError && (
          <p className="mt-2.5 text-center text-[11px] text-amber-700 sm:text-left">
            {devReloadError}
          </p>
        )}
      </section>

      {/* Copyright */}
      <div className="pt-0.5 text-center">
        <p className="font-mono text-[11px] text-slate-400">{t("about.copyright")}</p>
      </div>
    </div>
  );
}
