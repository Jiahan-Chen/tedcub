import React, { useEffect, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as Tabs from "@radix-ui/react-tabs";
import {
  AlertTriangle,
  CheckCircle2,
  CloudDownload,
  FolderSync,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  api,
  type HealthInfo,
  type SopActivationSummary,
  type SopGraphValidationResult,
  type SopHubSnapshot,
  type SopUpstreamUpdateCheck,
  type ToolErrorLogEntry,
  type TrailEntry,
  type TrailSign,
  type TurnTrace,
  type VirtualRoom,
} from "../api";
import { MacOsPermissionsSection } from "./MacOsPermissionsSection";
import { useAppPreferences } from "../preferences";

export function SopInspectorDrawer({
  open,
  tab,
  onTabChange,
  onClose,
  room,
  health,
  hub,
  trails,
  traces,
  onRefreshAll,
  onForceRollover,
  onClearTraces,
  onTrailAdded,
  onSynced,
  embedded = false,
}: {
  open: boolean;
  tab: "sop" | "hub" | "trails" | "diag";
  onTabChange: (t: "sop" | "hub" | "trails" | "diag") => void;
  onClose: () => void;
  room: VirtualRoom | null;
  health: HealthInfo | null;
  hub: SopHubSnapshot | null;
  trails: TrailEntry[];
  traces: TurnTrace[];
  onRefreshAll: () => Promise<void>;
  onForceRollover: () => Promise<void>;
  onClearTraces: () => Promise<void>;
  onTrailAdded: (trails: TrailEntry[]) => void;
  onSynced: (msg: string, ok: boolean) => void;
  embedded?: boolean;
}) {
  const { language } = useAppPreferences();
  const isZh = language !== "en";
  const [syncing, setSyncing] = useState<"local" | "upstream" | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateCheck, setUpdateCheck] = useState<SopUpstreamUpdateCheck | null>(null);
  const [validatingGraph, setValidatingGraph] = useState(false);
  const [graphValidation, setGraphValidation] = useState<SopGraphValidationResult | null>(null);
  const [probeQuery, setProbeQuery] = useState("");
  const [probeResult, setProbeResult] = useState<SopActivationSummary | null>(null);
  const [probing, setProbing] = useState(false);

  // Append trail form
  const [trailSign, setTrailSign] = useState<TrailSign>("+");
  const [trailTarget, setTrailTarget] = useState("");
  const [trailNote, setTrailNote] = useState("");
  const [trailUntil, setTrailUntil] = useState("");
  const [trailTargetHub, setTrailTargetHub] = useState(false);
  const [submittingTrail, setSubmittingTrail] = useState(false);
  const [refreshingCore, setRefreshingCore] = useState(false);
  const [inlineNotice, setInlineNotice] = useState<string | null>(null);
  const [confirmClearTraces, setConfirmClearTraces] = useState(false);
  const [clearingTraces, setClearingTraces] = useState(false);
  const [toolErrors, setToolErrors] = useState<ToolErrorLogEntry[]>([]);
  const [diagOnlyErrors, setDiagOnlyErrors] = useState(false);

  useEffect(() => {
    setInlineNotice(null);
  }, [tab, open]);

  useEffect(() => {
    if (!open || tab !== "diag") return;
    let cancelled = false;
    void api
      .listTraces()
      .then((res) => {
        if (!cancelled) {
          setToolErrors(Array.isArray(res.toolErrors) ? res.toolErrors : []);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, tab, traces.length]);

  if (!open) return null;

  const activeSegment = room?.segments.find((s) => s.segmentId === room.activeSegmentId);
  const softLimit = health?.kernelConfig.rolloverSoftTokenLimit ?? 60000;
  const segTokens = activeSegment?.estimatedTokens ?? 0;
  const meterPercent = Math.min(100, Math.round((segTokens / Math.max(1, softLimit)) * 100));
  const latestRoomTrace = room
    ? traces.find((tr) => tr.roomId === room.id && tr.segmentId === room.activeSegmentId) ||
      traces.find((tr) => tr.roomId === room.id)
    : undefined;

  const handleSync = async (source: "local" | "upstream") => {
    setSyncing(source);
    setInlineNotice(null);
    try {
      const res = await api.syncSopCore(source);
      await onRefreshAll();
      setUpdateCheck(null);
      if (!res.ok && res.message) {
        setInlineNotice(res.message);
      }
      onSynced(res.message, res.ok);
    } catch (err) {
      const msg = (err as Error).message || "同步失败";
      setInlineNotice(msg);
      onSynced(msg, false);
    } finally {
      setSyncing(null);
    }
  };

  const handleCheckUpdate = async () => {
    setCheckingUpdate(true);
    setInlineNotice(null);
    try {
      const res = await api.checkSopUpdate();
      setUpdateCheck(res);
      if (!res.ok && res.error) {
        setInlineNotice(res.error);
      }
    } catch (err) {
      setInlineNotice((err as Error).message || "检查上游更新失败");
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleValidateGraph = async () => {
    setValidatingGraph(true);
    setInlineNotice(null);
    try {
      const res = await api.validateSopGraph();
      setGraphValidation(res);
    } catch (err) {
      setInlineNotice((err as Error).message || "图谱校验失败");
    } finally {
      setValidatingGraph(false);
    }
  };

  const handleProbe = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!probeQuery.trim()) return;
    setProbing(true);
    setInlineNotice(null);
    try {
      const res = await api.testSopActivate(probeQuery.trim());
      setProbeResult(res.summary);
    } catch (err) {
      const msg = `稀疏激活探测失败：${(err as Error).message}`;
      setInlineNotice(msg);
      onSynced(msg, false);
    } finally {
      setProbing(false);
    }
  };

  const handleAppendTrail = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!trailTarget.trim() || !trailNote.trim()) return;
    setSubmittingTrail(true);
    setInlineNotice(null);
    try {
      const res = await api.appendTrail({
        sign: trailSign,
        target: trailTarget.trim(),
        note: trailNote.trim(),
        until: trailSign === "~" && trailUntil.trim() ? trailUntil.trim() : undefined,
        targetHub: Boolean(hub?.connected && trailTargetHub),
      });
      onTrailAdded(res.trails);
      setTrailTarget("");
      setTrailNote("");
      setTrailUntil("");
    } catch (err) {
      const msg = `写入痕量失败：${(err as Error).message}`;
      setInlineNotice(msg);
      onSynced(msg, false);
    } finally {
      setSubmittingTrail(false);
    }
  };

  const signBadgeClass = (sign: TrailSign) => {
    if (sign === "x") return "bg-rose-100 text-rose-700";
    if (sign === "~") return "bg-amber-100 text-amber-800";
    if (sign === "-") return "bg-orange-100 text-orange-700";
    if (sign === "!") return "bg-violet-100 text-violet-700";
    return "bg-emerald-100 text-emerald-700";
  };

  const tabsContent = (
        <Tabs.Root
          value={tab}
          onValueChange={(v) => onTabChange(v as "sop" | "hub" | "trails" | "diag")}
          className="flex min-h-0 flex-1 flex-col"
        >
          <Tabs.List
            className={
              embedded
                ? "hidden"
                : "grid grid-cols-4 border-b border-slate-100 px-2 pt-1 text-xs"
            }
          >
            <Tabs.Trigger
              value="sop"
              className="border-b-2 border-transparent py-2.5 font-medium text-slate-500 transition data-[state=active]:border-slate-900 data-[state=active]:text-slate-900"
            >
              状态
            </Tabs.Trigger>
            <Tabs.Trigger
              value="hub"
              className="border-b-2 border-transparent py-2.5 font-medium text-slate-500 transition data-[state=active]:border-slate-900 data-[state=active]:text-slate-900"
            >
              内核 ({hub?.nodes.length ?? 0})
            </Tabs.Trigger>
            <Tabs.Trigger
              value="trails"
              className="border-b-2 border-transparent py-2.5 font-medium text-slate-500 transition data-[state=active]:border-slate-900 data-[state=active]:text-slate-900"
            >
              痕量 ({trails.length})
            </Tabs.Trigger>
            <Tabs.Trigger
              value="diag"
              className="border-b-2 border-transparent py-2.5 font-medium text-slate-500 transition data-[state=active]:border-slate-900 data-[state=active]:text-slate-900"
            >
              诊断 ({traces.length})
            </Tabs.Trigger>
          </Tabs.List>

          {inlineNotice && (
            <div
              role="status"
              className="mx-4 mt-3 rounded-lg bg-slate-100/85 px-3 py-1.5 text-[11.5px] leading-relaxed text-slate-500"
            >
              {inlineNotice}
            </div>
          )}

          {/* Tab 1: Room SOP State */}
          <Tabs.Content value="sop" className="flex-1 space-y-4 overflow-y-auto p-4 text-xs">
            {!room ? (
              <div className="py-12 text-center text-slate-400">当前处于空白草稿态</div>
            ) : (
              <>
                <div className="space-y-2 rounded-xl border border-slate-200/80 bg-slate-50/70 p-3">
                  <div className="text-[11px] font-medium text-slate-400">当前目标</div>
                  <div className="text-slate-800">{room.runState.goal || "自然对话推进"}</div>
                  <div className="pt-1 text-[11px] font-medium text-slate-400">最近决策 / 激活 SOP</div>
                  <div className="text-slate-800">
                    {room.runState.lastDecision || room.runState.activeSopName || "暂无"}
                  </div>
                </div>

                <div className="space-y-2.5 rounded-xl border border-slate-200/80 bg-white p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-slate-700">
                      切段估算计数 · {room.activeSegmentId}
                    </span>
                    <span className="font-mono text-[11px] tabular-nums text-slate-500">
                      ~{segTokens.toLocaleString()} / {softLimit.toLocaleString()} tok
                    </span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-slate-100">
                    <div
                      className="h-full rounded-full bg-slate-900 transition-[width] duration-200"
                      style={{ width: `${meterPercent}%` }}
                    />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px] text-slate-500">
                    <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10.5px]">
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-600">
                        {room.segmentCount ?? room.segments.length} 段
                      </span>
                      {activeSegment?.cliSessionId && (
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-600">
                          CLI {activeSegment.cliSessionId.slice(0, 8)}
                        </span>
                      )}
                      {latestRoomTrace &&
                        (latestRoomTrace.contextStats.inputTokens > 0 ||
                          latestRoomTrace.contextStats.outputTokens > 0) && (
                          <span className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-600">
                            末轮 in:{latestRoomTrace.contextStats.inputTokens.toLocaleString()}
                            {latestRoomTrace.contextStats.cacheReadTokens
                              ? ` cache:${latestRoomTrace.contextStats.cacheReadTokens.toLocaleString()}`
                              : ""}
                            {" "}out:{latestRoomTrace.contextStats.outputTokens.toLocaleString()}
                          </span>
                        )}
                    </div>
                    <button
                      type="button"
                      onClick={async () => {
                        setInlineNotice(null);
                        try {
                          await onForceRollover();
                        } catch (err) {
                          setInlineNotice((err as Error).message || "切段失败");
                        }
                      }}
                      className="inline-flex items-center gap-1 rounded-lg bg-slate-100 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-200"
                    >
                      <RefreshCw className="h-3 w-3" />
                      立即切段
                    </button>
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="text-[11px] font-medium text-slate-400">关联逻辑资产</div>
                  {room.assets.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-slate-200 p-3 text-slate-400">
                      暂无
                    </div>
                  ) : (
                    room.assets.map((a) => (
                      <div
                        key={a.id}
                        className="rounded-xl border border-slate-200/80 bg-white px-3 py-2"
                      >
                        <div className="font-medium text-slate-800">{a.label}</div>
                        <div className="truncate font-mono text-[11px] text-slate-400">
                          {a.location}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </>
            )}
          </Tabs.Content>

          {/* Tab 2: Upstream SOP.md Core Sync & Hub */}
          <Tabs.Content value="hub" className="flex-1 space-y-4 overflow-y-auto p-4 text-xs">
            {/* Upstream Core Card */}
            <div className="space-y-2.5 rounded-xl border border-slate-200/90 bg-slate-50/80 p-3">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-slate-900">上游 SOP.md 内核</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={refreshingCore}
                    onClick={async () => {
                      setRefreshingCore(true);
                      setInlineNotice(null);
                      try {
                        await onRefreshAll();
                      } catch (err) {
                        setInlineNotice(`刷新失败：${(err as Error).message}`);
                      } finally {
                        setRefreshingCore(false);
                      }
                    }}
                    title="刷新内核与热监听状态"
                    className="rounded-md p-1 text-slate-400 transition hover:bg-slate-200/70 hover:text-slate-700"
                  >
                    <RefreshCw className={`h-3 w-3 ${refreshingCore ? "animate-spin" : ""}`} />
                  </button>
                  <span
                    className={`rounded-full px-2 py-0.5 font-mono text-[10.5px] font-medium ${
                      health?.sopCore.available
                        ? "bg-emerald-100 text-emerald-700"
                        : "bg-amber-100 text-amber-800"
                    }`}
                  >
                    {health?.sopCore.available ? `v${health.sopCore.version}` : "Fallback"}
                  </span>
                </div>
              </div>
              <div className="space-y-1 text-[11.5px] text-slate-600">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span>运行模式：</span>
                  <strong className="text-slate-900">
                    {health?.sopCore.mode === "local-dev"
                      ? "本地并行开发热同步"
                      : health?.sopCore.mode === "vendored"
                        ? "内置同步镜像"
                        : health?.sopCore.mode || "-"}
                  </strong>
                  {health?.sopCore.watching && (
                    <span className="rounded bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-700 ring-1 ring-blue-200/70">
                      热监听{health.sopCore.hotReloadCount ? ` · 已刷新 ${health.sopCore.hotReloadCount} 次` : ""}
                    </span>
                  )}
                </div>
                {health?.sopCore.commitSha && (
                  <div className="font-mono text-[11px] text-slate-500">
                    当前 Commit: {health.sopCore.commitSha}
                    {health.sopCore.localDirty ? " (含未提交修改)" : ""}
                    {health.sopCore.vendorCommitSha &&
                    health.sopCore.vendorCommitSha !== health.sopCore.commitSha
                      ? ` · 镜像: ${health.sopCore.vendorCommitSha}`
                      : ""}
                  </div>
                )}
                {health?.sopCore.driftDetected && (
                  <div className="rounded-lg bg-amber-50 px-2 py-1 text-[11px] text-amber-800 ring-1 ring-amber-200/70">
                    本地内核有未同步变动
                  </div>
                )}
              </div>
              <div className="flex gap-2 pt-1">
                <button
                  type="button"
                  disabled={syncing !== null || !health?.sopCore.localDevConfigured}
                  onClick={() => handleSync("local")}
                  title="从本地 SOP_CORE_DIR 同步最新 sop_md/core 到镜像"
                  className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11.5px] font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-45"
                >
                  <FolderSync className={`h-3.5 w-3.5 ${syncing === "local" ? "animate-spin" : ""}`} />
                  <span>同步本地内核</span>
                </button>
                <button
                  type="button"
                  disabled={syncing !== null}
                  onClick={() => handleSync("upstream")}
                  title="从 GitHub 上游 hooosberg/SOP.md 一键拉取最新内核"
                  className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-2.5 py-1.5 text-[11.5px] font-medium text-white transition hover:bg-slate-800 disabled:opacity-45"
                >
                  <CloudDownload className={`h-3.5 w-3.5 ${syncing === "upstream" ? "animate-pulse" : ""}`} />
                  <span>同步 GitHub 上游</span>
                </button>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={checkingUpdate || syncing !== null}
                  onClick={handleCheckUpdate}
                  title="仅检查 GitHub hooosberg/SOP.md 是否有新提交（不改动本地文件）"
                  className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-600 transition hover:bg-slate-100 disabled:opacity-45"
                >
                  <RefreshCw className={`h-3 w-3 ${checkingUpdate ? "animate-spin" : ""}`} />
                  <span>检查上游更新</span>
                </button>
                <button
                  type="button"
                  disabled={validatingGraph}
                  onClick={handleValidateGraph}
                  title="调用 sop-md validate-graph 检查 SOP 中枢契约、run.yaml 与 trails.log"
                  className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-600 transition hover:bg-slate-100 disabled:opacity-45"
                >
                  <ShieldCheck className={`h-3 w-3 ${validatingGraph ? "animate-pulse" : ""}`} />
                  <span>校验图谱健康度</span>
                </button>
              </div>
              {updateCheck && (
                <div
                  className={`rounded-lg px-2.5 py-1.5 text-[11px] ${
                    updateCheck.updateAvailable
                      ? "bg-amber-50 text-amber-800 ring-1 ring-amber-200/80"
                      : "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200/80"
                  }`}
                >
                  {updateCheck.updateAvailable
                    ? `上游新提交 ${updateCheck.remoteCommitSha}（镜像 ${updateCheck.vendorCommitSha || "-"}）`
                    : `已最新（${updateCheck.remoteCommitSha || updateCheck.vendorCommitSha || "-"}）`}
                </div>
              )}
              {graphValidation && (
                <div
                  className={`space-y-1 rounded-lg p-2.5 text-[11px] ${
                    graphValidation.ok
                      ? "bg-emerald-50 text-emerald-800 ring-1 ring-emerald-200/70"
                      : "bg-amber-50 text-amber-900 ring-1 ring-amber-200/70"
                  }`}
                >
                  <div className="flex items-center gap-1.5 font-medium">
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                    <span>
                      {graphValidation.ok
                        ? `图谱校验通过（${graphValidation.counts?.masters ?? 0} 主流程 · ${graphValidation.counts?.registeredNodes ?? 0} 节点 · ${graphValidation.durationMs}ms）`
                        : `图谱发现 ${graphValidation.errors.length} 项契约问题 / ${graphValidation.warnings.length} 项提醒（${graphValidation.durationMs}ms）`}
                    </span>
                  </div>
                  {graphValidation.errors.slice(0, 4).map((e, i) => (
                    <div key={i} className="font-mono text-[10.5px] leading-snug text-rose-700">
                      • {e}
                    </div>
                  ))}
                  {graphValidation.warnings.slice(0, 3).map((w, i) => (
                    <div key={i} className="font-mono text-[10.5px] leading-snug text-amber-700">
                      • {w}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Live cmd_activate probe */}
            <div className="space-y-2 rounded-xl border border-slate-200/80 bg-white p-3">
              <div className="font-medium text-slate-700">测试稀疏激活 (`cmd_activate`)</div>
              <form onSubmit={handleProbe} className="flex gap-1.5">
                <input
                  value={probeQuery}
                  onChange={(e) => setProbeQuery(e.target.value)}
                  placeholder="输入意图，如：苹果上架 / 多平台分发"
                  className="flex-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs outline-none focus:border-blue-500"
                />
                <button
                  type="submit"
                  disabled={probing || !probeQuery.trim()}
                  className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1.5 text-xs text-white hover:bg-slate-800 disabled:opacity-40"
                >
                  <Search className="h-3.5 w-3.5" />
                </button>
              </form>
              {probeResult && (
                <div className="rounded-lg bg-slate-50 p-2.5 text-[11.5px] leading-relaxed text-slate-600">
                  {probeResult.mode === "matched" ? (
                    <>
                      <div className="font-semibold text-emerald-700">
                        ✓ 命中 {probeResult.matchedMasterId} (score {probeResult.matchScore})
                      </div>
                      <div>{probeResult.matchedMasterTitle}</div>
                      <div className="mt-1 text-[11px] text-slate-500">
                        激活 {probeResult.unitsCount} 单元 · {probeResult.fieldNotesCount} 条 Field Notes ·{" "}
                        {probeResult.inhibitedCount} 硬抑制 · {probeResult.coolingCount} 冷却
                        {probeResult.checkReqCount ? ` · ${probeResult.checkReqCount} 门控` : ""} ·{" "}
                        {probeResult.durationMs}ms
                      </div>
                    </>
                  ) : (
                    <div>
                      未命中特定 Master（{probeResult.inhibitedCount} 条硬抑制 ·{" "}
                      {probeResult.coolingCount} 条冷却
                      {probeResult.checkReqCount ? ` · ${probeResult.checkReqCount} 条门控` : ""} ·{" "}
                      {probeResult.durationMs}ms）
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Mounted Hub Nodes */}
            <div className="space-y-2">
              <div className="text-[11px] font-medium text-slate-400">
                已挂载中枢：{hub?.connected ? `${hub.hubName} (v${hub.workspaceVersion})` : "未挂载"}
              </div>
              {hub?.nodes.map((n) => (
                <div
                  key={`${n.id}-${n.relPath}`}
                  className="rounded-xl border border-slate-200/80 bg-white px-3 py-2"
                >
                  <div className="font-medium text-slate-800">{n.id}</div>
                  {n.title && <div className="text-[11.5px] text-slate-500">{n.title}</div>}
                  <div className="truncate font-mono text-[10.5px] text-slate-400">{n.relPath}</div>
                </div>
              ))}
            </div>
          </Tabs.Content>

          {/* Tab 3: Trails (Real cmd_smell + cmd_trail) */}
          <Tabs.Content value="trails" className="flex-1 space-y-3 overflow-y-auto p-4 text-xs">
            <form
              onSubmit={handleAppendTrail}
              className="space-y-2 rounded-xl border border-slate-200/80 bg-slate-50/70 p-3"
            >
              <div className="font-medium text-slate-700">新增痕量</div>
              <div className="flex gap-1.5">
                <select
                  value={trailSign}
                  onChange={(e) => setTrailSign(e.target.value as TrailSign)}
                  className="w-16 rounded-lg border border-slate-200 bg-white px-2 py-1.5 font-mono text-xs outline-none"
                >
                  <option value="+">+</option>
                  <option value="-">-</option>
                  <option value="x">x</option>
                  <option value="~">~</option>
                  <option value="!">!</option>
                </select>
                <input
                  value={trailTarget}
                  onChange={(e) => setTrailTarget(e.target.value)}
                  placeholder="目标标识，如：dev-to"
                  required
                  className="flex-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-blue-500"
                />
              </div>
              <input
                value={trailNote}
                onChange={(e) => setTrailNote(e.target.value)}
                placeholder="一句话经验或避坑原因"
                required
                className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-blue-500"
              />
              {trailSign === "~" && (
                <input
                  value={trailUntil}
                  onChange={(e) => setTrailUntil(e.target.value)}
                  placeholder="冷却截止日期 YYYY-MM-DD（可选）"
                  className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-blue-500"
                />
              )}
              {hub?.connected && (
                <label className="flex cursor-pointer items-center gap-2 pt-0.5 text-[11px] text-slate-600">
                  <input
                    type="checkbox"
                    checked={trailTargetHub}
                    onChange={(e) => setTrailTargetHub(e.target.checked)}
                    className="h-3.5 w-3.5 accent-slate-900"
                  />
                  <span>同步至全局中枢</span>
                </label>
              )}
              <button
                type="submit"
                disabled={submittingTrail || !trailTarget.trim() || !trailNote.trim()}
                className="w-full rounded-lg bg-slate-900 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-40"
              >
                {submittingTrail
                  ? "写入中…"
                  : hub?.connected && trailTargetHub
                    ? "写入全局中枢"
                    : "写入本地痕量"}
              </button>
            </form>

            <div className="space-y-2">
              {trails.map((t, i) => (
                <div
                  key={`${t.target}-${i}`}
                  className="rounded-xl border border-slate-200/80 bg-white p-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span
                        className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md font-mono text-[11px] font-bold ${signBadgeClass(t.sign)}`}
                      >
                        {t.sign}
                      </span>
                      <span className="truncate font-semibold text-slate-900">{t.target}</span>
                    </div>
                    {t.status && (
                      <span className="shrink-0 truncate rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">
                        {t.status}
                      </span>
                    )}
                  </div>
                  <div className="mt-1.5 leading-relaxed text-slate-600">{t.note}</div>
                </div>
              ))}
            </div>
          </Tabs.Content>

          {/* Tab 4: Diagnostics */}
          <Tabs.Content value="diag" className="flex-1 space-y-5 overflow-y-auto p-4 text-xs">
            <MacOsPermissionsSection active={open && tab === "diag"} />

            {traces.length > 0 && (() => {
              const totalInput = traces.reduce((sum, tr) => sum + (tr.contextStats.inputTokens || 0), 0);
              const totalCacheRead = traces.reduce(
                (sum, tr) => sum + (tr.contextStats.cacheReadTokens || 0),
                0,
              );
              const cacheDenom = totalInput + totalCacheRead;
              const cacheHitPct =
                cacheDenom > 0 && totalCacheRead > 0
                  ? `${((totalCacheRead / cacheDenom) * 100).toFixed(1)}%`
                  : "-";
              const ttftValues = traces
                .map((tr) => tr.timings.ttftMs)
                .filter((v): v is number => typeof v === "number" && v >= 0);
              const avgTtftLabel =
                ttftValues.length > 0
                  ? `${(
                      ttftValues.reduce((sum, v) => sum + v, 0) /
                      ttftValues.length /
                      1000
                    ).toFixed(1)}s`
                  : "-";
              const rolloverCount = traces.filter((tr) => tr.rolloverTriggered).length;
              const rolloverPct = `${Math.round((rolloverCount / traces.length) * 100)}%`;
              const errorTraces = traces.filter(
                (tr) => tr.status === "error" || Boolean(tr.error),
              ).length;
              return (
                <div className="space-y-2 rounded-xl border border-slate-200/80 bg-white p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-800">
                      {isZh
                        ? `近期运行概览（近 ${traces.length} 轮）`
                        : `Recent Overview (last ${traces.length} turns)`}
                    </span>
                    <span className="font-mono text-[10.5px] text-slate-400">
                      {isZh ? `工具异常 ${toolErrors.length}` : `Tool errors ${toolErrors.length}`}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="rounded-lg bg-slate-50/80 px-2.5 py-2">
                      <div className="text-[10.5px] text-slate-500">
                        {isZh ? "KV 缓存命中率" : "KV Cache Hit Rate"}
                      </div>
                      <div className="mt-0.5 font-mono text-sm font-semibold text-emerald-700">
                        {cacheHitPct}
                      </div>
                    </div>
                    <div className="rounded-lg bg-slate-50/80 px-2.5 py-2">
                      <div className="text-[10.5px] text-slate-500">
                        {isZh ? "平均首包 (TTFT)" : "Avg TTFT"}
                      </div>
                      <div className="mt-0.5 font-mono text-sm font-semibold text-slate-900">
                        {avgTtftLabel}
                      </div>
                    </div>
                    <div className="rounded-lg bg-slate-50/80 px-2.5 py-2">
                      <div className="text-[10.5px] text-slate-500">
                        {isZh ? "切段触发率" : "Rollover Rate"}
                      </div>
                      <div className="mt-0.5 font-mono text-sm font-semibold text-slate-900">
                        {rolloverPct}
                        <span className="ml-1 text-[10.5px] font-normal text-slate-400">
                          ({rolloverCount}/{traces.length})
                        </span>
                      </div>
                    </div>
                    <div className="rounded-lg bg-slate-50/80 px-2.5 py-2">
                      <div className="text-[10.5px] text-slate-500">
                        {isZh ? "异常轮次" : "Error Turns"}
                      </div>
                      <div
                        className={`mt-0.5 font-mono text-sm font-semibold ${
                          errorTraces > 0 ? "text-rose-700" : "text-emerald-700"
                        }`}
                      >
                        {errorTraces}
                        <span className="ml-1 text-[10.5px] font-normal text-slate-400">
                          / {traces.length}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })()}

            {toolErrors.length > 0 && (
              <div className="space-y-2 rounded-xl border border-rose-200/80 bg-rose-50/45 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-rose-800">
                    工具与 MCP 异常（{toolErrors.length}）
                  </span>
                </div>
                <div className="max-h-44 space-y-1.5 overflow-y-auto pr-0.5">
                  {toolErrors.slice(0, 15).map((te, idx) => (
                    <div
                      key={`${te.timestamp}-${te.toolName}-${idx}`}
                      className="rounded-lg border border-rose-100 bg-white px-2.5 py-1.5 text-[11px]"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-mono font-semibold text-rose-700">
                          [{te.source}] {te.toolName}
                        </span>
                        <span className="shrink-0 font-mono text-[10px] text-slate-400">
                          {te.timestamp.replace("T", " ").slice(5, 19)}
                        </span>
                      </div>
                      <div className="mt-0.5 break-all text-slate-700">{te.error}</div>
                      {te.argKeys && te.argKeys.length > 0 && (
                        <div className="mt-0.5 font-mono text-[10px] text-slate-400">
                          args: {te.argKeys.join(", ")}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-slate-600">
                  运行轨迹（{traces.length}）
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setDiagOnlyErrors((v) => !v)}
                    className={`rounded-lg px-2 py-1 text-[11px] font-medium transition ${
                      diagOnlyErrors
                        ? "bg-rose-100 text-rose-700"
                        : "bg-slate-100 text-slate-600 hover:bg-slate-200/70"
                    }`}
                  >
                    {diagOnlyErrors ? "仅看异常中" : "仅看异常"}
                  </button>
                  <button
                    type="button"
                    disabled={traces.length === 0 && toolErrors.length === 0}
                    onClick={() => setConfirmClearTraces(true)}
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-slate-500 hover:bg-slate-100 hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Trash2 className="h-3 w-3" />
                    全部清空
                  </button>
                </div>
              </div>

              {(() => {
                const visibleTraces = diagOnlyErrors
                  ? traces.filter(
                      (tr) =>
                        tr.status === "error" ||
                        Boolean(tr.error) ||
                        tr.toolEvents.some((te) => te.status === "error" || te.status === "blocked"),
                    )
                  : traces;
                if (visibleTraces.length === 0) {
                  return (
                    <div className="py-8 text-center text-slate-400">
                      {diagOnlyErrors ? "暂无异常记录" : "暂无运行轨迹"}
                    </div>
                  );
                }
                return visibleTraces.map((tr) => {
                  const abnormalTools = tr.toolEvents.filter(
                    (te) => te.status === "error" || te.status === "blocked",
                  );
                  return (
                    <div
                      key={tr.traceId}
                      className="space-y-1 rounded-xl border border-slate-200/80 bg-white p-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-semibold text-slate-900">{tr.model}</span>
                        <span
                          className={`rounded-md px-1.5 py-0.5 font-mono text-[10.5px] font-semibold ${
                            tr.status === "error" || abnormalTools.length > 0
                              ? "bg-rose-100 text-rose-700"
                              : tr.status === "slow"
                                ? "bg-amber-100 text-amber-800"
                                : "bg-emerald-100 text-emerald-700"
                          }`}
                        >
                          {(tr.timings.totalMs / 1000).toFixed(2)}s
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-500">
                        SOP {tr.timings.preTurnMs}ms · 首字 {tr.timings.ttftMs ?? "-"}ms · 模型{" "}
                        {tr.timings.llmTotalMs}ms
                      </div>
                      {tr.sopActivation && (
                        <div className="text-[11px] text-emerald-700">
                          SOP 内核：{tr.sopActivation.mode}
                          {tr.sopActivation.matchedMasterId
                            ? ` (${tr.sopActivation.matchedMasterId})`
                            : ""}
                        </div>
                      )}
                      <div className="text-[11px] text-slate-600">{tr.bottleneckHint}</div>
                      {tr.error && (
                        <div className="rounded-md bg-rose-50 px-2 py-1 text-[11px] text-rose-700">
                          {tr.error}
                        </div>
                      )}
                      {abnormalTools.length > 0 && (
                        <div className="space-y-1 pt-0.5">
                          {abnormalTools.map((te, idx) => (
                            <div
                              key={`${tr.traceId}-te-${idx}`}
                              className="rounded-md border border-rose-100 bg-rose-50/70 px-2 py-1 text-[10.5px] text-rose-700"
                            >
                              <span className="font-semibold">
                                [{te.status === "blocked" ? "拦截" : "异常"}] {te.name}
                              </span>
                              {te.summary ? <span className="ml-1.5 break-all">{te.summary}</span> : null}
                            </div>
                          ))}
                        </div>
                      )}
                      <div className="truncate text-[10.5px] text-slate-400">
                        「{tr.userPreview}」 · in:{tr.contextStats.inputTokens} out:
                        {tr.contextStats.outputTokens}
                      </div>
                    </div>
                  );
                });
              })()}
            </div>
          </Tabs.Content>
        </Tabs.Root>
  );

  const clearTracesDialog = (
    <Dialog.Root
      open={confirmClearTraces}
      onOpenChange={(v) => {
        if (!v && !clearingTraces) setConfirmClearTraces(false);
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="tedcub-dialog-overlay fixed inset-0 z-[70] bg-slate-900/32" />
        <Dialog.Content className="tedcub-dialog-content fixed left-1/2 top-1/2 z-[70] w-[90vw] max-w-sm -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl outline-none">
          <div className="mb-3 flex items-center gap-2.5 text-rose-600">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-rose-50">
              <AlertTriangle className="h-5 w-5" />
            </span>
            <Dialog.Title className="text-base font-semibold text-slate-900">
              清空全部运行诊断记录？
            </Dialog.Title>
          </div>
          <p className="mb-5 text-xs leading-relaxed text-slate-600">
            将清空本地 {traces.length} 条模型耗时与 SOP 诊断日志（不影响聊天记录与记忆）。
          </p>
          <div className="flex justify-end gap-2">
            <Dialog.Close asChild>
              <button
                type="button"
                disabled={clearingTraces}
                className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
              >
                取消
              </button>
            </Dialog.Close>
            <button
              type="button"
              disabled={clearingTraces}
              onClick={async () => {
                setClearingTraces(true);
                setInlineNotice(null);
                try {
                  await onClearTraces();
                  setToolErrors([]);
                  setConfirmClearTraces(false);
                } catch (err) {
                  setConfirmClearTraces(false);
                  setInlineNotice(`清空诊断失败：${(err as Error).message}`);
                } finally {
                  setClearingTraces(false);
                }
              }}
              className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-50"
            >
              {clearingTraces ? "正在清空…" : "确认清空"}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );

  if (embedded) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {tabsContent}
        {clearTracesDialog}
      </div>
    );
  }

  return (
    <div
      className="fixed inset-0 z-40 flex justify-end bg-slate-900/25"
      onClick={onClose}
    >
      <aside
        className="flex h-full w-full max-w-[400px] flex-col border-l border-slate-200 bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex h-14 items-center justify-between border-b border-slate-100 px-4">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-slate-700" />
            <span className="text-sm font-semibold text-slate-900">工作流与运行诊断</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        {tabsContent}
      </aside>
    </div>
  );
}
