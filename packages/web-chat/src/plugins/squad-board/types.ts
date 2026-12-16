import {
  isWorkflowSubRoom,
  type ExecutionStep,
  type InteractivePromptPayload,
  type PendingApprovalRequest,
  type Persona,
  type TaskPlanStep,
  type VirtualRoom,
} from "../../api";
import type { RightPaneTab } from "../right-pane-tabs";

export const SQUAD_BOARD_PLUGIN_ID = "squad-board" as const;
export const SQUAD_BOARD_TAB_ID = "plugin:squad-board" as const;
export const SQUAD_DELEGATE_MARKER = "<!-- tedcub:squad-delegate -->";

export interface SquadDelegateSpec {
  name: string;
  role: string;
  bio?: string;
  task: string;
  avatar?: string;
  dependsOn?: string[];
}

export interface GroupReviewAngleSpec {
  name: string;
  focus: string;
}

export interface GroupReviewPlanSpec {
  topic: string;
  angles: GroupReviewAngleSpec[];
}

export interface SquadRemoveSpec {
  name: string;
  reason?: string;
}

export interface SquadPlanSpec {
  mode?: "create" | "merge";
  autoExecute?: boolean;
  projectTitle: string;
  mainBrief: string;
  keepCompleted?: string[];
  delegates: SquadDelegateSpec[];
  removeMembers?: SquadRemoveSpec[];
}

export type SquadMemberRunStatus =
  | "pending"
  | "running"
  | "done"
  | "paused"
  | "skipped"
  | "error";

export interface SquadMemberRunState {
  specName: string;
  personaId?: string;
  personaName: string;
  personaAvatar: string;
  role: string;
  task: string;
  subRoomId?: string;
  status: SquadMemberRunStatus;
  liveText?: string;
  replyExcerpt?: string;
  fullReply?: string;
  error?: string;
  statusReason?: string;
  startedAt?: number;
  completedAt?: number;
}

export type SquadFlowPhase =
  | "idle"
  | "assembling"
  | "dispatching"
  | "summarizing"
  | "paused"
  | "done"
  | "error";

export interface SquadDispatchRunRecord {
  key: string;
  sourceRoomId: string;
  groupRoomId?: string;
  leadPersonaId?: string;
  projectTitle: string;
  mainBrief: string;
  phase: SquadFlowPhase;
  statusText: string;
  members: SquadMemberRunState[];
  removedMembers?: SquadRemoveSpec[];
  pausedAtIndex?: number; // >= 0: paused at member index; -1: paused during lead wrap-up
  pausedBy?: "group" | "member";
  pausedSubRoomId?: string;
  pausedMemberName?: string;
  activeSubRoomId?: string;
  activeStepIndex?: number;
  updatedAt: number;
}

export interface SquadLiveFlowSnapshot {
  recordKey: string;
  groupRoomId: string;
  phase: "assembling" | "dispatching" | "summarizing";
  activeBackendRoomId: string;
  activeRunId?: string;
  speaker: Persona | null;
  stepIndex: number; // 0-based for members, -1 for assembling/summarizing
  totalMembers: number;
  badgeText?: string;
  liveText: string;
  steps: ExecutionStep[];
  plan?: TaskPlanStep[];
  interactivePrompt?: InteractivePromptPayload | null;
  pendingApprovals?: PendingApprovalRequest[];
  startedAt: number;
}

export function isEphemeralSquadPersona(persona: Persona): boolean {
  return Boolean(persona.systemPrompt && persona.systemPrompt.includes(SQUAD_DELEGATE_MARKER));
}

export function isAutoConjuredHostPersona(persona: Persona): boolean {
  return persona.id.startsWith("persona_host_");
}

/**
 * Resolves the authoritative Lead (统筹) persona for a room, matching backend SopKernel logic:
 * 1. Explicit `liveLeadPersonaId` or `room.primaryPersonaId` or `room.squadState.leadPersonaId`
 * 2. Real non-host, non-delegate member when the group has squad-delegate members
 * 3. Existing host / coordinator role
 * 4. First member fallback
 */
