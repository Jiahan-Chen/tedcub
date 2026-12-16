import { isWorkflowSubRoom, type Persona, type VirtualRoom } from "../../api";
import type {
  ComposerPluginContext,
  ComposerSuggestion,
  ComposerTriggerMatch,
  ComposerTriggerPlugin,
} from "../types";

function extractShortName(fullName: string): string {
  const cleaned = fullName.trim();
  const parts = cleaned.split(/\s*[·•・|\-—/]\s*/);
  return (parts[0] || cleaned).trim() || cleaned;
}

interface RecentMentionEntry {
  kind: "direct" | "group";
  persona?: Persona;
  room: VirtualRoom;
  fullName: string;
  shortName: string;
  updatedTs: number;
  pinnedTs: number;
  isPinned: boolean;
  isRunning: boolean;
}

function collectRecentMentionTargets(
  rooms: VirtualRoom[],
  runningRoomIds?: string[],
): RecentMentionEntry[] {
  const runningSet = new Set(runningRoomIds || []);
  const seenPersonaIds = new Set<string>();
  const seenRoomIds = new Set<string>();
  const entries: RecentMentionEntry[] = [];

  for (const room of rooms) {
    if (room.archived || room.deletedAt) continue;
    if (seenRoomIds.has(room.id)) continue;

    const updatedTs = Date.parse(room.updatedAt || room.createdAt || "") || 0;
    const isPinned = Boolean(room.pinned);
    const pinnedTs = Math.max(updatedTs, Date.parse(room.pinnedAt || "") || 0);
    // Only mark live streaming/active turns as `运行中` (not stale SOP runState.status)
    const isRunning = runningSet.has(room.id);

    if (room.kind === "group") {
      const groupName = (room.name || "").trim();
      if (!groupName) continue;
      seenRoomIds.add(room.id);
      entries.push({
        kind: "group",
        room,
        fullName: groupName,
        shortName: extractShortName(groupName),
        updatedTs,
        pinnedTs,
        isPinned,
        isRunning,
      });
      continue;
    }

    if (room.kind !== "direct") continue;
    // Never surface workflow stage sub-rooms in `@` mentions
    if (isWorkflowSubRoom(room)) continue;
    // Exclude auto-spawned ephemeral squad sub-rooms unless pinned or explicitly opened
    if (!isPinned && room.parentGroupId && !room.userInitiatedDirect) continue;
    const primary =
      room.personas.find((p) => p.id === room.primaryPersonaId) || room.personas[0];
    if (!primary) continue;
    if (primary.profileInitialized === false || primary.name === "新搭档" || primary.name === "New Partner") {
      continue;
    }
    if (
      !isPinned &&
      primary.inContacts !== true &&
      (primary.id.startsWith("persona_host_") ||
        (primary.systemPrompt || "").includes("<!-- tedcub:squad-delegate -->"))
    ) {
      continue;
    }
    if (seenPersonaIds.has(primary.id)) continue;
    seenPersonaIds.add(primary.id);
    seenRoomIds.add(room.id);

    entries.push({
      kind: "direct",
      persona: primary,
      room,
      fullName: primary.name,
      shortName: extractShortName(primary.name),
      updatedTs,
      pinnedTs,
      isPinned,
      isRunning,
    });
  }

  // Pinned rooms ALWAYS stay anchored at the top, followed by live-running rooms, then recent activity
  entries.sort((a, b) => {
    if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
    if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
    if (a.isPinned && b.isPinned && b.pinnedTs !== a.pinnedTs) {
      return b.pinnedTs - a.pinnedTs;
    }
    return b.updatedTs - a.updatedTs;
  });
  return entries;
}

