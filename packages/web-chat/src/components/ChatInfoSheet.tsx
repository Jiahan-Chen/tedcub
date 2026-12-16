import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlarmClock,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  EyeOff,
  FileText,
  GitBranch,
  Megaphone,
  Minus,
  Pencil,
  Plus,
  Search,
  Settings2,
  Shield,
  Shuffle,
  Trash2,
  UserPlus,
  X,
} from "lucide-react";
import {
  createRandomPixelAvatar,
  isWorkflowSubRoom,
  type Persona,
  type VirtualRoom,
} from "../api";
import { useAppPreferences } from "../preferences";
import { formatSidebarListTime } from "../utils/chat-time";
import {
  isActiveRoomStatus,
  sortSidebarRooms,
  type RoomActivityStatus,
} from "../utils/room-status";
import {
  requestOpenRoom,
  resolveSupervisorForRoom,
} from "../utils/manager-registry";
import { PersonaAvatar } from "./PersonaAvatar";

type InfoSubView = "overview" | "pick_member" | "create_persona";

export function ChatInfoSheet({
  open = true,
  room,
  allPersonas,
  allRooms = [],
  roomStatusMap,
  typingRoomIds,
  activeTurnStartedAtByRoom,
  onClose,
  onOpenPersonaProfile,
  onAddPersonaToChat,
  onBatchAddPersonasToChat,
  onCreateAndAddPersona,
  onRemoveGroupMember,
  onUpdateGroupMeta,
  onTogglePin,
  onTogglePersonaContacts,
  onRequestDeleteRoom,
  onDissolveGroup,
  onOpenSearch,
  onOpenSummaryBaton,
  onTriggerGroupReview,
  onOpenSquadBoard,
  onOpenScheduler,
  onOpenRoomAuth,
  focusNameRequestSeq = 0,
}: {
  open?: boolean;
  room: VirtualRoom | null;
  allPersonas: Persona[];
  allRooms?: VirtualRoom[];
  roomStatusMap?: Record<string, RoomActivityStatus>;
  typingRoomIds?: string[];
  activeTurnStartedAtByRoom?: Record<string, number>;
  focusNameRequestSeq?: number;
  onClose?: () => void;
  onOpenPersonaProfile: (persona: Persona) => void;
  onAddPersonaToChat: (targetRoom: VirtualRoom, personaId: string) => Promise<void>;
  onBatchAddPersonasToChat?: (targetRoom: VirtualRoom, personaIds: string[]) => Promise<void>;
  onCreateAndAddPersona: (
    targetRoom: VirtualRoom,
    payload: { name: string; bio: string; avatar: string },
  ) => Promise<void>;
  onRemoveGroupMember: (roomId: string, personaId: string) => Promise<void>;
  onUpdateGroupMeta: (
    roomId: string,
    payload: { name?: string; sharedBrief?: string },
  ) => Promise<void>;
  onTogglePin: (room: VirtualRoom) => void;
  onTogglePersonaContacts?: (persona: Persona, nextInContacts: boolean) => Promise<void>;
  onRequestDeleteRoom: (room: VirtualRoom) => void;
  onDissolveGroup: (room: VirtualRoom) => void;
  onOpenSearch: () => void;
  onOpenSummaryBaton: () => void;
  onTriggerGroupReview: () => void;
  /** Provided only when the removable `squad-board` UI plugin is enabled */
  onOpenSquadBoard?: () => void;
  /** Provided only when the removable `scheduler` UI plugin is enabled */
  onOpenScheduler?: () => void;
  onOpenRoomAuth?: () => void;
}) {
  const { language } = useAppPreferences();
  const [subView, setSubView] = useState<InfoSubView>("overview");
  const [removingMode, setRemovingMode] = useState(false);
  const [groupSettingsExpanded, setGroupSettingsExpanded] = useState(false);

  // Subview: Pick members
  const [memberFilter, setMemberFilter] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  // Subview: Create new persona
  const [newName, setNewName] = useState("");
  const [newBio, setNewBio] = useState("");
  const [newAvatar, setNewAvatar] = useState(() => createRandomPixelAvatar("new"));
  const [busy, setBusy] = useState(false);
  const [contactToggleBusy, setContactToggleBusy] = useState(false);

  // Inline room name & group meta editing
  const [editingGroupName, setEditingGroupName] = useState(false);
  const [groupNameDraft, setGroupNameDraft] = useState("");
  const [editingNotice, setEditingNotice] = useState(false);
  const [noticeDraft, setNoticeDraft] = useState("");
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const lastHandledFocusSeqRef = useRef<number>(0);

  useEffect(() => {
    if (!open || !room) return;
    setSubView("overview");
    setRemovingMode(false);
    setGroupSettingsExpanded(false);
    setMemberFilter("");
    setSelectedIds([]);
    setEditingNotice(false);
    setGroupNameDraft(room.name);
    setNoticeDraft(room.sharedBrief || room.runState.goal || "");
    if (focusNameRequestSeq > 0 && focusNameRequestSeq !== lastHandledFocusSeqRef.current) {
      lastHandledFocusSeqRef.current = focusNameRequestSeq;
      setEditingGroupName(true);
      requestAnimationFrame(() => {
        nameInputRef.current?.focus();
        nameInputRef.current?.select();
      });
    } else {
      setEditingGroupName(false);
    }
  }, [open, room?.id, focusNameRequestSeq]);

  const isGroup = Boolean(room && (room.kind === "group" || room.personas.length > 1));
  const primaryDirectPersona = useMemo(() => {
    if (!room || isGroup) return null;
    const raw =
      room.personas.find((p) => p.id === room.primaryPersonaId) ||
      room.personas.find((p) => p.id === room.activePersonaId) ||
      room.personas[0] ||
      null;
    if (!raw) return null;
    // Prefer latest hydrated record from allPersonas so `inContacts` stays immediately reactive
    return allPersonas.find((p) => p.id === raw.id) || raw;
  }, [room, isGroup, allPersonas]);
  const canToggleDirectContact = Boolean(
    primaryDirectPersona &&
      primaryDirectPersona.profileInitialized !== false &&
      !primaryDirectPersona.id.startsWith("persona_host_") &&
      onTogglePersonaContacts,
  );

  const candidateMetaByPersonaId = useMemo(() => {
    const activeGroupIds = new Set(
      allRooms.filter((r) => r.kind === "group" && !r.archived).map((r) => r.id),
    );
    const typingRoomSet = new Set(typingRoomIds || []);
    const directRooms = allRooms.filter((r) => r.kind === "direct");
    const nonArchivedDirects = directRooms.filter((r) => !r.archived);
    const sortedActiveDirects = sortSidebarRooms(nonArchivedDirects, {
      roomStatusMap,
      typingRoomSet,
      activeStartedAtByRoom: activeTurnStartedAtByRoom,
    });

    const rankMap = new Map<
      string,
      { tier: number; order: number; room: VirtualRoom; activeStatus: RoomActivityStatus }
    >();

    // Tier 0: Exact visible outer chat-list direct rooms in exact sidebar order
    let tier0Idx = 0;
    for (const r of sortedActiveDirects) {
      if (isWorkflowSubRoom(r)) continue;
      const pid = r.primaryPersonaId || r.personas[0]?.id;
      if (!pid || rankMap.has(pid)) continue;
      const isPackedInActiveGroup = Boolean(r.parentGroupId && activeGroupIds.has(r.parentGroupId));
      if (!isPackedInActiveGroup) {
        const status =
          roomStatusMap?.[r.id] ?? (typingRoomSet.has(r.id) ? "typing" : "idle");
        rankMap.set(pid, { tier: 0, order: tier0Idx++, room: r, activeStatus: status });
      }
    }

    // Tier 1: Active direct rooms packed inside another group, keeping recency/heat order
    let tier1Idx = 0;
    for (const r of sortedActiveDirects) {
      if (isWorkflowSubRoom(r)) continue;
      const pid = r.primaryPersonaId || r.personas[0]?.id;
      if (!pid || rankMap.has(pid)) continue;
      const status =
        roomStatusMap?.[r.id] ?? (typingRoomSet.has(r.id) ? "typing" : "idle");
      rankMap.set(pid, { tier: 1, order: tier1Idx++, room: r, activeStatus: status });
    }

    // Tier 2: Archived direct rooms (fallback metadata)
    const archivedDirects = [...directRooms.filter((r) => r.archived)].sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
    let tier2Idx = 0;
    for (const r of archivedDirects) {
      const pid = r.primaryPersonaId || r.personas[0]?.id;
      if (!pid || rankMap.has(pid)) continue;
      rankMap.set(pid, { tier: 2, order: tier2Idx++, room: r, activeStatus: "idle" });
    }

    return rankMap;
  }, [allRooms, roomStatusMap, typingRoomIds, activeTurnStartedAtByRoom]);

  const availablePersonas = useMemo(() => {
    if (!room) return [];
    const base = allPersonas
      .filter(
        (p) =>
          p.profileInitialized !== false &&
          !p.id.startsWith("persona_host_") &&
          !(p.systemPrompt || "").includes("<!-- tedcub:squad-delegate -->") &&
          !room.personas.some((member) => member.id === p.id),
      )
      .sort((a, b) => {
        const metaA = candidateMetaByPersonaId.get(a.id);
        const metaB = candidateMetaByPersonaId.get(b.id);
        const tierA = metaA ? metaA.tier : 3;
        const tierB = metaB ? metaB.tier : 3;
        if (tierA !== tierB) return tierA - tierB;
        if (metaA && metaB) {
          if (metaA.order !== metaB.order) return metaA.order - metaB.order;
        }
        const tsA = Date.parse(a.updatedAt || a.createdAt || "") || 0;
        const tsB = Date.parse(b.updatedAt || b.createdAt || "") || 0;
        if (tsB !== tsA) return tsB - tsA;
        return a.name.localeCompare(b.name);
      });
    const q = memberFilter.trim().toLowerCase();
    if (!q) return base;
    return base.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        (p.role || "").toLowerCase().includes(q) ||
        (p.bio || "").toLowerCase().includes(q) ||
        (candidateMetaByPersonaId.get(p.id)?.room.latestTopicSummary || "")
          .toLowerCase()
          .includes(q),
    );
  }, [allPersonas, room, memberFilter, candidateMetaByPersonaId]);

  if (!open) return null;

  if (!room) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center bg-[#fafbfc] p-6 text-center">
        <div className="mx-auto max-w-xs rounded-2xl border border-dashed border-slate-200 bg-white/80 px-5 py-7">
          <div className="text-xs font-medium text-slate-700">当前未选中具体会话</div>
          <p className="mt-1.5 text-[11.5px] leading-relaxed text-slate-400">
            从左侧选择一个聊天窗口，或在草稿页发送首条消息后，即可在此管理搭档成员、组建群聊与查看设置。
          </p>
        </div>
      </div>
    );
  }

  const handleSaveGroupName = async () => {
    const trimmed = groupNameDraft.trim();
    setEditingGroupName(false);
    if (!trimmed || trimmed === room.name) return;
    await onUpdateGroupMeta(room.id, { name: trimmed });
  };

  const handleSaveNotice = async () => {
    const trimmed = noticeDraft.trim();
    setEditingNotice(false);
    await onUpdateGroupMeta(room.id, { sharedBrief: trimmed });
  };

  const toggleSelectMember = (personaId: string) => {
    setSelectedIds((prev) =>
      prev.includes(personaId) ? prev.filter((id) => id !== personaId) : [...prev, personaId],
    );
  };

  const handleConfirmPickedMembers = async () => {
    if (selectedIds.length === 0) return;
    setBusy(true);
    try {
      if (onBatchAddPersonasToChat) {
        await onBatchAddPersonasToChat(room, selectedIds);
      } else {
        for (const id of selectedIds) {
          await onAddPersonaToChat(room, id);
        }
      }
      setSelectedIds([]);
      setMemberFilter("");
      setSubView("overview");
    } finally {
      setBusy(false);
    }
  };

  const handleCreateNewSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setBusy(true);
    try {
      await onCreateAndAddPersona(room, {
        name: newName.trim(),
        bio: newBio.trim(),
        avatar: newAvatar.trim() || createRandomPixelAvatar(newName.trim()),
      });
      setNewName("");
      setNewBio("");
      setSubView("overview");
    } finally {
      setBusy(false);
    }
  };

  const directSupervisor = !isGroup ? resolveSupervisorForRoom(room, allRooms) : null;

  const subHeaderTitle =
    subView === "pick_member"
      ? isGroup
        ? "添加群成员"
        : "选择搭档建群"
      : "新捏一位搭档";

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[#fafbfc]">
      {/* Clean Subview Breadcrumb Bar (ONLY rendered inside drill-down subviews;
          top-level chrome tab strip & close button are unified in RightPaneHost) */}
      {subView !== "overview" && (
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-slate-200/75 bg-white px-3.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() =>
                setSubView(subView === "create_persona" ? "pick_member" : "overview")
              }
              title="返回上一层"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-900"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            <h2 className="truncate text-[13px] font-semibold text-slate-900">
              {subHeaderTitle}
            </h2>
          </div>

          {subView === "pick_member" && (
            <button
              type="button"
              onClick={() => {
                setNewAvatar(createRandomPixelAvatar(`new_${Date.now()}`));
                setSubView("create_persona");
              }}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-blue-50 px-2.5 py-1 text-[11.5px] font-medium text-blue-600 transition hover:bg-blue-100"
            >
              <UserPlus className="h-3.5 w-3.5" />
              <span>新捏一个</span>
            </button>
          )}
        </div>
      )}

      {/* ========================================================= */}
      {/* SUBVIEW 2: Full-Height Member Picker (Zero clutter below) */}
      {/* ========================================================= */}
      {subView === "pick_member" && (
        <div className="mx-auto flex min-h-0 w-full max-w-md flex-1 flex-col bg-white">
            {/* Search bar */}
            <div className="shrink-0 border-b border-slate-100 px-3.5 py-2.5">
              <div className="relative flex items-center">
                <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-slate-400" />
                <input
                  value={memberFilter}
                  onChange={(e) => setMemberFilter(e.target.value)}
                  placeholder="搜索已有搭档姓名或职责…"
                  className="w-full rounded-xl border border-slate-200/90 bg-slate-50/80 py-1.5 pl-8 pr-7 text-xs text-slate-800 outline-none transition focus:border-slate-400 focus:bg-white"
                />
                {memberFilter && (
                  <button
                    type="button"
                    onClick={() => setMemberFilter("")}
                    className="absolute right-2 text-slate-400 hover:text-slate-600"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>

            {/* Full-height scrollable candidate list */}
            <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2.5">
              {availablePersonas.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2.5 px-4 py-14 text-center">
                  <p className="text-xs leading-relaxed text-slate-400">
                    {memberFilter.trim()
                      ? "没有匹配的已有搭档"
                      : "暂无其他可拉入的已有搭档"}
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setNewName(memberFilter.trim());
                      setNewAvatar(createRandomPixelAvatar(memberFilter.trim() || "new"));
                      setSubView("create_persona");
                    }}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3.5 py-2 text-xs font-medium text-white transition hover:bg-slate-800"
                  >
                    <UserPlus className="h-3.5 w-3.5" />
                    <span>直接新捏一位搭档</span>
                  </button>
                </div>
              ) : (
                availablePersonas.map((p) => {
                  const checked = selectedIds.includes(p.id);
                  const meta = candidateMetaByPersonaId.get(p.id);
                  const directRoom = meta?.room;
                  const isLive = meta ? isActiveRoomStatus(meta.activeStatus) : false;
                  const rawTopic = directRoom?.latestTopicSummary?.trim();
                  const cleanedTopic = rawTopic
                    ? rawTopic
                        .replace(/^由首轮对话初始化[：:]\s*[「「"]?/, "")
                        .replace(/[」」"]$/, "")
                        .trim()
                    : "";
                  const subtitle = cleanedTopic || p.bio || p.role || "AI 搭档";
                  const timeLabel =
                    directRoom && !directRoom.archived
                      ? formatSidebarListTime(directRoom.updatedAt, language)
                      : "";
                  return (
                    <button
                      key={p.id}
                      type="button"
                      disabled={busy}
                      onClick={() => toggleSelectMember(p.id)}
                      className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition disabled:opacity-50 ${
                        checked
                          ? "bg-slate-900/[0.05] ring-1 ring-slate-900/15"
                          : "hover:bg-slate-50"
                      }`}
                    >
                      <span
                        className={`flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-md border transition ${
                          checked
                            ? "border-slate-900 bg-slate-900 text-white"
                            : "border-slate-300 bg-white"
                        }`}
                      >
                        {checked && <Check className="h-3 w-3" />}
                      </span>
                      <PersonaAvatar
                        avatar={p.avatar}
                        name={p.name}
                        unknown={p.profileInitialized === false}
                        className="h-9 w-9 shrink-0 rounded-xl"
                        emojiClassName="text-base"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-[13px] font-medium text-slate-900">
                            {p.name}
                          </span>
                          {isLive ? (
                            <span className="shrink-0 text-[10.5px] font-medium text-emerald-600">
                              {meta?.activeStatus === "waiting_approval" ? "待确认" : "处理中"}
                            </span>
                          ) : timeLabel ? (
                            <span className="shrink-0 text-[10.5px] text-slate-400">
                              {timeLabel}
                            </span>
                          ) : null}
                        </div>
                        <div className="truncate text-[11px] text-slate-500">
                          {subtitle}
                        </div>
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            {/* Bottom Sticky Confirm Bar */}
            <div className="shrink-0 border-t border-slate-100 bg-white p-3">
              <button
                type="button"
                disabled={busy || selectedIds.length === 0}
                onClick={() => void handleConfirmPickedMembers()}
                className="w-full rounded-xl bg-slate-900 py-2.5 text-xs font-medium text-white shadow-xs transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {busy
                  ? "正在处理…"
                  : selectedIds.length === 0
                    ? isGroup
                      ? "请勾选要加入本群的搭档"
                      : "请勾选搭档组建群聊"
                    : isGroup
                      ? `拉入本群（已选 ${selectedIds.length} 人）`
                      : `组建群聊（已选 ${selectedIds.length} 人）`}
              </button>
            </div>
          </div>
        )}

        {/* ========================================================= */}
        {/* SUBVIEW 3: Dedicated Full-Height Persona Creator          */}
        {/* ========================================================= */}
        {subView === "create_persona" && (
          <form
            onSubmit={handleCreateNewSubmit}
            className="mx-auto flex min-h-0 w-full max-w-md flex-1 flex-col justify-between bg-white p-4"
          >
            <div className="space-y-4">
              {/* Avatar preview & randomizer */}
              <div className="flex flex-col items-center gap-2 rounded-2xl border border-slate-100 bg-slate-50/70 py-4">
                <PersonaAvatar
                  avatar={newAvatar}
                  name={newName || "新"}
                  className="h-14 w-14 rounded-2xl shadow-xs"
                  emojiClassName="text-2xl"
                />
                <button
                  type="button"
                  onClick={() =>
                    setNewAvatar(createRandomPixelAvatar(`${newName || "new"}_${Date.now()}`))
                  }
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600 transition hover:bg-slate-50 hover:text-slate-900"
                >
                  <Shuffle className="h-3 w-3" />
                  <span>随机换像素头像</span>
                </button>
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-slate-700">
                  姓名与角色定位
                </label>
                <input
                  autoFocus
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="如：沈牧野 · 剪辑师"
                  required
                  className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs text-slate-900 outline-none transition focus:border-slate-400"
                />
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-slate-700">
                  职责与分工简介（可选）
                </label>
                <textarea
                  rows={4}
                  value={newBio}
                  onChange={(e) => setNewBio(e.target.value)}
                  placeholder="一句话交代这位搭档擅长什么、负责哪一环…"
                  className="w-full resize-none rounded-xl border border-slate-200 p-3 text-xs leading-relaxed text-slate-800 outline-none transition focus:border-slate-400"
                />
              </div>
            </div>

            <div className="pt-3">
              <button
                type="submit"
                disabled={busy || !newName.trim()}
                className="w-full rounded-xl bg-slate-900 py-2.5 text-xs font-medium text-white shadow-xs transition hover:bg-slate-800 disabled:opacity-40"
              >
                {busy
                  ? "创建中…"
                  : isGroup
                    ? "创建并拉进当前群聊"
                    : "创建并组建群聊"}
              </button>
            </div>
          </form>
        )}

        {/* ========================================================= */}
        {/* SUBVIEW 1: Default Clean Overview                         */}
        {/* ========================================================= */}
        {subView === "overview" && (
          <div className="flex-1 overflow-y-auto p-3.5">
            <div className="mx-auto min-h-[calc(100%+1px)] w-full max-w-md space-y-3">
            {/* 1. Room / Group Name Quick Edit Card (visible for both direct & group chats) */}
            <div className="rounded-2xl bg-white px-4 py-3 ring-1 ring-slate-200/70">
              <div className="flex items-center justify-between gap-2">
                <span className="shrink-0 text-[12px] font-medium text-slate-500">
                  {isGroup ? "群聊名称" : "聊天名称"}
                </span>
                {!editingGroupName ? (
                  <button
                    type="button"
                    onClick={() => {
                      setGroupNameDraft(room.name);
                      setEditingGroupName(true);
                      requestAnimationFrame(() => {
                        nameInputRef.current?.focus();
                        nameInputRef.current?.select();
                      });
                    }}
                    title="点击修改名称"
                    className="group/name flex min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-0.5 text-right text-[12.5px] font-medium text-slate-900 transition hover:bg-slate-50 hover:text-blue-600"
                  >
                    <span className="max-w-[180px] select-text truncate">{room.name}</span>
                    <Pencil className="h-3 w-3 shrink-0 text-slate-400 transition group-hover/name:text-blue-500" />
                  </button>
                ) : (
                  <div className="flex min-w-0 flex-1 items-center justify-end gap-1">
                    <input
                      ref={nameInputRef}
                      autoFocus
                      value={groupNameDraft}
                      onChange={(e) => setGroupNameDraft(e.target.value)}
                      onBlur={() => {
                        if (groupNameDraft.trim() && groupNameDraft.trim() !== room.name) {
                          void handleSaveGroupName();
                        } else {
                          setEditingGroupName(false);
                          setGroupNameDraft(room.name);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          void handleSaveGroupName();
                        }
                        if (e.key === "Escape") {
                          setEditingGroupName(false);
                          setGroupNameDraft(room.name);
                        }
                      }}
                      placeholder={isGroup ? "输入群聊名称…" : "输入聊天名称…"}
                      className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-900 outline-none focus:border-slate-500"
                    />
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => void handleSaveGroupName()}
                      title="保存名称"
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-slate-900 text-white transition hover:bg-slate-800"
                    >
                      <Check className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        setEditingGroupName(false);
                        setGroupNameDraft(room.name);
                      }}
                      onClick={() => {
                        setEditingGroupName(false);
                        setGroupNameDraft(room.name);
                      }}
                      title="取消"
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                )}
              </div>
              {directSupervisor && (
                <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-slate-100 pt-2.5">
                  <span className="shrink-0 text-[11.5px] text-slate-400">
                    {language === "en" ? "Supervisor" : "当前主管"}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      requestOpenRoom(directSupervisor.roomId);
                      onClose?.();
                    }}
                    title={language === "en" ? "Open supervisor chat" : "跳转到该主管对话"}
                    className="inline-flex max-w-[185px] items-center rounded-md bg-rose-50 px-2 py-0.5 text-[11px] font-medium text-rose-700 ring-1 ring-rose-200/80 transition hover:bg-rose-100"
                  >
                    <span className="truncate">{directSupervisor.name}</span>
                  </button>
                </div>
              )}
            </div>

            {/* 2. WeChat Avatar Grid (Members + `+` to drill into picker + `-` to remove) */}
            <div className="rounded-2xl bg-white p-4 ring-1 ring-slate-200/70">
              <div className="mb-3 flex items-center justify-between px-0.5">
                <span className="text-[11.5px] font-medium text-slate-500">
                  {isGroup ? `群聊成员 (${room.personas.length})` : "当前对话搭档"}
                </span>
              </div>
              <div className="grid grid-cols-4 gap-x-2 gap-y-3.5">
                {room.personas.map((member) => {
                  const isUnknown = !isGroup && member.profileInitialized === false;
                  return (
                    <div key={member.id} className="relative flex flex-col items-center">
                      <button
                        type="button"
                        onClick={() => {
                          if (removingMode) return;
                          onOpenPersonaProfile(member);
                        }}
                        title={`查看 ${member.name} 的名片`}
                        className="h-12 w-12 rounded-xl transition hover:scale-[1.03]"
                      >
                        <PersonaAvatar
                          avatar={member.avatar}
                          name={member.name}
                          unknown={isUnknown}
                          className="h-12 w-12 rounded-xl"
                          emojiClassName="text-xl"
                        />
                      </button>

                      {removingMode && isGroup && room.personas.length > 1 && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={async () => {
                            setBusy(true);
                            try {
                              await onRemoveGroupMember(room.id, member.id);
                            } finally {
                              setBusy(false);
                            }
                          }}
                          title={`移出 ${member.name}`}
                          className="absolute -right-0.5 -top-1 flex h-5 w-5 items-center justify-center rounded-full bg-rose-500 text-white shadow-xs hover:bg-rose-600"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      )}

                      <span className="mt-1.5 w-full truncate text-center text-[11px] text-slate-600">
                        {member.name}
                      </span>
                    </div>
                  );
                })}

                {/* `+` Invite / Create Group Button -> Opens Dedicated Full-Height Subview */}
                <div className="flex flex-col items-center">
                  <button
                    type="button"
                    onClick={() => {
                      setRemovingMode(false);
                      setSelectedIds([]);
                      setMemberFilter("");
                      setSubView("pick_member");
                    }}
                    title={isGroup ? "拉新成员进群" : "拉人建群"}
                    className="flex h-12 w-12 items-center justify-center rounded-xl border border-dashed border-slate-300 bg-slate-50/80 text-slate-500 transition hover:border-slate-400 hover:bg-slate-100 hover:text-slate-800"
                  >
                    <Plus className="h-5 w-5" />
                  </button>
                  <span className="mt-1.5 text-[11px] text-slate-400">
                    {isGroup ? "添加" : "建群"}
                  </span>
                </div>

                {/* `-` Remove Member Button (Group only, > 1 members) */}
                {isGroup && room.personas.length > 1 && (
                  <div className="flex flex-col items-center">
                    <button
                      type="button"
                      onClick={() => setRemovingMode((v) => !v)}
                      title={removingMode ? "完成移除" : "移除群成员"}
                      className={`flex h-12 w-12 items-center justify-center rounded-xl border border-dashed transition ${
                        removingMode
                          ? "border-rose-500 bg-rose-50 text-rose-600"
                          : "border-slate-300 bg-slate-50/80 text-slate-500 hover:border-slate-400 hover:bg-slate-100 hover:text-slate-800"
                      }`}
                    >
                      <Minus className="h-5 w-5" />
                    </button>
                    <span className="mt-1.5 text-[11px] text-slate-400">
                      {removingMode ? "完成" : "移出"}
                    </span>
                  </div>
                )}
              </div>
            </div>

            {/* 2. Group-Exclusive Collapsible Settings (Collapsed by default so overview stays compact) */}
            {isGroup && (
              <div className="overflow-hidden rounded-2xl bg-white ring-1 ring-slate-200/70">
                <button
                  type="button"
                  onClick={() => setGroupSettingsExpanded((v) => !v)}
                  className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left transition hover:bg-slate-50"
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <Settings2 className="h-4 w-4 shrink-0 text-slate-500" />
                    <span className="min-w-0">
                      <span className="block text-[13px] font-medium text-slate-800">
                        群聊专属设置
                      </span>
                      <span className="block truncate text-[11px] text-slate-400">
                        {room.sharedBrief
                          ? `主线公告：${room.sharedBrief}`
                          : "主线公告、全群会审与解散"}
                      </span>
                    </span>
                  </span>
                  {groupSettingsExpanded ? (
                    <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" />
                  ) : (
                    <ChevronRight className="h-4 w-4 shrink-0 text-slate-300" />
                  )}
                </button>

                {groupSettingsExpanded && (
                  <div className="divide-y divide-slate-100 border-t border-slate-100 bg-slate-50/40">
                    {/* Group Notice / Shared Brief */}
                    <div className="px-4 py-3">
                      <div className="mb-1 flex items-center justify-between">
                        <span className="text-xs font-medium text-slate-500">
                          群公告（主线共享简报）
                        </span>
                        {!editingNotice && (
                          <button
                            type="button"
                            onClick={() => {
                              setNoticeDraft(room.sharedBrief || room.runState.goal || "");
                              setEditingNotice(true);
                            }}
                            className="text-[11px] text-slate-400 hover:text-slate-700"
                          >
                            编辑
                          </button>
                        )}
                      </div>
                      {!editingNotice ? (
                        <p
                          onClick={() => {
                            setNoticeDraft(room.sharedBrief || room.runState.goal || "");
                            setEditingNotice(true);
                          }}
                          className="cursor-pointer text-xs leading-relaxed text-slate-600"
                        >
                          {room.sharedBrief ||
                            (room.runState.goal &&
                            room.runState.goal !== "等待明确本轮协作主题" &&
                            room.runState.goal !== "Awaiting collaboration topic"
                              ? room.runState.goal
                              : "点此补充本群主线目标，所有分线单聊自动共享该背景")}
                        </p>
                      ) : (
                        <div className="space-y-1.5">
                          <textarea
                            autoFocus
                            rows={3}
                            value={noticeDraft}
                            onChange={(e) => setNoticeDraft(e.target.value)}
                            placeholder="写下本群共同主线目标或约束…"
                            className="w-full resize-none rounded-lg border border-slate-300 bg-white p-2 text-xs leading-relaxed outline-none"
                          />
                          <div className="flex justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => setEditingNotice(false)}
                              className="rounded-lg px-2.5 py-1 text-[11px] text-slate-500 hover:bg-slate-100"
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleSaveNotice()}
                              className="rounded-lg bg-slate-900 px-2.5 py-1 text-[11px] text-white hover:bg-slate-800"
                            >
                              保存
                            </button>
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Group Cross-Review */}
                    <button
                      type="button"
                      onClick={() => {
                        onTriggerGroupReview();
                      }}
                      className="flex w-full items-center justify-between px-4 py-3 text-left text-[12.5px] text-slate-800 transition hover:bg-slate-100/70"
                    >
                      <span className="flex items-center gap-2.5">
                        <Megaphone className="h-4 w-4 text-indigo-500" />
                        <span>发起全群交叉审核</span>
                      </span>
                      <span className="text-[11px] text-slate-400">@所有人</span>
                    </button>

                    {/* Dissolve Group */}
                    <button
                      type="button"
                      onClick={() => {
                        onClose?.();
                        onDissolveGroup(room);
                      }}
                      className="flex w-full items-center justify-center gap-1.5 px-4 py-2.5 text-[12.5px] font-medium text-amber-600 transition hover:bg-amber-50/80"
                    >
                      <span>解散群聊</span>
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* 3. Chat Tools (Search, Summary Baton, and optional Squad Board plugin shortcut) */}
            <div className="divide-y divide-slate-100 rounded-2xl bg-white ring-1 ring-slate-200/70">
              <button
                type="button"
                onClick={() => {
                  onOpenSearch();
                }}
                className="flex w-full items-center justify-between px-4 py-3 text-left text-[13px] text-slate-800 transition hover:bg-slate-50"
              >
                <span className="flex items-center gap-2.5">
                  <Search className="h-4 w-4 text-slate-400" />
                  <span>查找聊天记录</span>
                </span>
                <ChevronRight className="h-4 w-4 text-slate-300" />
              </button>

              <button
                type="button"
                onClick={() => {
                  onOpenSummaryBaton();
                }}
                className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left transition hover:bg-slate-50"
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <FileText className="h-4 w-4 shrink-0 text-slate-500" />
                  <span className="min-w-0">
                    <span className="block text-[13px] font-medium text-slate-800">
                      {isGroup ? "群聊摘要 · 交接接力棒" : "对话摘要 · 交接接力棒"}
                    </span>
                    <span className="block truncate text-[11px] text-slate-400">
                      {isGroup
                        ? "可选主群屏或合并成员私聊总汇，支持随时刷新"
                        : "生成近期整体摘要与可交接接力棒，支持随时刷新"}
                    </span>
                  </span>
                </span>
                <ChevronRight className="h-4 w-4 shrink-0 text-slate-300" />
              </button>

              {onOpenScheduler && (
                <button
                  type="button"
                  onClick={() => {
                    onOpenScheduler();
                  }}
                  className="flex w-full items-center justify-between px-4 py-3 text-left text-[13px] text-slate-800 transition hover:bg-slate-50"
                >
                  <span className="flex items-center gap-2.5">
                    <AlarmClock className="h-4 w-4 text-amber-500" />
                    <span>定时提醒与执行</span>
                  </span>
                  <ChevronRight className="h-4 w-4 text-slate-300" />
                </button>
              )}

              {onOpenRoomAuth && (
                <button
                  type="button"
                  onClick={() => {
                    onOpenRoomAuth();
                  }}
                  className="flex w-full items-center justify-between px-4 py-3 text-left text-[13px] text-slate-800 transition hover:bg-slate-50"
                >
                  <span className="flex items-center gap-2.5">
                    <Shield className="h-4 w-4 text-emerald-600" />
                    <span>本聊天权限与目录</span>
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10.5px] font-medium text-slate-600">
                      {room.authState?.preset === "full-auto"
                        ? "全自动"
                        : room.authState?.preset === "workspace"
                          ? "审批执行"
                          : room.authState?.preset === "readonly"
                            ? "只读观察"
                            : "跟随默认"}
                    </span>
                    <ChevronRight className="h-4 w-4 text-slate-300" />
                  </span>
                </button>
              )}
            </div>

            {/* 4. WeChat Switches: Save to Contacts (1v1) + Pin Chat */}
            <div className="divide-y divide-slate-100 rounded-2xl bg-white ring-1 ring-slate-200/70">
              {canToggleDirectContact && primaryDirectPersona && (
                <div className="flex items-center justify-between gap-3 px-4 py-3">
                  <div className="min-w-0">
                    <div className="text-[13px] text-slate-800">添加到通讯录</div>
                    <div className="truncate text-[11px] text-slate-400">
                      {primaryDirectPersona.inContacts === true
                        ? "已收录至通讯录，关闭即移出"
                        : "临时会话搭档，开启后常驻通讯录"}
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    disabled={contactToggleBusy}
                    aria-checked={primaryDirectPersona.inContacts === true}
                    onClick={async () => {
                      if (!onTogglePersonaContacts || contactToggleBusy) return;
                      setContactToggleBusy(true);
                      try {
                        await onTogglePersonaContacts(
                          primaryDirectPersona,
                          primaryDirectPersona.inContacts !== true,
                        );
                      } finally {
                        setContactToggleBusy(false);
                      }
                    }}
                    className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition disabled:opacity-50 ${
                      primaryDirectPersona.inContacts === true ? "bg-emerald-500" : "bg-slate-200"
                    }`}
                  >
                    <span
                      className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition ${
                        primaryDirectPersona.inContacts === true
                          ? "translate-x-5"
                          : "translate-x-0.5"
                      }`}
                    />
                  </button>
                </div>
              )}
              <div className="flex items-center justify-between px-4 py-3">
                <span className="text-[13px] text-slate-800">置顶聊天</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(room.pinned)}
                  onClick={() => onTogglePin(room)}
                  className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition ${
                    room.pinned ? "bg-emerald-500" : "bg-slate-200"
                  }`}
                >
                  <span
                    className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition ${
                      room.pinned ? "translate-x-5" : "translate-x-0.5"
                    }`}
                  />
                </button>
              </div>
            </div>

            {/* 5. Hide / Move to Trash Action */}
            <div className="divide-y divide-slate-100 rounded-2xl bg-white ring-1 ring-slate-200/70">
              <button
                type="button"
                onClick={() => {
                  onRequestDeleteRoom(room);
                }}
                className="flex w-full items-center justify-center gap-1.5 px-4 py-3 text-[13px] font-medium text-slate-700 transition hover:bg-slate-50"
              >
                <EyeOff className="h-3.5 w-3.5" />
                <span>隐藏聊天</span>
              </button>
            </div>
            </div>
          </div>
        )}
    </div>
  );
}

export const ChatInfoTabContent = ChatInfoSheet;