export function resolveGroupLeadPersonaClient(
  room: VirtualRoom | null | undefined,
  liveLeadPersonaId?: string,
): Persona | null {
  if (!room || room.personas.length === 0) return null;
  const list = room.personas;
  const explicitIds = [
    liveLeadPersonaId,
    room.primaryPersonaId,
    room.squadState?.leadPersonaId,
  ].filter((id): id is string => Boolean(id));

  for (const id of explicitIds) {
    const found = list.find((p) => p.id === id && !isEphemeralSquadPersona(p));
    if (found) return found;
  }

  const hasDelegates = list.some(isEphemeralSquadPersona);
  if (hasDelegates) {
    const realLead = list.find(
      (p) => !isEphemeralSquadPersona(p) && !isAutoConjuredHostPersona(p),
    );
    if (realLead) return realLead;
  }

  const roleLead = list.find(
    (p) =>
      isAutoConjuredHostPersona(p) ||
      (p.role || "").includes("主理") ||
      (p.role || "").includes("主持") ||
      (p.role || "").includes("统筹"),
  );
  return roleLead || list[0] || null;
}

export function isGroupPipelineActiveOrPaused(
  room: VirtualRoom | null | undefined,
  hasPausedRecord?: boolean,
): boolean {
  if (hasPausedRecord) return true;
  const phase = room?.squadState?.phase;
  return (
    phase === "assembling" ||
    phase === "dispatching" ||
    phase === "summarizing" ||
    phase === "paused"
  );
}

/**
 * Matches backend `SopKernel.resolvePersonaMentionInGroup` boundary rules so frontend routing
 * and backend delegation never disagree on `@Name` / `@ShortName` mentions.
 *
 * Returns `null` when 2+ distinct targets are mentioned (one-shot multi-mention) or when only
 * external targets are mentioned, keeping the group's sticky `activePersonaId` intact.
 */
export function resolveExplicitMentionInGroupClient(
  room: VirtualRoom | null | undefined,
  userText: string,
  allRooms: VirtualRoom[] = [],
): Persona | null {
  if (!room || !userText || !userText.includes("@") || room.personas.length === 0) {
    return null;
  }
  const reserved = new Set(["所有人", "全体", "all"]);
  const tokenPairs: Array<{
    token: string;
    tokenLower: string;
    targetKey: string;
    groupMember?: Persona;
  }> = [];

  for (const p of room.personas) {
    const full = (p.name || "").trim();
    if (!full) continue;
    const short = (full.split(/\s*[·•・|\-—/]\s*/)[0] || full).trim();
    for (const tok of new Set([full, short])) {
      if (!tok || reserved.has(tok.toLowerCase())) continue;
      tokenPairs.push({
        token: tok,
        tokenLower: tok.toLowerCase(),
        targetKey: `member:${p.id}`,
        groupMember: p,
      });
    }
  }

  const memberIdSet = new Set(room.personas.map((p) => p.id));
  for (const r of allRooms) {
    if (r.archived || r.deletedAt || r.id === room.id) continue;
    if (r.kind === "group") {
      const gName = (r.name || "").trim();
      if (!gName) continue;
      const gShort = (gName.split(/\s*[·•・|\-—/]\s*/)[0] || gName).trim();
      for (const tok of new Set([gName, gShort])) {
        if (!tok || reserved.has(tok.toLowerCase())) continue;
        tokenPairs.push({
          token: tok,
          tokenLower: tok.toLowerCase(),
          targetKey: `group:${r.id}`,
        });
      }
      continue;
    }
    if (r.kind !== "direct") continue;
    if (isWorkflowSubRoom(r)) continue;
    if (r.parentGroupId && !r.userInitiatedDirect) continue;
    const primary = r.personas.find((p) => p.id === r.primaryPersonaId) || r.personas[0];
    if (!primary || memberIdSet.has(primary.id)) continue;
    if (primary.profileInitialized === false || primary.name === "新搭档" || primary.name === "New Partner") {
      continue;
    }
    const full = (primary.name || "").trim();
    const short = (full.split(/\s*[·•・|\-—/]\s*/)[0] || full).trim();
    for (const tok of new Set([full, short])) {
      if (!tok || reserved.has(tok.toLowerCase())) continue;
      tokenPairs.push({
        token: tok,
        tokenLower: tok.toLowerCase(),
        targetKey: `member:${primary.id}`,
      });
    }
  }

  tokenPairs.sort((a, b) => b.token.length - a.token.length);

  const matchedTargets = new Map<string, Persona | undefined>();
  const atRegex = /(?:^|(?<=[\s，。！？,.;:：()（）【】\[\]「」]))@([^\n@]{1,40})/g;
  let m: RegExpExecArray | null;
  while ((m = atRegex.exec(userText)) !== null) {
    const afterAt = (m[1] || "").trim();
    if (!afterAt) continue;
    const afterLower = afterAt.toLowerCase();
    const firstWord = afterLower.split(/[\s，。！？,.;:：]/)[0] || "";
    if (reserved.has(firstWord)) continue;

    for (const pair of tokenPairs) {
      if (afterLower.startsWith(pair.tokenLower)) {
        const isAsciiToken = /^[a-z0-9._-]+$/i.test(pair.token);
        const nextChar = afterAt.slice(pair.token.length, pair.token.length + 1);
        if (isAsciiToken && nextChar && /[a-z0-9_]/i.test(nextChar)) {
          continue;
        }
        if (!matchedTargets.has(pair.targetKey)) {
          matchedTargets.set(pair.targetKey, pair.groupMember);
        }
        break;
      }
    }
  }

  if (matchedTargets.size !== 1) {
    return null;
  }
  const onlyTarget = Array.from(matchedTargets.values())[0];
  return onlyTarget || null;
}