export const personaMentionPlugin: ComposerTriggerPlugin = {
  id: "persona-mention",
  trigger: "@",
  headerText: "勾选对象 · @可调取其聊天记录",
  headerTextEn: "Select partners · @ shares their chat history",
  multiSelect: true,
  emptyText: (query) =>
    query
      ? `未找到名为「${query}」的搭档或群聊`
      : "先聊出几位搭档或协作群后，输入 @ 即可随时引入近期摘要",

  match(beforeCaret: string, caretIndex: number): ComposerTriggerMatch | null {
    const m = beforeCaret.match(/(?:^|[\s，。！？,.;:：()（）])@([^\s@]{0,24})$/);
    if (!m) return null;
    const query = m[1] || "";
    const tokenLen = query.length + 1; // "@" + query
    return {
      pluginId: this.id,
      trigger: "@",
      startIndex: caretIndex - tokenLen,
      query,
    };
  },

  getSuggestions(rawQuery: string, ctx: ComposerPluginContext): ComposerSuggestion[] {
    const q = rawQuery.trim().toLowerCase();
    const list: ComposerSuggestion[] = [];
    const addedPersonaIds = new Set<string>();

    const recentEntries = collectRecentMentionTargets(ctx.rooms, ctx.runningRoomIds);
    const shortNameCounts = new Map<string, number>();
    for (const e of recentEntries) {
      const k = e.shortName.toLowerCase();
      shortNameCounts.set(k, (shortNameCounts.get(k) || 0) + 1);
    }

    const pickInsertName = (fullName: string) => {
      const short = extractShortName(fullName);
      return (shortNameCounts.get(short.toLowerCase()) || 0) > 1 ? fullName : short;
    };

    // 1. Inside a group chat: `@所有人` + current group members come first
    if (ctx.isGroup && ctx.groupMembers.length > 0) {
      list.push({
        id: "mention_all",
        label: "所有人",
        insertText: "@所有人 ",
        sublabel: `并行交叉审核（${ctx.groupMembers.length} 位群成员独立给意见）`,
        avatar: "📢",
        badge: "群聊",
        disableMultiSelect: true,
      });
      for (const m of ctx.groupMembers) {
        if (m.profileInitialized === false || m.name === "新搭档") continue;
        addedPersonaIds.add(m.id);
        const insertName = pickInsertName(m.name);
        list.push({
          id: `group_member_${m.id}`,
          label: m.name,
          insertText: `@${insertName} `,
          sublabel: m.role || m.bio || "群成员",
          avatar: m.avatar || "🤖",
          badge: "群成员",
        });
      }
    }

    // 2. Pinned + running + all visible personas & collaboration groups (never truncated at 12)
    for (const entry of recentEntries) {
      if (ctx.currentRoomId && entry.room.id === ctx.currentRoomId) {
        continue;
      }
      if (entry.kind === "direct" && entry.persona) {
        if (addedPersonaIds.has(entry.persona.id)) continue;
        addedPersonaIds.add(entry.persona.id);

        const insertName = pickInsertName(entry.persona.name);
        const topicHint =
          entry.room.latestTopicSummary?.trim() ||
          entry.persona.bio?.trim() ||
          entry.persona.role ||
          "近期搭档";

        list.push({
          id: `persona_${entry.persona.id}`,
          label: entry.persona.name,
          insertText: `@${insertName} `,
          sublabel: topicHint,
          avatar: entry.persona.avatar || "🤖",
          pinned: entry.isPinned,
          searchText: [
            entry.persona.name,
            entry.persona.role || "",
            entry.persona.bio || "",
            entry.room.latestTopicSummary || "",
          ].join(" "),
          badge: entry.isPinned
            ? entry.isRunning
              ? "置顶 · 运行中"
              : "置顶"
            : entry.isRunning
              ? "运行中"
              : "接入摘要",
        });
      } else if (entry.kind === "group") {
        const insertName = pickInsertName(entry.fullName);
        let groupHint =
          entry.room.latestTopicSummary?.trim() ||
          entry.room.description?.trim() ||
          `协作群（${entry.room.personas.length} 人）`;
        const squadNodes = entry.room.squadState?.nodes || [];
        if (squadNodes.length > 0) {
          const doneCount = squadNodes.filter((n) => n.status === "done").length;
          const runCount = squadNodes.filter((n) => n.status === "running").length;
          const progressTag = `进度 ${doneCount}/${squadNodes.length}${runCount > 0 ? ` · ${runCount}运行中` : ""}`;
          groupHint = `${progressTag}${entry.room.latestTopicSummary ? ` · ${entry.room.latestTopicSummary}` : ""}`;
        }

        list.push({
          id: `group_${entry.room.id}`,
          label: entry.fullName,
          insertText: `@${insertName} `,
          sublabel: groupHint,
          avatar: entry.room.icon || "👥",
          pinned: entry.isPinned,
          searchText: [
            entry.fullName,
            entry.room.description || "",
            entry.room.latestTopicSummary || "",
            ...entry.room.personas.map((p) => p.name),
          ].join(" "),
          badge: entry.isPinned
            ? entry.isRunning
              ? "置顶 · 群运行中"
              : "置顶 · 群聊"
            : entry.isRunning
              ? "群·运行中"
              : "群聊摘要",
        });
      }
    }

    if (!q) return list;
    return list.filter(
      (c) =>
        c.label.toLowerCase().includes(q) ||
        c.sublabel.toLowerCase().includes(q) ||
        c.insertText.toLowerCase().includes(q) ||
        (c.searchText ? c.searchText.toLowerCase().includes(q) : false),
    );
  },
};
