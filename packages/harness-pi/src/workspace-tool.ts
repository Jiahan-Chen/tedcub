import type { CreatedEmployeeDefaultLlm, CreatedEmployeePresetPolicy, FixedRouteRule } from "@chat-sop/harness-auth";
import {
  isPrimaryVisibleRoom,
  type Persona,
  type SopKernel,
  type VirtualRoom,
} from "@chat-sop/sop-kernel";
import { extractPersonaShortName } from "./context-plugins/persona-mention-context-plugin.js";
import {
  advanceRouteChain,
  canOrganize,
  canWake,
  DEFAULT_FIXED_ROUTE_MAX_HOPS,
  grantRoomRead,
  readActiveRouteChain,
  tierOf,
  tierOfRoom,
} from "./room-access.js";
import type { McpToolDefinition } from "./mcp-bridge.js";
import { parseRoomLlmPreference, resolveCreatedEmployeeLlm } from "./room-llm.js";

/**
 * `tedcub_workspace` — the manager's (主管) single tool for running the company:
 * list rooms, dispatch one-way work, create partners, organize rooms (pin/unpin/rename),
 * move idle employee rooms to Trash (reversible, batch-capable), and restore from Trash.
 * Permanent purge (`purgeRoom`) is strictly forbidden for AI and remains boss-only in Settings → Trash.
 * Everything is gated by room-access.ts; this file only orchestrates. Layer 2C, no OS / UI coupling.
 */

export const DEFAULT_DISPATCH_DAILY_BUDGET = 30;

export interface WorkspaceHost {
  /** Starts a dispatched turn asynchronously. `onSettled` fires once with the worker's final preview (or error). */
  dispatch(req: {
    fromRoomId: string;
    fromPersonaName: string;
    targetRoomId: string;
    text: string;
    meta: Record<string, unknown>;
    onSettled: (result: { ok: boolean; preview: string }) => void;
  }): void;
  isRoomBusy(roomId: string): boolean;
  /** One-shot, non-rememberable human approval (resolves when the boss clicks / times out). */
  requestApproval(input: {
    roomId: string;
    toolName: string;
    title: string;
    detail?: string;
    reason: string;
  }): Promise<{ allowed: boolean }>;
  /** Side effects after a room was changed (stop background work, push room_updated SSE …). */
  afterRoomMutation?(
    roomId: string,
    kind: "archived" | "cleared" | "deleted" | "updated" | "created" | "restored",
  ): void;
  /** Side effects after messages were recorded out-of-band (e.g. background dispatch receipt / async approval). */
  afterRoomMessagesChanged?(roomId: string, room?: VirtualRoom): void;
  dailyBudget(): number;
  /** Optional default permission preset for employees created by managers ("inherit" = follow global default). */
  createdEmployeeDefaultPreset?(): CreatedEmployeePresetPolicy;
  createdEmployeeDefaultLlm?(): CreatedEmployeeDefaultLlm | null;
  supportsRoomLlmEffort?: Parameters<typeof parseRoomLlmPreference>[1];
  /** Optional controlled one-way manager-to-manager fixed route whitelist from global governance policy. */
  fixedRoutes?(): FixedRouteRule[];
  /** Optional max fixed-route hop threshold (defaults to 3). */
  maxRouteHops?(): number;
}

export interface WorkspaceToolParams {
  action?: string;
  target?: string;
  targets?: string[];
  toManager?: string;
  instruction?: string;
  reason?: string;
  includeHidden?: boolean;
  includeTrash?: boolean;
  name?: string;
  role?: string;
  bio?: string;
  preferredLlm?: CreatedEmployeeDefaultLlm | null;
  op?: string;
  value?: string;
}

export const TEDCUB_WORKSPACE_TOOL: McpToolDefinition = {
  name: "tedcub_workspace",
  description:
    "主管专用：管理整个 Tedcub 工作区。action=list 盘点全部房间（含闲置天数/是否运行中/直属主管/回收站数量，includeTrash=true 可同时列出回收站房间）；dispatch 单向派单给某个员工房（target=房间id/搭档名，instruction=能独立看懂的任务说明，reason=一句原因；立即返回受理，员工完工及后台复查收尾后会自动向当前直属主管留回执）；handoff 一键交接班底（支持 target/targets 批量与可选 toManager，不传默认交由自己接管；即使员工正在运行也零阻塞秒切直属主管与在途回执路由，不再骚扰原主管）；create 新建员工（新人一律是员工且自动归属你名下）；organize 整理房间（op=pin/unpin/rename）；trash 将普通员工房间从左侧栏隐藏并移入「设置 → 回收站」（100% 可恢复，支持 target 或 targets 批量数组；allow 档直接整批移入并留汇总回执，ask 档仅弹 1 张汇总确认卡）；restore 从回收站恢复普通员工房间（支持 target 或 targets 批量数组）。不能升职/降职任何人，不能动其他主管或群聊，严禁彻底清除（purge），也不要用 shell 直接调本机 /api。",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["list", "dispatch", "handoff", "create", "organize", "trash", "restore"],
      },
      target: {
        type: "string",
        description: "单个目标房间 id、搭档 id 或名字（dispatch/handoff/organize/trash/restore）",
      },
      targets: {
        type: "array",
        items: { type: "string" },
        description: "批量目标房间 id、搭档 id 或名字列表（handoff/trash/restore 专用）",
      },
      toManager: {
        type: "string",
        description: "handoff 的接收主管（房间 id 或名字）；省略时默认交由当前发起交接的主管自己接管",
      },
      instruction: { type: "string", description: "dispatch 的任务说明（对方看不到你的上下文，写完整）" },
      reason: { type: "string", description: "一句话原因（dispatch/handoff/trash/restore）" },
      includeHidden: { type: "boolean", description: "list 时是否包含回收站/已隐藏房间（兼容别名，等同 includeTrash）" },
      includeTrash: { type: "boolean", description: "list 时是否附带列出「设置 → 回收站」中的可恢复房间" },
      name: { type: "string", description: "create 的搭档名字，如「林书瑶 · 文案策划」" },
      role: { type: "string", description: "create 的职责（12 字内）" },
      bio: { type: "string", description: "create 的简介/分工边界" },
      preferredLlm: {
        description: "create 的初始模型。省略使用治理默认值，null 跟随全局默认。",
        anyOf: [
          {
            type: "object",
            properties: { mode: { type: "string" }, model: { type: "string" }, effort: { type: "string" } },
            required: ["mode", "model"],
          },
          { type: "null" },
        ],
      },
      op: { type: "string", enum: ["pin", "unpin", "rename"] },
      value: { type: "string", description: "rename 的新名字" },
    },
    required: ["action"],
  },
};