/**
 * Resolves who replies when the user speaks in a group WITHOUT `@`-mentioning anyone:
 * - Active/paused pipeline: coordinates through the Squad Lead (or auto-host fallback).
 * - Otherwise (manual group or idle/completed group): sticks to `room.activePersonaId`
 *   (the last `@`-mentioned or active member) so follow-ups feel like a seamless 1-on-1 chat.
 */
export function resolveGroupDefaultSpeakerClient(
  room: VirtualRoom | null | undefined,
  options?: { hasPausedRecord?: boolean; liveLeadPersonaId?: string },
): { persona: Persona | null; isPipelineCoordinated: boolean; shouldAutoHost: boolean } {
  if (!room || room.personas.length === 0) {
    return { persona: null, isPipelineCoordinated: false, shouldAutoHost: false };
  }
  const pipelineCoordinated = isGroupPipelineActiveOrPaused(room, options?.hasPausedRecord);
  if (pipelineCoordinated) {
    const resolvedLead = resolveGroupLeadPersonaClient(room, options?.liveLeadPersonaId);
    if (resolvedLead && !isAutoConjuredHostPersona(resolvedLead)) {
      return { persona: resolvedLead, isPipelineCoordinated: true, shouldAutoHost: false };
    }
    return { persona: null, isPipelineCoordinated: true, shouldAutoHost: true };
  }

  const stickyMember = room.personas.find(
    (p) => p.id === room.activePersonaId && !isAutoConjuredHostPersona(p),
  );
  if (stickyMember) {
    return { persona: stickyMember, isPipelineCoordinated: false, shouldAutoHost: false };
  }

  const isLegacyHostedOrSquad = Boolean(
    room.personas.some((p) => isEphemeralSquadPersona(p) || isAutoConjuredHostPersona(p)) ||
      room.primaryPersonaId,
  );
  if (isLegacyHostedOrSquad) {
    const resolvedLead = resolveGroupLeadPersonaClient(room, options?.liveLeadPersonaId);
    if (resolvedLead && !isAutoConjuredHostPersona(resolvedLead)) {
      return { persona: resolvedLead, isPipelineCoordinated: false, shouldAutoHost: false };
    }
    return { persona: null, isPipelineCoordinated: false, shouldAutoHost: true };
  }

  return {
    persona: room.personas[0] || null,
    isPipelineCoordinated: false,
    shouldAutoHost: false,
  };
}

const SHORT_EXECUTE_CONFIRM_RE =
  /^(?:开始|开始吧|开始执行|继续|继续吧|继续推进|确认|确认开始|确认执行|好的|好|行|可以|没问题|就这样|就按这个|按这个来|按这个推进|推进|执行|发车|动工|开工|go|start|proceed|confirm|ok|okay|yes|run|run\s+it|do\s+it|let'?s\s+go)[!！。.~～\s]*$/i;

/**
 * Recognizes short pure execution confirmations (like "开始" / "继续" / "go") so voice/chat users
 * can kick off a pending SquadDispatchCard directly by replying instead of hunting for a button.
 */
export function isShortExecuteConfirmation(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned || cleaned.length > 18) return false;
  return SHORT_EXECUTE_CONFIRM_RE.test(cleaned);
}