type ToolRes = { ok: boolean; text: string };

const ok = (text: string): ToolRes => ({ ok: true, text });
const fail = (text: string): ToolRes => ({ ok: false, text });

function primaryPersona(room: VirtualRoom): Persona | undefined {
  return room.personas.find((p) => p.id === room.primaryPersonaId) || room.personas[0];
}

function roomLabel(room: VirtualRoom): string {
  return room.kind === "group" ? `${room.name}（群聊）` : primaryPersona(room)?.name || room.name;
}

function startOfLocalDay(now = new Date()): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Counts today's accepted dispatches from the source room log (no extra table). */
export function countDispatchesToday(kernel: SopKernel, actorRoomId: string, now = new Date()): number {
  const since = startOfLocalDay(now);
  let count = 0;
  let beforeTs: number | undefined;
  let beforeId: string | undefined;
  for (;;) {
    const win = kernel.getRoomMessagesWindow(actorRoomId, { limit: 100, beforeTs, beforeId });
    for (const message of win.messages) {
      if (message.meta?.workspaceEvent === "dispatch_out" && Date.parse(message.createdAt) >= since) count += 1;
    }
    if (!win.hasMoreOlder || win.nextBeforeTs == null || win.nextBeforeTs < since) return count;
    beforeTs = win.nextBeforeTs;
    beforeId = win.nextBeforeId ?? undefined;
  }
}

/** Whether the boss already granted a same-day dispatch budget override today (resets next local day). */
export function hasDispatchDailyOverrideToday(
  kernel: SopKernel,
  actorRoomId: string,
  now = new Date(),
): boolean {
  const since = startOfLocalDay(now);
  try {
    const win = kernel.getRoomMessagesWindow(actorRoomId, { limit: 400 });
    for (const m of win.messages) {
      if (m.meta?.workspaceEvent === "dispatch_daily_override" && Date.parse(m.createdAt) >= since) {
        return true;
      }
    }
  } catch {
    // ignore
  }
  return false;
}

function resolveFromPool(
  rooms: VirtualRoom[],
  raw: string,
  allowAllInPool = false,
): { room?: VirtualRoom; candidates?: VirtualRoom[] } {
  const q = raw.trim();
  if (!q) return {};
  const byId = rooms.find((r) => r.id === q);
  if (byId) return { room: byId };
  const byPersona = rooms.find(
    (r) => r.kind === "direct" && (r.primaryPersonaId === q || r.personas[0]?.id === q),
  );
  if (byPersona) return { room: byPersona };

  const visible = allowAllInPool ? rooms : rooms.filter((r) => isPrimaryVisibleRoom(r) || r.archived);
  const lower = q.toLowerCase();
  const tokens = (r: VirtualRoom): string[] => {
    const p = primaryPersona(r);
    return [r.name, extractPersonaShortName(r.name), p?.name || "", p ? extractPersonaShortName(p.name) : ""]
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
  };
  const exact = visible.filter((r) => tokens(r).includes(lower));
  if (exact.length === 1) return { room: exact[0] };
  if (exact.length > 1) return { candidates: exact };
  const partial = visible.filter((r) => tokens(r).some((t) => t.includes(lower) || lower.includes(t)));
  if (partial.length === 1) return { room: partial[0] };
  return { candidates: partial };
}

function resolveTarget(kernel: SopKernel, raw: string): { room?: VirtualRoom; candidates?: VirtualRoom[] } {
  const rooms = kernel.listRooms().filter((r) => !r.deletedAt);
  return resolveFromPool(rooms, raw, false);
}

function collectRawTargets(params: WorkspaceToolParams): string[] {
  const list: string[] = [];
  if (Array.isArray(params.targets)) {
    for (const item of params.targets) {
      const s = String(item || "").trim();
      if (s && !list.includes(s)) list.push(s);
    }
  }
  const single = String(params.target || "").trim();
  if (single && !list.includes(single)) list.push(single);
  return list;
}

function summarizeRoomNames(rooms: VirtualRoom[], maxPreview = 8): string {
  const names = rooms.map((r) => roomLabel(r));
  if (names.length <= maxPreview) return names.join("、");
  return `${names.slice(0, maxPreview).join("、")} 等共 ${names.length} 个`;
}

function recordEvent(
  kernel: SopKernel,
  actorRoomId: string,
  content: string,
  meta: Record<string, unknown>,
  host?: WorkspaceHost,
): void {
  try {
    const actor = kernel.getRoom(actorRoomId);
    if (!actor) return;
    const rec = kernel.recordRoomMessage(actorRoomId, {
      role: "assistant",
      personaId: primaryPersona(actor)?.id,
      content,
      meta: { kind: "normal", ...meta } as never,
    });
    host?.afterRoomMessagesChanged?.(actorRoomId, rec.room);
  } catch {
    // bookkeeping must never break the tool
  }
}

function noteInRoom(kernel: SopKernel, roomId: string, text: string, host?: WorkspaceHost): void {
  try {
    const rec = kernel.recordRoomMessage(roomId, {
      role: "system",
      content: text,
      meta: { kind: "client_notice" },
    });
    host?.afterRoomMessagesChanged?.(roomId, rec.room);
  } catch {
    // ignore
  }
}

function previewLine(text: string, max = 120): string {
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

function hasActiveSelfCheck(kernel: SopKernel, roomId: string): boolean {
  try {
    return kernel
      .listScheduledTasks({ roomId, status: "active" })
      .some((t) => t.purpose === "self_check");
  } catch {
    return false;
  }
}

function isValidSupervisorRoom(room: VirtualRoom | null | undefined): room is VirtualRoom {
  return Boolean(room && !room.deletedAt && tierOfRoom(room) === "sudo");
}

/**
 * Dynamically resolves where a worker's dispatch / self_check completion receipt should land.
 * If the worker was handed off to a new supervisor after (or during) the dispatch,
 * redirects the receipt straight to the new supervisor so the old manager is never disturbed again.
 */
export function resolveDispatchReceiptRoomId(
  kernel: SopKernel,
  workerRoomId: string,
  dispatchFromRoomId: string,
  dispatchAtMs?: number,
): { receiptRoomId: string; redirected: boolean; originalFromRoomId: string } {
  const worker = kernel.getRoom(workerRoomId);
  const supId = worker?.supervisorRoomId;
  const supRoom = supId ? kernel.getRoom(supId) : null;
  const origRoom = dispatchFromRoomId ? kernel.getRoom(dispatchFromRoomId) : null;
  const origAlive = Boolean(origRoom && !origRoom.deletedAt && tierOfRoom(origRoom) === "sudo");

  if (isValidSupervisorRoom(supRoom) && supRoom.id !== dispatchFromRoomId) {
    const assignedAtMs = worker?.supervisorAssignedAt
      ? Date.parse(worker.supervisorAssignedAt)
      : NaN;
    const tookOverPending = worker?.pendingDispatchReport?.requestedByRoomId === supRoom.id;
    const assignedAfterDispatch =
      typeof dispatchAtMs === "number" &&
      Number.isFinite(dispatchAtMs) &&
      Number.isFinite(assignedAtMs) &&
      assignedAtMs >= dispatchAtMs;
    if (tookOverPending || assignedAfterDispatch || !origAlive) {
      return {
        receiptRoomId: supRoom.id,
        redirected: true,
        originalFromRoomId: dispatchFromRoomId,
      };
    }
  }

  return {
    receiptRoomId: dispatchFromRoomId,
    redirected: false,
    originalFromRoomId: dispatchFromRoomId,
  };
}

/**
 * Shared dispatch / detached self_check completion receipt writer (used by both workspace dispatch and SchedulerRunner).
 */
export function recordDispatchReceipt(
  kernel: SopKernel,
  input: {
    workerRoomId: string;
    fallbackSupervisorRoomId: string;
    dispatchAtMs?: number;
    ok: boolean;
    preview?: string;
    phaseLabel?: "initial" | "detached_pending" | "self_check_done";
    host?: Pick<WorkspaceHost, "afterRoomMessagesChanged">;
  },
): { receiptRoomId: string; redirected: boolean } {
  const resolved = resolveDispatchReceiptRoomId(
    kernel,
    input.workerRoomId,
    input.fallbackSupervisorRoomId,
    input.dispatchAtMs,
  );
  const receiptRoom = kernel.getRoom(resolved.receiptRoomId);
  if (!receiptRoom || receiptRoom.deletedAt) {
    return resolved;
  }

  const worker = kernel.getRoom(input.workerRoomId);
  const workerName = worker ? roomLabel(worker) : input.workerRoomId;
  const origRoom = resolved.redirected ? kernel.getRoom(resolved.originalFromRoomId) : null;
  const redirectNote = resolved.redirected
    ? `（原由 ${origRoom ? roomLabel(origRoom) : "原主管"} 派单，已随交接转入）`
    : "";

  const headline = !input.ok
    ? `⚠️ ${workerName} ${input.phaseLabel === "self_check_done" ? "后台任务执行失败" : "执行失败"}${redirectNote}`
    : input.phaseLabel === "self_check_done"
      ? `📬 ${workerName} 后台任务已完工${redirectNote}`
      : input.phaseLabel === "detached_pending"
        ? `📬 ${workerName} 已接收并启动后台推进${redirectNote}`
        : `📬 ${workerName} 已完成${redirectNote}`;

  const summary = previewLine(input.preview || "") || (input.ok ? "（无文字回复）" : "未知错误");
  recordEvent(
    kernel,
    resolved.receiptRoomId,
    `${headline}：${summary}`,
    {
      workspaceEvent: "dispatch_receipt",
      targetRoomId: input.workerRoomId,
      targetName: workerName,
    },
    input.host as WorkspaceHost | undefined,
  );
  return resolved;
}

export async function executeWorkspaceTool(
  kernel: SopKernel,
  actorRoomId: string | undefined,
  params: WorkspaceToolParams,
  host: WorkspaceHost,
): Promise<ToolRes> {
  const actor = actorRoomId ? kernel.getRoom(actorRoomId) : null;
  if (!actorRoomId || !actor || tierOf(kernel, actorRoomId) !== "sudo") {
    return fail("权限不足：只有被老板任命为「主管」的搭档才能使用 tedcub_workspace。");
  }
  const askMode = actor.authState?.capabilities?.orchestrate === "ask";
  const action = String(params.action || "list").trim().toLowerCase();
  const actorName = primaryPersona(actor)?.name || actor.name;

  if (action === "list") {
    const now = Date.now();
    const all = kernel.listRooms();
    const trashPage = kernel.listRecoverableTrashPaged({ limit: 60 });
    const rows = all
      .filter((r) => !r.deletedAt && !r.archived && isPrimaryVisibleRoom(r))
      .sort((a, b) => Date.parse(b.updatedAt || "") - Date.parse(a.updatedAt || ""))
      .slice(0, 60)
      .map((r) => {
        const idle = Math.max(0, Math.floor((now - Date.parse(r.updatedAt || "")) / 86400000));
        const tier = r.kind === "group" ? "群聊" : tierOfRoom(r) === "sudo" ? "主管" : "员工";
        const supRoom =
          r.kind !== "group" && tierOfRoom(r) === "user" && r.supervisorRoomId
            ? kernel.getRoom(r.supervisorRoomId)
            : null;
        const supTag = isValidSupervisorRoom(supRoom) ? `直属:${roomLabel(supRoom)}` : "";
        const flags = [r.pinned ? "置顶" : "", host.isRoomBusy(r.id) ? "运行中" : "", supTag]
          .filter(Boolean)
          .join("/");
        return `- ${roomLabel(r)} | id=${r.id} | ${tier} | 闲置${idle}天${flags ? ` | ${flags}` : ""}`;
      });
    const sections = [`共 ${rows.length} 个活跃房间（回收站 ${trashPage.totalCount} 个）：\n${rows.join("\n")}`];
    if ((params.includeTrash || params.includeHidden) && trashPage.deletedRooms.length > 0) {
      const trashRows = trashPage.deletedRooms.map((r) => {
        const tier = r.kind === "group" ? "群聊" : tierOfRoom(r) === "sudo" ? "主管" : "员工";
        const tag =
          r.trashReason === "hidden"
            ? "已隐藏"
            : r.trashReason === "chat_cleared"
              ? "已移入回收站"
              : "已移出列表";
        return `- ${roomLabel(r)} | id=${r.id} | ${tier} | ${tag}`;
      });
      sections.push(`\n回收站（可恢复，显示 ${trashRows.length}/${trashPage.totalCount} 个）：\n${trashRows.join("\n")}`);
    }
    return ok(sections.join("\n"));
  }

  if (action === "dispatch") {
    const instruction = String(params.instruction || "").trim();
    if (!params.target || !instruction) return fail("dispatch 需要 target 与 instruction。");
    const resolved = resolveTarget(kernel, params.target);
    if (!resolved.room) {
      const list = (resolved.candidates || []).slice(0, 6).map((r) => `${roomLabel(r)}(id=${r.id})`);
      return fail(
        list.length > 0
          ? `目标不唯一或未找到，请用房间 id 重试。候选：${list.join("、")}`
          : `未找到目标「${params.target}」。`,
      );
    }
    const target = resolved.room;
    const fixedRoutes = host.fixedRoutes?.() ?? [];
    const maxHops = host.maxRouteHops?.() ?? DEFAULT_FIXED_ROUTE_MAX_HOPS;
    const incomingRouteChain = readActiveRouteChain(kernel, actorRoomId);
    const wake = canWake(kernel, actorRoomId, target.id, {
      fixedRoutes,
      routeChain: incomingRouteChain,
      maxHops,
    });
    if (!wake.ok || target.id === actorRoomId) return fail(wake.reason || "不能给自己派单（用 tedcub_schedule 设定时）。");
    if (!isPrimaryVisibleRoom(target) && !target.archived) return fail("该房间属于群内临时成员，请通过群聊流水线协作，不要直接派单。");
    if (host.isRoomBusy(target.id)) return fail(`busy：「${roomLabel(target)}」正在工作中，请稍后再派。`);
    const budget = host.dailyBudget();
    if (budget <= 0) return fail("今日派单功能已被老板关闭（预算为 0）。");
    const todayDispatches = countDispatchesToday(kernel, actorRoomId);
    const hasDailyOverride = hasDispatchDailyOverrideToday(kernel, actorRoomId);
    const overDailyBudget = todayDispatches >= budget && !hasDailyOverride;

    const reason = String(params.reason || "").trim();
    const run = (): ToolRes => {
      if (host.isRoomBusy(target.id)) return fail(`busy：「${roomLabel(target)}」正在工作中。`);
      const latestFixedRoutes = host.fixedRoutes?.() ?? fixedRoutes;
      const latestMaxHops = host.maxRouteHops?.() ?? maxHops;
      const latestWake = canWake(kernel, actorRoomId, target.id, {
        fixedRoutes: latestFixedRoutes,
        routeChain: incomingRouteChain,
        maxHops: latestMaxHops,
      });
      if (!latestWake.ok || target.id === actorRoomId) {
        return fail(latestWake.reason || "不能给自己派单（用 tedcub_schedule 设定时）。");
      }
      const targetName = roomLabel(target);
      const dispatchIso = new Date().toISOString();
      const dispatchAtMs = Date.parse(dispatchIso);
      const latestTargetBefore = kernel.getRoom(target.id);
      const isTargetEmployee = (target.kind || "direct") === "direct" && tierOfRoom(target) === "user";
      const isFixedRouteHandoff = Boolean(latestWake.viaFixedRoute || tierOfRoom(target) !== "user");
      const { routeChain: nextRouteChain, routeHop: nextRouteHop } = advanceRouteChain(
        incomingRouteChain,
        actorRoomId,
        target.id,
      );
      if (!isFixedRouteHandoff) {
        const staleNotice =
          latestTargetBefore?.pendingHandoffNotice &&
          latestTargetBefore.pendingHandoffNotice.toRoomId !== actorRoomId;
        kernel.updateRoom(target.id, {
          ...(isTargetEmployee
            ? { supervisorRoomId: actorRoomId, supervisorAssignedAt: dispatchIso }
            : {}),
          ...(staleNotice ? { pendingHandoffNotice: null } : {}),
          pendingDispatchReport: {
            requestedByRoomId: actorRoomId,
            dispatchAt: dispatchIso,
            ...(reason ? { reason } : {}),
            awaitingSelfCheck: false,
          },
        });
      }
      recordEvent(
        kernel,
        actorRoomId,
        isFixedRouteHandoff
          ? `🔀 已按固定路由移交至主管 ${targetName}（第 ${nextRouteHop}/${latestMaxHops} 跳）：${previewLine(instruction)}`
          : `📨 已派单给 ${targetName}：${previewLine(instruction)}`,
        {
          workspaceEvent: "dispatch_out",
          targetRoomId: target.id,
          targetName,
          reason,
          ...(isFixedRouteHandoff
            ? { fixedRoute: true, routeChain: nextRouteChain, routeHop: nextRouteHop }
            : {}),
        },
        host,
      );
      grantRoomRead(kernel, target.id, actorRoomId);
      const routeChainLabels = nextRouteChain
        .map((id) => {
          const r = kernel.getRoom(id);
          return r ? roomLabel(r) : id;
        })
        .join(" → ");
      const text = isFixedRouteHandoff
        ? [
            `【来自 ${actorName} 的固定路由移交】（同级单向移交 · 路由链：${routeChainLabels} · 第 ${nextRouteHop}/${latestMaxHops} 跳）${reason ? ` 原因：${reason}` : ""}`,
            "",
            instruction,
            "",
            "（这是经固定路由白名单触发的同级主管单向移交：请在本房间独立推进或按固定路由继续向下游移交，不需要向移交方汇报回执，也禁止反向回传。）",
          ].join("\n")
        : [
            `【来自 ${actorName} 的单向派单】${reason ? `原因：${reason}` : ""}`,
            "",
            instruction,
            "",
            "（这是单向派单：在本房间完成交付后直接结束即可，不需要回复派单人。如需回看需求来龙去脉，可查看派单人房间的聊天。）",
          ].join("\n");
      host.dispatch({
        fromRoomId: actorRoomId,
        fromPersonaName: actorName,
        targetRoomId: target.id,
        text,
        meta: {
          source: "dispatch",
          fromRoomId: actorRoomId,
          fromPersonaName: actorName,
          reason,
          ...(isFixedRouteHandoff ? { fixedRoute: true } : {}),
          routeChain: nextRouteChain,
          routeHop: nextRouteHop,
        },
        onSettled: (res) => {
          if (isFixedRouteHandoff) {
            if (!res.ok) {
              recordEvent(
                kernel,
                actorRoomId,
                `⚠️ 固定路由移交至 ${targetName} 执行失败：${previewLine(res.preview) || "未知错误"}`,
                {
                  workspaceEvent: "workspace_result",
                  targetRoomId: target.id,
                  targetName,
                  fixedRoute: true,
                  routeChain: nextRouteChain,
                  routeHop: nextRouteHop,
                },
                host,
              );
            }
            return;
          }
          const activeSelfCheck = res.ok && hasActiveSelfCheck(kernel, target.id);
          const receipt = recordDispatchReceipt(kernel, {
            workerRoomId: target.id,
            fallbackSupervisorRoomId: actorRoomId,
            dispatchAtMs,
            ok: res.ok,
            preview: res.preview,
            phaseLabel: activeSelfCheck ? "detached_pending" : "initial",
            host,
          });
          try {
            const latestTarget = kernel.getRoom(target.id);
            if (
              latestTarget?.pendingDispatchReport &&
              latestTarget.pendingDispatchReport.dispatchAt === dispatchIso
            ) {
              if (activeSelfCheck) {
                kernel.updateRoom(target.id, {
                  pendingDispatchReport: {
                    ...latestTarget.pendingDispatchReport,
                    awaitingSelfCheck: true,
                  },
                });
              } else {
                kernel.updateRoom(target.id, { pendingDispatchReport: null });
              }
            }
          } catch {
            // ignore non-fatal pendingDispatchReport state cleanup error
          }
        },
      });
      return ok(
        isFixedRouteHandoff
          ? `已受理：已按固定路由同级移交至主管「${targetName}」（第 ${nextRouteHop}/${latestMaxHops} 跳，路由链：${routeChainLabels}），不绑定上下级汇报回执。`
          : `已受理：已派单给「${targetName}」，对方完工后会在直属主管房间留一行回执（不会唤醒你，需要时用 list 或查聊天查看）。`,
      );
    };

    if (askMode || overDailyBudget) {
      const targetName = roomLabel(target);
      void host
        .requestApproval({
          roomId: actorRoomId,
          toolName: "tedcub_workspace.dispatch",
          title: overDailyBudget
            ? `超额派单给 ${targetName}（今日第 ${todayDispatches + 1} 单，批准后今日免审）`
            : `派单给 ${targetName}`,
          detail: previewLine(instruction, 200),
          reason: overDailyBudget
            ? `${actorName} 今日已派单 ${todayDispatches}/${budget} 单，已达每日免审上限；批准后将立即派出本单，且今天剩余派单不再弹窗确认（明天自动恢复 ${budget} 单限额）。`
            : `${actorName} 想给 ${targetName} 派单`,
        })
        .then((res) => {
          if (res.allowed) {
            if (overDailyBudget && !hasDispatchDailyOverrideToday(kernel, actorRoomId)) {
              recordEvent(
                kernel,
                actorRoomId,
                `✅ 老板已批准超额派单：今日后续派单免审，明天自动恢复 ${budget} 单限额。`,
                { workspaceEvent: "dispatch_daily_override", budget },
                host,
              );
            }
            const r = run();
            if (!r.ok) {
              recordEvent(
                kernel,
                actorRoomId,
                `⚠️ 派单未执行：${r.text}`,
                { workspaceEvent: "workspace_result" },
                host,
              );
            }
          } else {
            recordEvent(
              kernel,
              actorRoomId,
              overDailyBudget
                ? `🚫 老板未批准超额派单给 ${targetName}，未执行。`
                : `🚫 老板未批准派单给 ${targetName}，未执行。`,
              { workspaceEvent: "workspace_result" },
              host,
            );
          }
        });
      return ok(
        overDailyBudget
          ? `今日派单已达免审上限（${todayDispatches}/${budget} 单），已弹出老板确认卡（派单给「${targetName}」；老板批准一次后，今日后续派单免审，明天自动恢复 ${budget} 单限额）。请先结束本轮，等待老板点击批准后自动执行。`
          : `已提交老板审批（派单给「${targetName}」），请先结束本轮；批准后会自动执行并在本房间留回执。`,
      );
    }
    return run();
  }

  if (action === "handoff") {
    const rawTargets = collectRawTargets(params);
    if (rawTargets.length === 0) {
      return fail("handoff 需要提供 target 或 targets（要交接的普通员工房间 id、搭档 id 或名字）。");
    }
    const resolvedTargets: VirtualRoom[] = [];
    const seenIds = new Set<string>();
    for (const raw of rawTargets) {
      const resolved = resolveTarget(kernel, raw);
      if (!resolved.room) {
        const cands = (resolved.candidates || []).slice(0, 6).map((r) => `${roomLabel(r)}(id=${r.id})`);
        return fail(
          cands.length > 0
            ? `目标「${raw}」不唯一，请用房间 id 重试。候选：${cands.join("、")}`
            : `未找到目标「${raw}」。`,
        );
      }
      const t = resolved.room;
      if (t.id === actorRoomId || !canOrganize(kernel, actorRoomId, t.id) || t.kind === "group") {
        return fail(`无权交接：「${roomLabel(t)}」。只能交接普通员工房间；主管、自己和群聊请交给老板。`);
      }
      if (!seenIds.has(t.id)) {
        seenIds.add(t.id);
        resolvedTargets.push(t);
      }
    }

    let newManager: VirtualRoom = actor;
    const rawToManager = String(params.toManager || "").trim();
    if (rawToManager) {
      const resolvedMgr = resolveTarget(kernel, rawToManager);
      if (!resolvedMgr.room) {
        const cands = (resolvedMgr.candidates || []).slice(0, 6).map((r) => `${roomLabel(r)}(id=${r.id})`);
        return fail(
          cands.length > 0
            ? `接收主管「${rawToManager}」不唯一，请用房间 id 重试。候选：${cands.join("、")}`
            : `未找到接收主管「${rawToManager}」。`,
        );
      }
      const cand = resolvedMgr.room;
      if (cand.kind === "group" || cand.deletedAt) {
        return fail(`「${roomLabel(cand)}」不是有效的单聊主管房间。`);
      }
      if (tierOfRoom(cand) !== "sudo") {
        return fail(
          `「${roomLabel(cand)}」尚未被老板升为主管（仍为员工），暂时无法作为直属主管接收交接。请老板先将其设为「主管」，或由其升职后自己执行 handoff。`,
        );
      }
      newManager = cand;
    }

    const newManagerName = roomLabel(newManager);
    const reason = String(params.reason || "").trim();
    const summaryNames = summarizeRoomNames(resolvedTargets);
    const fullListText = resolvedTargets.map((r) => `${roomLabel(r)} (${r.id})`).join("、");

    const doHandoff = (approvedByBoss: boolean): ToolRes => {
      const nowIso = new Date().toISOString();
      const handed: VirtualRoom[] = [];
      for (const target of resolvedTargets) {
        const latest = kernel.getRoom(target.id) || target;
        const prevSup =
          latest.supervisorRoomId && latest.supervisorRoomId !== newManager.id
            ? kernel.getRoom(latest.supervisorRoomId)
            : null;
        const prevSupName = prevSup ? roomLabel(prevSup) : undefined;
        const nextPendingReport = latest.pendingDispatchReport
          ? latest.pendingDispatchReport
          : hasActiveSelfCheck(kernel, latest.id)
            ? {
                requestedByRoomId: newManager.id,
                dispatchAt: nowIso,
                ...(reason ? { reason } : {}),
                awaitingSelfCheck: true,
              }
            : undefined;

        kernel.updateRoom(latest.id, {
          supervisorRoomId: newManager.id,
          supervisorAssignedAt: nowIso,
          pendingHandoffNotice: {
            ...(prevSup ? { fromRoomId: prevSup.id } : {}),
            ...(prevSupName ? { fromName: prevSupName } : {}),
            toRoomId: newManager.id,
            toName: newManagerName,
            ...(reason ? { reason } : {}),
            at: nowIso,
          },
          ...(nextPendingReport ? { pendingDispatchReport: nextPendingReport } : {}),
        });
        grantRoomRead(kernel, latest.id, newManager.id);
        noteInRoom(
          kernel,
          latest.id,
          `🔀 汇报线已交接给「${newManagerName}」：后续成果、进度与结单回执只向其汇报，不再通知原主管。`,
          host,
        );
        host.afterRoomMutation?.(latest.id, "updated");
        handed.push(latest);
      }

      const handedSummary = summarizeRoomNames(handed);
      const suffix = approvedByBoss ? "（老板已批准）" : "";
      const receipt = `🔀 已零阻塞交接 ${handed.length} 位成员至「${newManagerName}」${suffix}：${handedSummary}（在途派单与后续后台任务结单回执已自动改道新主管，不再通知原主管）。`;
      recordEvent(
        kernel,
        actorRoomId,
        receipt,
        {
          workspaceEvent: "workspace_result",
          targetRoomIds: handed.map((r) => r.id),
          targetRoomId: handed.length === 1 ? handed[0].id : undefined,
          targetName: handedSummary,
        },
        host,
      );
      if (newManager.id !== actorRoomId) {
        recordEvent(
          kernel,
          newManager.id,
          `🔀 已接收来自「${actorName}」交接的 ${handed.length} 位成员：${handedSummary}（其在途与后续后台任务回执将直接送达本房间）。`,
          {
            workspaceEvent: "workspace_result",
            targetRoomIds: handed.map((r) => r.id),
            targetRoomId: handed.length === 1 ? handed[0].id : undefined,
            targetName: handedSummary,
          },
          host,
        );
      }
      return ok(receipt);
    };

    if (askMode) {
      const title =
        resolvedTargets.length === 1
          ? `交接成员 ${roomLabel(resolvedTargets[0])} → ${newManagerName}`
          : `批量交接 ${resolvedTargets.length} 位成员 → ${newManagerName}`;
      const detail = [reason ? `原因：${reason}` : "", `清单：${fullListText}`].filter(Boolean).join("\n");
      void host
        .requestApproval({
          roomId: actorRoomId,
          toolName: "tedcub_workspace.handoff",
          title,
          detail,
          reason: `${actorName} 申请将 ${resolvedTargets.length} 位成员的汇报线及在途回执交接至「${newManagerName}」`,
        })
        .then((res) => {
          if (!res.allowed) {
            recordEvent(
              kernel,
              actorRoomId,
              `🚫 老板未批准交接 ${resolvedTargets.length} 位成员至「${newManagerName}」（${summaryNames}），未执行。`,
              { workspaceEvent: "workspace_result" },
              host,
            );
            return;
          }
          doHandoff(true);
        });
      return ok(
        `已提交 1 张汇总审批卡（交接 ${resolvedTargets.length} 位成员至「${newManagerName}」：${summaryNames}）。请先结束本轮，老板确认后将立即生效。`,
      );
    }

    return doHandoff(false);
  }

  if (action === "create") {
    const name = String(params.name || "").trim();
    if (!name) return fail("create 需要 name。");
    const selection = parseRoomLlmPreference(params.preferredLlm, host.supportsRoomLlmEffort);
    if ("error" in selection) return fail(selection.error);
    const doCreate = (): ToolRes => {
      const preferredLlm = selection.preference === undefined
        ? resolveCreatedEmployeeLlm(host.createdEmployeeDefaultLlm?.())
        : selection.preference ?? undefined;
      const persona = kernel.createPersona({
        name,
        role: params.role?.trim() || undefined,
        bio: params.bio?.trim() || undefined,
        systemPrompt: params.bio?.trim()
          ? `你是${name}。${params.role ? `职责：${params.role.trim()}。` : ""}分工边界：${params.bio.trim()}`
          : undefined,
      });
      const { room } = kernel.openDirectChatForPersona(persona.id, { preferredLlm });
      const nowIso = new Date().toISOString();
      // New hires are ALWAYS 员工: no supervisor pointer until first dispatch.
      const empPreset = host.createdEmployeeDefaultPreset?.();
      kernel.updateRoom(room.id, {
        ...(empPreset && empPreset !== "inherit"
          ? {
              authState: {
                preset: empPreset,
                updatedAt: nowIso,
              },
            }
          : {}),
      });
      host.afterRoomMutation?.(room.id, "created");
      const modelLabel = preferredLlm
        ? `${preferredLlm.mode} / ${preferredLlm.model}${preferredLlm.effort ? `（${preferredLlm.effort}）` : ""}`
        : "跟随全局默认";
      return ok(`已新建员工「${persona.name}」（房间 id=${room.id}），初始模型：${modelLabel}。可用 dispatch 给 TA 派活。`);
    };
    if (askMode) {
      void host
        .requestApproval({
          roomId: actorRoomId,
          toolName: "tedcub_workspace.create",
          title: `新建员工 ${name}`,
          detail: params.bio,
          reason: `${actorName} 想新建员工「${name}」`,
        })
        .then((res) => {
          const text = res.allowed ? doCreate().text : `🚫 老板未批准新建员工「${name}」。`;
          recordEvent(kernel, actorRoomId, text, { workspaceEvent: "workspace_result" }, host);
        });
      return ok("已提交老板审批（新建员工），请先结束本轮。");
    }
    return doCreate();
  }

  if (action === "organize") {
    const op = String(params.op || "").trim().toLowerCase();
    if (op === "hide" || op === "unhide") {
      return fail(
        '已下线 organize(op="hide"/"unhide")；从左侧栏隐藏请改用 action="trash"（统一移入回收站，可恢复），恢复请改用 action="restore"。',
      );
    }
    const resolved = resolveTarget(kernel, String(params.target || ""));
    if (!resolved.room) return fail("organize 需要唯一的 target（房间 id 或名字）。");
    const target = resolved.room;
    if (!canOrganize(kernel, actorRoomId, target.id)) return fail("无权整理该房间（主管之间互不干涉，群聊请由老板处理）。");
    if (target.kind === "group") return fail("群聊由老板自己整理。");
    switch (op) {
      case "pin":
      case "unpin":
        kernel.updateRoom(target.id, { pinned: op === "pin" });
        host.afterRoomMutation?.(target.id, "updated");
        break;
      case "rename": {
        const value = String(params.value || "").trim();
        if (!value) return fail("rename 需要 value。");
        kernel.updateRoom(target.id, { name: value });
        host.afterRoomMutation?.(target.id, "updated");
        break;
      }
      default:
        return fail("op 必须是 pin / unpin / rename。");
    }
    noteInRoom(
      kernel,
      target.id,
      `${actorName} 已${({ pin: "置顶", unpin: "取消置顶", rename: "改名" } as Record<string, string>)[op]}本房间。`,
      host,
    );
    return ok(`已完成：${op} → ${roomLabel(target)}`);
  }

  if (action === "trash" || action === "clear" || action === "delete") {
    const rawTargets = collectRawTargets(params);
    if (rawTargets.length === 0) {
      return fail(`${action} 需要提供 target 或 targets（房间 id、搭档 id 或名字）。`);
    }
    const resolvedTargets: VirtualRoom[] = [];
    const seenIds = new Set<string>();
    for (const raw of rawTargets) {
      const resolved = resolveTarget(kernel, raw);
      if (!resolved.room) {
        const cands = (resolved.candidates || []).slice(0, 6).map((r) => `${roomLabel(r)}(id=${r.id})`);
        return fail(
          cands.length > 0
            ? `目标「${raw}」不唯一，请用房间 id 重试。候选：${cands.join("、")}`
            : `未找到目标「${raw}」。`,
        );
      }
      const t = resolved.room;
      if (t.id === actorRoomId || !canOrganize(kernel, actorRoomId, t.id) || t.kind === "group") {
        return fail(`无权移入回收站：「${roomLabel(t)}」。只能操作普通员工房间；主管、自己和群聊请交给老板。`);
      }
      if (!seenIds.has(t.id)) {
        seenIds.add(t.id);
        resolvedTargets.push(t);
      }
    }

    const reason = String(params.reason || "").trim();
    const summaryNames = summarizeRoomNames(resolvedTargets);
    const fullListText = resolvedTargets.map((r) => `${roomLabel(r)} (${r.id})`).join("、");
    const doTrash = (approvedByBoss: boolean): ToolRes => {
      const moved: VirtualRoom[] = [];
      const failed: string[] = [];
      for (const t of resolvedTargets) {
        try {
          const p = primaryPersona(t);
          const keepInContacts = action === "clear" || p?.inContacts === true;
          if (keepInContacts) {
            kernel.clearRoomChat(t.id);
            host.afterRoomMutation?.(t.id, "cleared");
          } else {
            kernel.deleteRoom(t.id);
            host.afterRoomMutation?.(t.id, "deleted");
          }
          moved.push(t);
        } catch (err) {
          failed.push(`${roomLabel(t)}（${(err as Error).message}）`);
        }
      }
      const movedSummary = summarizeRoomNames(moved);
      const suffix = approvedByBoss ? "（老板已批准）" : "";
      const receipt =
        moved.length > 0
          ? `🗂️ 已将 ${moved.length} 个房间移入回收站${suffix}：${movedSummary}（随时可在「设置 → 回收站」一键恢复）。${
              failed.length > 0 ? ` 失败 ${failed.length} 个：${failed.join("、")}` : ""
            }`
          : `⚠️ 移入回收站失败：${failed.join("、") || "无有效目标"}`;
      recordEvent(
        kernel,
        actorRoomId,
        receipt,
        {
          workspaceEvent: "workspace_result",
          targetRoomIds: moved.map((r) => r.id),
          targetRoomId: moved.length === 1 ? moved[0].id : undefined,
          targetName: movedSummary,
        },
        host,
      );
      return moved.length > 0 ? ok(receipt) : fail(receipt);
    };

    if (askMode) {
      const title =
        resolvedTargets.length === 1
          ? `移入回收站：${roomLabel(resolvedTargets[0])}（可恢复）`
          : `批量移入回收站：${resolvedTargets.length} 个房间（可恢复）`;
      const detail = [reason ? `原因：${reason}` : "", `清单：${fullListText}`].filter(Boolean).join("\n");
      void host
        .requestApproval({
          roomId: actorRoomId,
          toolName: "tedcub_workspace.trash",
          title,
          detail,
          reason: `${actorName} 申请将 ${resolvedTargets.length} 个普通员工房间移入回收站（随时可恢复），需要你点头。`,
        })
        .then((res) => {
          if (!res.allowed) {
            recordEvent(
              kernel,
              actorRoomId,
              `🚫 老板未批准将 ${resolvedTargets.length} 个房间移入回收站（${summaryNames}），未执行。`,
              { workspaceEvent: "workspace_result" },
              host,
            );
            return;
          }
          doTrash(true);
        });
      return ok(
        `已提交 1 张汇总审批卡（共 ${resolvedTargets.length} 个房间：${summaryNames}）。请先结束本轮，老板确认后将整批移入回收站并在本房间留回执。`,
      );
    }

    return doTrash(false);
  }

  if (action === "restore") {
    const rawTargets = collectRawTargets(params);
    if (rawTargets.length === 0) {
      return fail("restore 需要提供 target 或 targets（回收站中的房间 id、搭档 id 或名字）。");
    }
    const trashRooms = kernel.listRecoverableTrashPaged({ limit: 200 }).deletedRooms;
    const resolvedTargets: VirtualRoom[] = [];
    const seenIds = new Set<string>();
    for (const raw of rawTargets) {
      const resolved = resolveFromPool(trashRooms, raw, true);
      if (!resolved.room) {
        const cands = (resolved.candidates || []).slice(0, 6).map((r) => `${roomLabel(r)}(id=${r.id})`);
        return fail(
          cands.length > 0
            ? `回收站目标「${raw}」不唯一，请用房间 id 重试。候选：${cands.join("、")}`
            : `回收站中未找到目标「${raw}」。`,
        );
      }
      const t = resolved.room;
      if (t.id === actorRoomId || t.kind === "group" || tierOfRoom(t) === "sudo") {
        return fail(`无权恢复：「${roomLabel(t)}」。只能恢复普通员工房间；主管和群聊请交给老板。`);
      }
      if (!seenIds.has(t.id)) {
        seenIds.add(t.id);
        resolvedTargets.push(t);
      }
    }

    const summaryNames = summarizeRoomNames(resolvedTargets);
    const fullListText = resolvedTargets.map((r) => `${roomLabel(r)} (${r.id})`).join("、");
    const reason = String(params.reason || "").trim();
    const doRestore = (approvedByBoss: boolean): ToolRes => {
      const restored: VirtualRoom[] = [];
      const failed: string[] = [];
      for (const t of resolvedTargets) {
        try {
          const res = kernel.restoreRoom(t.id);
          if (res.room) {
            host.afterRoomMutation?.(t.id, "restored");
            restored.push(res.room);
          } else {
            failed.push(`${roomLabel(t)}（恢复失败）`);
          }
        } catch (err) {
          failed.push(`${roomLabel(t)}（${(err as Error).message}）`);
        }
      }
      const restoredSummary = summarizeRoomNames(restored);
      const suffix = approvedByBoss ? "（老板已批准）" : "";
      const receipt =
        restored.length > 0
          ? `♻️ 已从回收站恢复 ${restored.length} 个房间${suffix}：${restoredSummary}。${
              failed.length > 0 ? ` 失败 ${failed.length} 个：${failed.join("、")}` : ""
            }`
          : `⚠️ 从回收站恢复失败：${failed.join("、") || "无有效目标"}`;
      recordEvent(
        kernel,
        actorRoomId,
        receipt,
        {
          workspaceEvent: "workspace_result",
          targetRoomIds: restored.map((r) => r.id),
          targetRoomId: restored.length === 1 ? restored[0].id : undefined,
          targetName: restoredSummary,
        },
        host,
      );
      return restored.length > 0 ? ok(receipt) : fail(receipt);
    };

    if (askMode) {
      const title =
        resolvedTargets.length === 1
          ? `从回收站恢复：${roomLabel(resolvedTargets[0])}`
          : `批量从回收站恢复：${resolvedTargets.length} 个房间`;
      const detail = [reason ? `原因：${reason}` : "", `清单：${fullListText}`].filter(Boolean).join("\n");
      void host
        .requestApproval({
          roomId: actorRoomId,
          toolName: "tedcub_workspace.restore",
          title,
          detail,
          reason: `${actorName} 申请从回收站恢复 ${resolvedTargets.length} 个普通员工房间，需要你点头。`,
        })
        .then((res) => {
          if (!res.allowed) {
            recordEvent(
              kernel,
              actorRoomId,
              `🚫 老板未批准从回收站恢复 ${resolvedTargets.length} 个房间（${summaryNames}），未执行。`,
              { workspaceEvent: "workspace_result" },
              host,
            );
            return;
          }
          doRestore(true);
        });
      return ok(
        `已提交 1 张汇总审批卡（恢复 ${resolvedTargets.length} 个房间：${summaryNames}）。请先结束本轮，老板确认后将整批恢复。`,
      );
    }

    return doRestore(false);
  }

  return fail(`不支持的 action="${action}"，可选：list | dispatch | handoff | create | organize | trash | restore`);
}