export function hasGroupActiveWorkflow(
  group: VirtualRoom | null | undefined,
  liveDispatch?: SquadDispatchRunRecord | null,
  liveSquadFlow?: SquadLiveFlowSnapshot | null,
): boolean {
  if (!group || (group.kind !== "group" && group.personas.length <= 1)) return false;
  if (group.squadState && group.squadState.nodes.length > 0) return true;
  if (liveDispatch && liveDispatch.groupRoomId === group.id && liveDispatch.members.length > 0) {
    return true;
  }
  if (liveSquadFlow && liveSquadFlow.groupRoomId === group.id) return true;
  if (group.personas.some(isEphemeralSquadPersona)) return true;
  return false;
}

export function resolveSquadWorkflowTargetGroup(
  activeRoom: VirtualRoom | null | undefined,
  allRooms: VirtualRoom[],
  options?: {
    preferredGroupRoomId?: string | null;
    latestRecordForActiveRoom?: SquadDispatchRunRecord | null;
    liveSquadFlowsByGroup?: Record<string, SquadLiveFlowSnapshot>;
  },
): VirtualRoom | null {
  if (!activeRoom) return null;
  if (isWorkflowSubRoom(activeRoom)) return null;
  if (activeRoom.kind === "group" || activeRoom.personas.length > 1) {
    return activeRoom;
  }
  const primaryId = activeRoom.primaryPersonaId || activeRoom.personas[0]?.id;
  const activeGroups = allRooms.filter(
    (r) => !r.archived && (r.kind === "group" || r.personas.length > 1),
  );
  const groupContainsPrimary = (g: VirtualRoom) =>
    Boolean(primaryId && g.personas.some((p) => p.id === primaryId));

  // 1. Prefer the exact group the user navigated from (if it has an active workflow)
  if (options?.preferredGroupRoomId) {
    const preferred = activeGroups.find(
      (g) => g.id === options.preferredGroupRoomId && groupContainsPrimary(g),
    );
    if (
      preferred &&
      hasGroupActiveWorkflow(
        preferred,
        options.latestRecordForActiveRoom,
        options.liveSquadFlowsByGroup?.[preferred.id],
      )
    ) {
      return preferred;
    }
  }
  // 2. Prefer the group from the latest squad run involving this member's sub-room
  const latestRec = options?.latestRecordForActiveRoom;
  if (latestRec?.groupRoomId) {
    const recGroup = activeGroups.find((g) => g.id === latestRec.groupRoomId);
    if (recGroup) return recGroup;
  }
  // 3. Most recently updated active group containing this member that actually has a workflow
  const workflowGroups = activeGroups
    .filter(
      (g) =>
        groupContainsPrimary(g) &&
        hasGroupActiveWorkflow(g, latestRec, options?.liveSquadFlowsByGroup?.[g.id]),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  if (workflowGroups.length > 0) {
    return workflowGroups[0];
  }
  if (activeRoom.parentGroupId) {
    const parent = allRooms.find((r) => r.id === activeRoom.parentGroupId) || null;
    if (
      parent &&
      hasGroupActiveWorkflow(parent, latestRec, options?.liveSquadFlowsByGroup?.[parent.id])
    ) {
      return parent;
    }
  }
  return null;
}

export function createSquadBoardTab(
  room?: VirtualRoom | null,
  language: "en" | "zh-CN" = "zh-CN",
): RightPaneTab {
  const isEn = language === "en";
  return {
    id: SQUAD_BOARD_TAB_ID,
    kind: "plugin",
    pluginId: SQUAD_BOARD_PLUGIN_ID,
    title: isEn ? "Task Map" : "任务脑图",
    subtitle: room
      ? isEn
        ? `Task map: ${room.name}`
        : `当前任务：${room.name}`
      : isEn
        ? "Main task and member progress"
        : "主任务与成员分工进度",
    openedAt: Date.now(),
  };
}
