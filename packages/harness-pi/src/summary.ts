import { Agent } from "@mariozechner/pi-agent-core";
import type { AssistantMessage, Model } from "@mariozechner/pi-ai";
import {
  inferProjectRoot,
  isPlaceholderHotDecision,
  type ChatDatasetRecord,
  type ChatMessage,
  type ConversationSummaryBaton,
  type SopKernel,
  type VirtualRoom,
} from "@chat-sop/sop-kernel";
import { runAgyCliTurn } from "./gemini-cli.js";
import { runExternalCliTurn } from "./external-cli.js";
import type { ProviderPluginId } from "@chat-sop/provider-plugins";

export type SummaryScope = "room_only" | "group_with_members";

export interface SummarySourceStat {
  kind: "direct" | "group" | "member_direct";
  roomId: string;
  label: string;
  personaId?: string;
  personaName?: string;
  messageCount: number;
  startAt: string | null;
  endAt: string | null;
}

export interface SummaryMemberOption {
  personaId: string;
  name: string;
  avatar: string;
  role: string;
  directRoomId: string;
  directMessageCount: number;
}

export interface EnhancedSummaryBaton extends ConversationSummaryBaton {
  scope: SummaryScope;
  isGroup: boolean;
  generatedBy: "llm" | "local";
  modelUsed?: string;
  summaryMarkdown: string;
  handoffText: string;
  sources: SummarySourceStat[];
  availableMembers?: SummaryMemberOption[];
  cached?: boolean;
}

export interface GenerateSummaryOptions {
  scope?: SummaryScope;
  memberPersonaIds?: string[];
  forceRefresh?: boolean;
  mode?: "auto" | "fast";
  signal?: AbortSignal;
}

export interface SummaryLlmContext {
  mode: ProviderPluginId;
  apiProtocol: "anthropic-messages" | "openai-completions";
  baseUrl: string;
  apiKey: string;
  model: string;
  maxOutputTokens?: number;
}

interface SourceBundle {
  stat: SummarySourceStat;
  room: VirtualRoom;
  messages: ChatDatasetRecord[];
}

function formatClock(iso: string | null): string {
  if (!iso) return "-";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso.replace("T", " ").slice(0, 16);
  const d = new Date(ts);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

function cleanSnippet(raw: string, maxLen: number): string {
  const normalized = raw
    .replace(/```[\s\S]*?```/g, "[代码块]")
    .replace(/\s+/g, " ")
    .trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen)}…`;
}

/**
 * Preserves line breaks & bullet lists for LLM summarization while trimming giant code blocks,
 * so structured conclusions/checklists are never flattened into unreadable single lines.
 */
function formatForLlmTranscript(raw: string, maxLen: number): string {
  const normalized = raw
    .replace(/\r\n/g, "\n")
    .replace(/```[\s\S]*?```/g, (block) => (block.length > 360 ? "[代码块已省略]" : block))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen)}\n…(已截断)`;
}

/**
 * Maps high/medium reasoning-tier `agy` CLI models to their `-low` sibling for pure text
 * summarization (no tools needed), cutting latency from ~23s down to ~4-6s while staying
 * within the same model family.
 */
function resolveFastSummaryAgyModel(model: string): string {
  const m = (model || "gemini-4-hydrogen-low").trim();
  if (/(?:-(?:xhigh|high|medium))$/.test(m)) {
    return m.replace(/(?:-(?:xhigh|high|medium))$/, "-low");
  }
  return m;
}

function createAbortError(): Error {
  const err = new Error("摘要生成已取消");
  err.name = "AbortError";
  return err;
}

function loadChronologicalMessages(
  kernel: SopKernel,
  roomId: string,
  limit: number,
): ChatDatasetRecord[] {
  const rows = kernel.queryChatDataset({
    roomId,
    limit,
    includeDeleted: false,
  });
  return rows.filter((m) => m.role !== "system").reverse();
}

export interface PiModelConfig {
  apiProtocol: "anthropic-messages" | "openai-completions";
  baseUrl: string;
  model: string;
}

/**
 * Build a pi-ai Model descriptor, disabling `store` on non-official OpenAI endpoints
 * so local/third-party OpenAI-compatible gateways do not reject unknown `store` fields.
 */
export function buildPiModel(config: PiModelConfig, maxTokens = 16384): Model<any> {
  if (config.apiProtocol === "anthropic-messages") {
    return {
      id: config.model || "scaledown/toolcall:free",
      name: config.model || "scaledown/toolcall:free",
      api: "anthropic-messages",
      provider: "anthropic",
      baseUrl: config.baseUrl.replace(/\/v1\/?$/, "") || "http://127.0.0.1:8787",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200000,
      maxTokens,
    };
  }
  const resolvedBaseUrl = config.baseUrl || "https://api.openai.com/v1";
  const isOfficialOpenAi = /^https:\/\/api\.openai\.com(?:\/|$)/i.test(resolvedBaseUrl);
  return {
    id: config.model || "gpt-4o-mini",
    name: config.model || "gpt-4o-mini",
    api: "openai-completions",
    provider: "openai",
    baseUrl: resolvedBaseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens,
    ...(!isOfficialOpenAi ? { compat: { supportsStore: false } } : {}),
  };
}

function collectUniqueAssetLines(room: VirtualRoom, bundles: SourceBundle[], maxItems = 12): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const pushFrom = (r?: VirtualRoom) => {
    if (!r?.assets) return;
    for (const a of [...r.assets].reverse()) {
      const loc = (a.location || "").trim();
      if (!loc || seen.has(loc)) continue;
      seen.add(loc);
      out.push(`- ${a.label} (${a.kind}): ${loc}`);
      if (out.length >= maxItems) return;
    }
  };
  pushFrom(room);
  for (const b of bundles) {
    if (out.length >= maxItems) break;
    pushFrom(b.room);
  }
  return out;
}

function collectEffectiveDecisions(room: VirtualRoom, bundles: SourceBundle[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const pushDec = (raw?: string) => {
    const trimmed = (raw || "").trim();
    if (!trimmed || isPlaceholderHotDecision(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  pushDec(room.runState?.lastDecision);
  for (const b of bundles) {
    pushDec(b.room?.runState?.lastDecision);
  }
  return out;
}

function resolveActiveProjectRootForSummary(
  kernel: SopKernel,
  room: VirtualRoom,
  bundles: SourceBundle[],
): string | undefined {
  const mountAbs = kernel.getHubSnapshot().mounts.map((m) => m.absPath);
  const tryAssets = (r?: VirtualRoom): string | undefined => {
    for (const a of [...(r?.assets || [])].reverse()) {
      if ((a.kind === "file" || a.kind === "folder") && a.location?.startsWith("/")) {
        const root = inferProjectRoot(a.location, mountAbs);
        if (root) return root;
      }
    }
    return undefined;
  };
  const fromRoom = tryAssets(room);
  if (fromRoom) return fromRoom;
  for (const b of bundles) {
    const fromBundle = tryAssets(b.room);
    if (fromBundle) return fromBundle;
  }
  return undefined;
}

function buildLocalSummaryAndHandoff(
  room: VirtualRoom,
  scope: SummaryScope,
  bundles: SourceBundle[],
  totalCount: number,
  timeRange: { startAt: string | null; endAt: string | null },
  activeProjectRoot?: string,
): { summaryMarkdown: string; handoffText: string } {
  const isGroup = room.kind === "group" || room.personas.length > 1;
  const activeBundles = bundles.filter((b) => b.messages.length > 0);
  const scopeLabel =
    isGroup && scope === "group_with_members"
      ? `群主屏 + ${Math.max(0, bundles.length - 1)} 位成员私聊总汇`
      : isGroup
        ? "仅当前群聊主屏"
        : "当前单聊全貌";

  const summaryLines: string[] = [
    `## 对话整体摘要`,
    `- **来源**：${room.name}${isGroup ? `（${room.personas.length}人群 · ${scopeLabel}）` : ""}`,
    `- **覆盖范围**：${activeBundles.length} 份有效对话，共 ${totalCount} 条记录（${formatClock(timeRange.startAt)} ~ ${formatClock(timeRange.endAt)}）`,
  ];

  const goal = room.runState.goal?.trim();
  if (goal && goal !== "等待明确本轮协作主题" && goal !== "Awaiting collaboration topic") {
    summaryLines.push(`- **核心主题**：${goal}`);
  }
  if (activeProjectRoot) {
    summaryLines.push(`- **活跃项目根目录**：${activeProjectRoot}`);
  }
  const effectiveDecisions = collectEffectiveDecisions(room, bundles);
  if (effectiveDecisions.length > 0) {
    summaryLines.push(`- **已确认决策**：${effectiveDecisions.join(" ｜ ")}`);
  }
  if (room.sharedBrief?.trim()) {
    summaryLines.push(`- **共享约束 / 群公告**：${room.sharedBrief.trim()}`);
  }
  const assetLines = collectUniqueAssetLines(room, bundles, 10);
  if (assetLines.length > 0) {
    summaryLines.push("", "**关联文件与目录锚点（物理路径）**：", ...assetLines);
  }

  if (totalCount === 0) {
    summaryLines.push("", "当前选定范围内暂无有效对话记录，开始聊天后点击右上角「刷新」即可生成最新摘要。");
  } else {
    for (const bundle of activeBundles) {
      const userMsgs = bundle.messages.filter((m) => m.role === "user");
      const assistantMsgs = bundle.messages.filter((m) => m.role === "assistant");

      if (activeBundles.length > 1) {
        summaryLines.push(
          "",
          `### ${bundle.stat.label}（${bundle.messages.length} 条）`,
        );
      }

      if (userMsgs.length > 0) {
        summaryLines.push("", "**关键议题与提问**：");
        const pickCount = activeBundles.length > 1 ? 3 : 5;
        for (const u of userMsgs.slice(-pickCount)) {
          summaryLines.push(`- [${formatClock(u.createdAt)}] ${cleanSnippet(u.content, 120)}`);
        }
      }

      if (assistantMsgs.length > 0) {
        const latest = assistantMsgs[assistantMsgs.length - 1];
        const prev = assistantMsgs.length >= 2 ? assistantMsgs[assistantMsgs.length - 2] : null;
        summaryLines.push("", "**阶段性结论与产出**：");
        if (prev && activeBundles.length === 1) {
          summaryLines.push(
            `- ${prev.personaName || bundle.stat.label}：${cleanSnippet(prev.content, 240)}`,
          );
        }
        summaryLines.push(
          `- ${latest.personaName || bundle.stat.label}：${cleanSnippet(latest.content, activeBundles.length > 1 ? 320 : 520)}`,
        );
      }
    }
  }

  const summaryMarkdown = summaryLines.join("\n").trim();

  const handoffLines: string[] = [
    `【工作交接接力棒 · 可直接交给新搭档 / 跨项目继续推进】`,
    `来源会话：${room.name}${isGroup ? `（${scopeLabel}）` : ""}`,
    `涵盖来源：${activeBundles.length > 0 ? activeBundles.map((b) => `${b.stat.label}(${b.messages.length}条)`).join(" + ") : "暂无记录"}`,
    `时间跨度：${formatClock(timeRange.startAt)} ~ ${formatClock(timeRange.endAt)}（共 ${totalCount} 条）`,
    "",
    summaryMarkdown,
    "",
    "---",
    "【交接指引】",
    "你现在接手以上背景与全部已沉淀结论，无需重复已经讨论或排雷过的内容。请先用 1~2 句话确认你已理解当前进度，然后直接承接下一步推进：",
  ];

  return {
    summaryMarkdown,
    handoffText: handoffLines.join("\n").trim(),
  };
}

function buildLlmSynthesisPrompt(
  room: VirtualRoom,
  scope: SummaryScope,
  bundles: SourceBundle[],
  totalCount: number,
  timeRange: { startAt: string | null; endAt: string | null },
  activeProjectRoot?: string,
): string {
  const isGroup = room.kind === "group" || room.personas.length > 1;
  const activeBundles = bundles.filter((b) => b.messages.length > 0);
  const perSourceBudget = Math.max(1800, Math.floor(11000 / Math.max(1, activeBundles.length)));

  const transcriptBlocks: string[] = [];
  for (const bundle of activeBundles) {
    const lines: string[] = [
      `--- 来源：${bundle.stat.label}（共 ${bundle.messages.length} 条，${formatClock(bundle.stat.startAt)} ~ ${formatClock(bundle.stat.endAt)}） ---`,
    ];
    let usedChars = 0;
    const picked: string[] = [];
    const msgCount = bundle.messages.length;
    // Adaptive per-message limit: never chop a 1,500-char reply to 480 chars when budget is abundant!
    const adaptivePerMsgCap = Math.max(
      700,
      Math.min(4000, Math.floor((perSourceBudget / Math.max(1, Math.min(msgCount, 6))) * 1.15)),
    );
    // Walk newest-first so we never drop the latest turns when budgeting
    for (let i = bundle.messages.length - 1; i >= 0; i -= 1) {
      const m = bundle.messages[i];
      const speaker = m.role === "user" ? "用户" : m.personaName || bundle.stat.label;
      const remaining = perSourceBudget - usedChars;
      if (remaining <= 160 && picked.length >= 2) {
        break;
      }
      const msgCap =
        picked.length < 2
          ? Math.min(4200, Math.max(adaptivePerMsgCap, remaining - 80))
          : Math.min(adaptivePerMsgCap, Math.max(480, remaining - 80));
      const body = formatForLlmTranscript(m.content, Math.max(360, msgCap));
      const line = `[${formatClock(m.createdAt)}] ${speaker}:\n${body}`;
      if (usedChars + line.length > perSourceBudget && picked.length >= 2) {
        break;
      }
      picked.push(line);
      usedChars += line.length;
    }
    picked.reverse();
    lines.push(...picked);
    transcriptBlocks.push(lines.join("\n"));
  }

  const promptAssets = collectUniqueAssetLines(room, bundles, 12);
  const effectiveDecisions = collectEffectiveDecisions(room, bundles);
  const metaLines = [
    `会话名称：${room.name}`,
    `会话类型：${isGroup ? (scope === "group_with_members" ? `群聊总汇（主群屏 + ${Math.max(0, bundles.length - 1)} 位成员私聊）` : "群聊主屏") : "1对1 单聊"}`,
    `时间跨度：${formatClock(timeRange.startAt)} ~ ${formatClock(timeRange.endAt)}（共 ${totalCount} 条消息）`,
    room.runState.goal &&
    room.runState.goal !== "等待明确本轮协作主题" &&
    room.runState.goal !== "Awaiting collaboration topic"
      ? `当前主题：${room.runState.goal}`
      : "",
    activeProjectRoot ? `活跃项目根目录（务必原样保留）：${activeProjectRoot}` : "",
    effectiveDecisions.length > 0 ? `已记录决策（务必原样保留）：${effectiveDecisions.join(" ｜ ")}` : "",
    room.sharedBrief ? `共享约束/群公告：${room.sharedBrief}` : "",
    ...(promptAssets.length > 0
      ? ["关联文件/目录绝对路径（务必原样保留在交接棒中，避免下个搭档重复搜索）：", ...promptAssets]
      : []),
  ].filter(Boolean);

  return [
    "你是一位极其精炼、客观的工作交接与会议纪要专家。",
    "严禁调用任何文件读取、终端或联网工具，仅根据下方提供的对话记录直接提炼输出。",
    "",
    "请严格按下面两个分隔标记输出中文内容（不要输出多余寒暄）：",
    "",
    "<<<SUMMARY>>>",
    "在这里输出「整体摘要」（Markdown 格式，控制在 250~500 字）：",
    "1. 核心目标与背景（1~2 句）",
    "2. 已确认的结论 / 产出 / 排雷项（条理分明，保留关键名称、路径或数字）",
    isGroup && scope === "group_with_members"
      ? "3. 各参与成员的核心贡献与视角汇总（简洁列出每位有记录成员的关键要点）"
      : "3. 当前进展与待推进事项（未决问题 / 下一步动作）",
    "",
    "<<<HANDOFF>>>",
    "在这里输出「完整明文交接接力棒」（纯文本/轻 Markdown，可直接复制发给新员工、别的 AI 或跨项目无缝续聊）：",
    "- 像资深员工离职/换班交接一样，把背景定位、已做完的事、已踩过的坑/排除项、关键资产或文档线索、未完成缺口一次说清；",
    "- 结尾附一句清晰的交接开场指令（如“请基于以上交接上下文，直接继续推进……”）。",
    "",
    "=== 会话元信息 ===",
    ...metaLines,
    "",
    "=== 原始对话记录 ===",
    ...transcriptBlocks,
  ].join("\n");
}

function parseLlmSummaryOutput(
  rawText: string,
  fallback: { summaryMarkdown: string; handoffText: string },
): { summaryMarkdown: string; handoffText: string } {
  const cleaned = rawText.trim();
  if (!cleaned) return fallback;

  const summaryMarker = "<<<SUMMARY>>>";
  const handoffMarker = "<<<HANDOFF>>>";
  const sIdx = cleaned.indexOf(summaryMarker);
  const hIdx = cleaned.indexOf(handoffMarker);

  if (sIdx >= 0 && hIdx > sIdx) {
    const summaryPart = cleaned.slice(sIdx + summaryMarker.length, hIdx).trim();
    const handoffPart = cleaned.slice(hIdx + handoffMarker.length).trim();
    if (summaryPart && handoffPart) {
      return {
        summaryMarkdown: summaryPart,
        handoffText: handoffPart,
      };
    }
  }

  if (hIdx >= 0) {
    const before = cleaned.slice(0, hIdx).replace(summaryMarker, "").trim();
    const after = cleaned.slice(hIdx + handoffMarker.length).trim();
    if (before && after) {
      return { summaryMarkdown: before, handoffText: after };
    }
  }

  // Graceful single-block wrap when model ignored markers
  const body = cleaned.replace(summaryMarker, "").replace(handoffMarker, "").trim();
  return {
    summaryMarkdown: body,
    handoffText: [
      "【工作交接接力棒 · 可直接交给新搭档 / 跨项目继续推进】",
      "",
      body,
      "",
      "---",
      "请基于以上交接上下文，直接承接并继续推进下一步工作：",
    ].join("\n"),
  };
}

async function runLlmSynthesis(
  prompt: string,
  llmConfig: SummaryLlmContext,
  signal?: AbortSignal,
): Promise<{ text: string; modelUsed: string } | null> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  if (llmConfig.mode === "demo") return null;

  if (llmConfig.mode === "gemini-cli") {
    const summaryModel = resolveFastSummaryAgyModel(llmConfig.model || "gemini-4-hydrogen-low");
    const res = await runAgyCliTurn({
      model: summaryModel,
      effort: "low",
      prompt,
      existingSessionId: undefined,
      timeoutMs: 45_000,
      signal,
    });
    if (signal?.aborted || res.aborted) {
      throw createAbortError();
    }
    if (res.ok && res.text.trim()) {
      return { text: res.text.trim(), modelUsed: summaryModel };
    }
    return null;
  }

  if (
    llmConfig.mode === "claude-cli" ||
    llmConfig.mode === "codex-cli" ||
    llmConfig.mode === "opencode-cli"
  ) {
    const res = await runExternalCliTurn(llmConfig.mode, {
      model: llmConfig.model || "",
      prompt,
      existingSessionId: undefined,
      timeoutMs: 45_000,
      signal,
    });
    if (signal?.aborted || res.aborted) {
      throw createAbortError();
    }
    if (res.ok && res.text.trim()) {
      return { text: res.text.trim(), modelUsed: llmConfig.model || llmConfig.mode };
    }
    return null;
  }

  const useLive =
    (llmConfig.mode === "ninerouter" ||
      llmConfig.mode === "zengate" ||
      llmConfig.mode === "ollama" ||
      llmConfig.mode === "openai-compatible") &&
    Boolean(llmConfig.baseUrl) &&
    Boolean(llmConfig.apiKey);
  if (!useLive) return null;

  const limit = llmConfig.maxOutputTokens;
  const summaryMaxTokens = limit !== undefined && Number.isSafeInteger(limit) && limit > 0
    ? Math.min(limit, 8192)
    : 8192;
  const model = buildPiModel(llmConfig, summaryMaxTokens);
  const agent = new Agent({
    sessionId: `summary:${Date.now()}`,
    initialState: {
      systemPrompt:
        "你是一位精炼的对话摘要与工作交接专家。请严格按用户要求输出，不编造事实，不输出多余寒暄。",
      model,
      thinkingLevel: "off",
      tools: [],
      messages: [],
    },
    getApiKey: () => llmConfig.apiKey,
  });

  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), 35_000);
  const onAbort = () => {
    try {
      agent.abort();
    } catch {
      // ignore
    }
  };
  timeoutController.signal.addEventListener("abort", onAbort, { once: true });
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await agent.prompt(prompt);
    if (signal?.aborted) {
      throw createAbortError();
    }
    const assistants = agent.state.messages.filter(
      (m): m is AssistantMessage => m.role === "assistant",
    );
    const last = assistants[assistants.length - 1];
    if (!last || last.errorMessage) return null;
    const text = last.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join("\n")
      .trim();
    if (!text) return null;
    return { text, modelUsed: llmConfig.model };
  } catch (err) {
    if (signal?.aborted || (err as Error)?.name === "AbortError") {
      throw createAbortError();
    }
    return null;
  } finally {
    clearTimeout(timer);
    timeoutController.signal.removeEventListener("abort", onAbort);
    signal?.removeEventListener("abort", onAbort);
  }
}

function extractBrowserAnchorLine(messages: ChatMessage[]): string {
  const usedBrowserTools = messages.some((m) =>
    (m.meta?.toolCalls || []).some((tc) =>
      /agentlimb|browser|tabs_context|navigate|javascript_eval|read_page/i.test(tc.name || ""),
    ),
  );
  if (!usedBrowserTools) return "";

  const profiles = new Set<string>();
  const urls = new Set<string>();
  for (const m of messages) {
    const candidates: string[] = [];
    for (const tc of m.meta?.toolCalls || []) {
      if (tc.summary) candidates.push(tc.summary);
    }
    if (m.content) candidates.push(m.content);
    for (const text of candidates) {
      for (const pm of text.matchAll(
        /(?:browser|profile(?:Id)?)\s*[:=]\s*["']?([A-Za-z0-9_.-]{2,48})["']?/gi,
      )) {
        const val = pm[1]?.trim();
        if (val && !/^(?:true|false|null|undefined|string|object)$/i.test(val)) {
          profiles.add(val);
        }
      }
      for (const um of text.matchAll(/https?:\/\/[^\s"'`<>|）)】》,;，；]{4,180}/gi)) {
        const cleanUrl = um[0].replace(/[.,;:!?)]+$/, "");
        if (cleanUrl && !/^https?:\/\/(?:www\.)?w3\.org\b/i.test(cleanUrl)) {
          urls.add(cleanUrl);
        }
      }
    }
  }

  const parts: string[] = [];
  const latestProfile = Array.from(profiles).slice(-1)[0];
  if (latestProfile) parts.push(`profile=${latestProfile}`);
  const recentUrls = Array.from(urls).slice(-3);
  if (recentUrls.length > 0) parts.push(recentUrls.join(" ; "));
  return parts.length > 0 ? `已确认浏览器锚点：${parts.join(" | ")}` : "";
}

export class ConversationSummaryService {
  private cache = new Map<string, { signature: string; baton: EnhancedSummaryBaton }>();

  async generate(
    kernel: SopKernel,
    roomId: string,
    llmConfig: SummaryLlmContext,
    options: GenerateSummaryOptions = {},
  ): Promise<EnhancedSummaryBaton> {
    const room = kernel.getRoom(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }

    const isGroup = room.kind === "group" || room.personas.length > 1;
    const requestedScope: SummaryScope =
      isGroup && options.scope === "group_with_members" ? "group_with_members" : "room_only";
    const mode = options.mode === "fast" ? "fast" : "auto";

    const bundles: SourceBundle[] = [];
    const mainMessages = loadChronologicalMessages(kernel, room.id, 80);
    bundles.push({
      room,
      messages: mainMessages,
      stat: {
        kind: isGroup ? "group" : "direct",
        roomId: room.id,
        label: isGroup ? `主群聊 · ${room.name}` : room.name,
        messageCount: mainMessages.length,
        startAt: mainMessages[0]?.createdAt ?? null,
        endAt: mainMessages[mainMessages.length - 1]?.createdAt ?? null,
      },
    });

    let availableMembers: SummaryMemberOption[] | undefined;
    let selectedMemberIds: string[] = [];

    if (isGroup) {
      // Read-only lookup via listRooms() so opening/refreshing summary NEVER mutates SQLite
      // by creating ghost empty direct rooms for auto-conjured hosts or unchatted members.
      const allRooms = kernel.listRooms();
      const directRoomByPersona = new Map<string, VirtualRoom>();
      for (const r of allRooms) {
        if (r.kind !== "direct") continue;
        const pid = r.primaryPersonaId || r.personas[0]?.id;
        if (pid && !directRoomByPersona.has(pid)) {
          directRoomByPersona.set(pid, r);
        }
      }

      availableMembers = [];
      const memberBundlesById = new Map<string, SourceBundle>();

      for (const persona of room.personas) {
        const directRoom = directRoomByPersona.get(persona.id);
        const msgs = directRoom ? loadChronologicalMessages(kernel, directRoom.id, 40) : [];
        availableMembers.push({
          personaId: persona.id,
          name: persona.name,
          avatar: persona.avatar,
          role: persona.role,
          directRoomId: directRoom?.id || "",
          directMessageCount: msgs.length,
        });
        memberBundlesById.set(persona.id, {
          room: directRoom || room,
          messages: msgs,
          stat: {
            kind: "member_direct",
            roomId: directRoom?.id || `member_no_direct_${persona.id}`,
            label: `${persona.name} 私聊`,
            personaId: persona.id,
            personaName: persona.name,
            messageCount: msgs.length,
            startAt: msgs[0]?.createdAt ?? null,
            endAt: msgs[msgs.length - 1]?.createdAt ?? null,
          },
        });
      }

      if (requestedScope === "group_with_members") {
        const explicitIds = Array.isArray(options.memberPersonaIds)
          ? options.memberPersonaIds.filter((id) => memberBundlesById.has(id))
          : null;
        selectedMemberIds =
          explicitIds !== null ? explicitIds : room.personas.map((p) => p.id).filter((id) => memberBundlesById.has(id));
        for (const pid of selectedMemberIds) {
          const b = memberBundlesById.get(pid);
          if (b) bundles.push(b);
        }
      }
    }

    const effectiveScope: SummaryScope =
      isGroup && requestedScope === "group_with_members" && selectedMemberIds.length > 0
        ? "group_with_members"
        : "room_only";

    const allTimestamps: number[] = [];
    let totalMessages = 0;
    const sigParts: string[] = [
      room.updatedAt || "",
      mode,
      `${llmConfig.mode}:${llmConfig.model}`,
    ];

    for (const b of bundles) {
      totalMessages += b.messages.length;
      const last = b.messages[b.messages.length - 1];
      sigParts.push(`${b.stat.roomId}:${b.messages.length}:${last?.id || "none"}:${last?.createdTs || 0}`);
      for (const m of b.messages) {
        if (Number.isFinite(m.createdTs) && m.createdTs > 0) {
          allTimestamps.push(m.createdTs);
        }
      }
    }

    const startAt =
      allTimestamps.length > 0 ? new Date(Math.min(...allTimestamps)).toISOString() : null;
    const endAt =
      allTimestamps.length > 0 ? new Date(Math.max(...allTimestamps)).toISOString() : null;
    const timeRange = { startAt, endAt };

    const cacheKey = `${room.id}|${effectiveScope}|${[...selectedMemberIds].sort().join(",")}|${mode}`;
    const signature = sigParts.join("#");

    if (!options.forceRefresh) {
      const hit = this.cache.get(cacheKey);
      if (hit && hit.signature === signature) {
        return {
          ...hit.baton,
          availableMembers,
          cached: true,
        };
      }
    }

    const activeProjectRoot = resolveActiveProjectRootForSummary(kernel, room, bundles);
    const localResult = buildLocalSummaryAndHandoff(
      room,
      effectiveScope,
      bundles,
      totalMessages,
      timeRange,
      activeProjectRoot,
    );

    let summaryMarkdown = localResult.summaryMarkdown;
    let handoffText = localResult.handoffText;
    let generatedBy: "llm" | "local" = "local";
    let modelUsed: string | undefined;

    const shouldAttemptLlm = mode === "auto" && totalMessages > 0 && llmConfig.mode !== "demo";
    if (shouldAttemptLlm) {
      const prompt = buildLlmSynthesisPrompt(
        room,
        effectiveScope,
        bundles,
        totalMessages,
        timeRange,
        activeProjectRoot,
      );
      const llmRes = await runLlmSynthesis(prompt, llmConfig, options.signal);
      if (options.signal?.aborted) {
        throw createAbortError();
      }
      if (llmRes) {
        const parsed = parseLlmSummaryOutput(llmRes.text, localResult);
        summaryMarkdown = parsed.summaryMarkdown;
        handoffText = parsed.handoffText;
        generatedBy = "llm";
        modelUsed = llmRes.modelUsed;
      }
    }

    const baton: EnhancedSummaryBaton = {
      roomId: room.id,
      roomName: room.name,
      generatedAt: new Date().toISOString(),
      messageCount: totalMessages,
      timeRange,
      plainText: handoffText,
      summaryMarkdown,
      handoffText,
      scope: effectiveScope,
      isGroup,
      generatedBy,
      modelUsed,
      sources: bundles.map((b) => b.stat),
      availableMembers,
      cached: false,
    };

    // Never poison `auto` cache with a degraded local fallback when LLM transiently failed!
    const isDegradedFallback = shouldAttemptLlm && generatedBy !== "llm";
    if (!isDegradedFallback) {
      this.cache.set(cacheKey, { signature, baton });
      // Keep cache bounded
      if (this.cache.size > 60) {
        const firstKey = this.cache.keys().next().value;
        if (firstKey) this.cache.delete(firstKey);
      }
    }

    return baton;
  }

  /**
   * Instant (<5ms), read-only lightweight summary lookup for cross-session `@` mention injection.
   * Reuses any fresh cached LLM summary for the room; otherwise computes the lossless local
   * summary immediately without triggering an extra LLM round-trip.
   */
  getLightweightRoomSummary(
    kernel: SopKernel,
    roomId: string,
    maxSummaryChars = 900,
  ): {
    room: VirtualRoom;
    messageCount: number;
    summaryText: string;
    source: "cached_llm" | "local_fast";
    timeRange: { startAt: string | null; endAt: string | null };
  } | null {
    const room = kernel.getRoom(roomId);
    if (!room) return null;

    const messages = loadChronologicalMessages(kernel, room.id, 30);
    const startAt = messages[0]?.createdAt ?? null;
    const endAt = messages[messages.length - 1]?.createdAt ?? null;
    const timeRange = { startAt, endAt };

    const last = messages[messages.length - 1];
    const msgSig = `${room.id}:${room.updatedAt || ""}:${messages.length}:${last?.id || "none"}:${last?.createdTs || 0}`;

    // Prefer a fresh cached LLM summary if one already exists for this room's latest message state
    for (const [key, entry] of this.cache.entries()) {
      if (
        key.startsWith(`${room.id}|room_only||`) &&
        entry.baton.generatedBy === "llm" &&
        entry.signature.includes(`${room.id}:${messages.length}:${last?.id || "none"}:${last?.createdTs || 0}`) &&
        entry.signature.startsWith(`${room.updatedAt || ""}#`)
      ) {
        const raw = entry.baton.summaryMarkdown.trim();
        return {
          room,
          messageCount: messages.length,
          summaryText: raw.length > maxSummaryChars ? `${raw.slice(0, maxSummaryChars)}…` : raw,
          source: "cached_llm",
          timeRange,
        };
      }
    }

    const bundle: SourceBundle = {
      room,
      messages,
      stat: {
        kind: room.kind === "group" ? "group" : "direct",
        roomId: room.id,
        label: room.name,
        messageCount: messages.length,
        startAt,
        endAt,
      },
    };
    const activeProjectRoot = resolveActiveProjectRootForSummary(kernel, room, [bundle]);
    const local = buildLocalSummaryAndHandoff(
      room,
      "room_only",
      [bundle],
      messages.length,
      timeRange,
      activeProjectRoot,
    );
    const raw = local.summaryMarkdown.trim();
    return {
      room,
      messageCount: messages.length,
      summaryText: raw.length > maxSummaryChars ? `${raw.slice(0, maxSummaryChars)}…` : raw,
      source: "local_fast",
      timeRange,
    };
  }

  /**
   * Generates a compact, high-signal Baton (~200-320 chars) ONLY at a segment rollover boundary.
   * Preserves concrete facts (codenames, numbers, colors, decisions, constraints, casual mentions)
   * and chains any prior segment's carryoverBaton so multi-segment chats never suffer context rot.
   */
  /**
   * Builds a deterministic, zero-latency structured rollover baton directly from the sealed
   * segment's tool executions, room assets, confirmed decisions, and verbatim user constraints.
   * Never blocks a turn and never hallucinates paths or drops hard guardrails.
   */
  buildStructuredRolloverBaton(
    kernel: SopKernel,
    roomId: string,
    fromSegmentId: string,
  ): string | null {
    const room = kernel.getRoom(roomId);
    if (!room) return null;

    const fromSeg = room.segments.find((s) => s.segmentId === fromSegmentId);
    const segMessages = kernel
      .loadSegmentMessages(roomId, fromSegmentId)
      .filter((m) => m.role !== "system");
    if (segMessages.length === 0 && !fromSeg?.carryoverBaton) return null;

    const activeProjectRoot = resolveActiveProjectRootForSummary(kernel, room, []);
    const cleanDecision =
      room.runState.lastDecision && !isPlaceholderHotDecision(room.runState.lastDecision)
        ? room.runState.lastDecision.trim()
        : "";

    // Extract touched/modified file paths directly from segment tool call summaries & room LRU assets
    const touchedFiles = new Set<string>();
    for (const m of segMessages) {
      const toolCalls = m.meta?.toolCalls || [];
      for (const tc of toolCalls) {
        const summary = tc.summary || "";
        for (const match of summary.matchAll(/(?:~\/|\/)[^\s"'`<>|）)】》,;，；]{3,240}/g)) {
          const p = match[0].replace(/[.,;:]+$/, "");
          if (p && !/\/(?:_?tmp|node_modules|\.git|\.tedcub|scratch)\b/i.test(p)) {
            touchedFiles.add(p);
          }
        }
      }
    }
    for (const a of (room.assets || []).slice(-8)) {
      if (a.location?.trim()) touchedFiles.add(a.location.trim());
    }
    const corePaths = Array.from(touchedFiles).slice(-8);

    // Extract confirmed browser profile IDs & active URLs whenever browser automation ran in this segment
    const browserAnchorLine = extractBrowserAnchorLine(segMessages);

    // Extract verbatim hard user constraints / guardrails across the full segment
    // so multi-hop handoffs never lose early Turn-1 rules or bilingual English sentences.
    const HARD_CONSTRAINT_RE =
      /(?:不要|严禁|禁止|别让我|不用提|必须|一定要|务必|只用|不能|绝不|never|must\s+not|do\s+not|don't)/i;
    const userMsgs = segMessages.filter((m) => m.role === "user");
    const hardConstraints: string[] = [];
    for (const um of userMsgs) {
      const sentences = (um.content || "")
        .split(/(?:[。\n！？!?]+|(?<=\S)\.(?:\s+|$))/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 6 && HARD_CONSTRAINT_RE.test(s));
      for (const s of sentences.slice(0, 2)) {
        const maxLen = /[\u4e00-\u9fff]/.test(s) ? 80 : 120;
        const clipped = cleanSnippet(s, maxLen);
        if (clipped && !hardConstraints.includes(clipped)) {
          hardConstraints.push(clipped);
        }
      }
    }
    const retainedConstraints =
      hardConstraints.length <= 4
        ? hardConstraints
        : [...hardConstraints.slice(0, 2), ...hardConstraints.slice(-2)];

    const hardAnchors: string[] = [];
    if (cleanDecision) hardAnchors.push(`拍板：${cleanDecision}`);
    if (retainedConstraints.length > 0) {
      hardAnchors.push(`用户红线约束：${retainedConstraints.join("；")}`);
    }
    if (activeProjectRoot) hardAnchors.push(`活跃项目根目录：${activeProjectRoot}`);
    if (corePaths.length > 0) hardAnchors.push(`本段核心路径锚点：${corePaths.join(" ; ")}`);
    if (browserAnchorLine) hardAnchors.push(browserAnchorLine);

    const narrativeLines: string[] = [];
    if (fromSeg?.carryoverBaton?.trim()) {
      narrativeLines.push(`前段延续：${cleanSnippet(fromSeg.carryoverBaton, 120)}`);
    }
    if (
      room.runState.goal &&
      room.runState.goal !== "等待明确本轮协作主题" &&
      room.runState.goal !== "Awaiting collaboration topic"
    ) {
      narrativeLines.push(`目标：${cleanSnippet(room.runState.goal, 80)}`);
    }
    const keyHighlights = userMsgs
      .slice(-4)
      .map((m) => cleanSnippet(m.content, 60))
      .filter(Boolean);
    if (keyHighlights.length > 0) {
      narrativeLines.push(`本段对话要点：${keyHighlights.join("；")}`);
    }
    const lastAssistant = [...segMessages].reverse().find((m) => m.role === "assistant");
    if (lastAssistant) {
      narrativeLines.push(`上段结尾交付：${cleanSnippet(lastAssistant.content, 110)}`);
    }

    const narrativePart = narrativeLines.join("\n").trim().slice(0, 420);
    return [...hardAnchors, narrativePart].filter(Boolean).join("\n").trim();
  }

  async generateRolloverBaton(
    kernel: SopKernel,
    roomId: string,
    fromSegmentId: string,
    llmConfig: SummaryLlmContext,
    options?: { signal?: AbortSignal },
  ): Promise<{ baton: string; generatedBy: "llm" | "local"; modelUsed?: string } | null> {
    const room = kernel.getRoom(roomId);
    if (!room) return null;

    const fromSeg = room.segments.find((s) => s.segmentId === fromSegmentId);
    const segMessages = kernel
      .loadSegmentMessages(roomId, fromSegmentId)
      .filter((m) => m.role !== "system");
    if (segMessages.length === 0 && !fromSeg?.carryoverBaton) return null;

    const activeProjectRoot = resolveActiveProjectRootForSummary(kernel, room, []);
    const cleanDecision =
      room.runState.lastDecision && !isPlaceholderHotDecision(room.runState.lastDecision)
        ? room.runState.lastDecision.trim()
        : "";
    const topAssetLocations = (room.assets || [])
      .map((a) => a.location?.trim())
      .filter((loc): loc is string => Boolean(loc))
      .slice(-6);

    const localFallback = this.buildStructuredRolloverBaton(kernel, roomId, fromSegmentId) || "";
    if (!localFallback) return null;
    if (llmConfig.mode === "demo") {
      return { baton: localFallback, generatedBy: "local" };
    }

    const transcriptLines: string[] = [];
    if (fromSeg?.carryoverBaton?.trim()) {
      transcriptLines.push(`[更早段接力摘要]\n${fromSeg.carryoverBaton.trim()}`);
    }
    const maxPerMsg = segMessages.length > 24 ? 260 : 480;
    for (const m of segMessages.slice(-40)) {
      const speaker = m.role === "user" ? "用户" : m.personaName || "助手";
      transcriptLines.push(`[${speaker}] ${formatForLlmTranscript(m.content, maxPerMsg)}`);
    }

    const prompt = [
      `请把以下即将封存的对话段（${fromSegmentId}，共 ${segMessages.length} 条消息）压缩成一段「切段接力摘要 (Baton)」，供下一段作为固定前缀继续对话。`,
      "严格要求：",
      "1. 简体中文纯文本，总字数控制在 180–320 字以内，不要客套话、不要加 Markdown 代码块。",
      "2. 务必原样保留所有具体硬信息：项目代号、人名、数字、金额、日期、色值/编号、活跃项目根目录、文件绝对路径、技术选型、已确认决策与红线约束。",
      "3. 按 3 行紧凑输出：",
      "   - 核心目标与已拍板：...",
      "   - 关键细节与约束：...",
      "   - 当前进度与待办：...",
      "",
      "=== 待压缩段落记录 ===",
      ...(activeProjectRoot ? [`[活跃项目根目录] ${activeProjectRoot}`] : []),
      ...(cleanDecision ? [`[本房已确认决策] ${cleanDecision}`] : []),
      ...(room.assets && room.assets.length > 0
        ? [
            "[本房已登记物理路径锚点（务必在接力摘要中保留）]",
            ...room.assets.slice(-8).map((a) => `- ${a.label}: ${a.location}`),
            "",
          ]
        : []),
      transcriptLines.join("\n"),
    ].join("\n");

    try {
      const llmRes = await runLlmSynthesis(prompt, llmConfig, options?.signal);
      if (llmRes && llmRes.text.trim()) {
        const cleaned = llmRes.text
          .replace(/^```[\w-]*\n?/g, "")
          .replace(/```$/g, "")
          .trim()
          .slice(0, 600);
        if (cleaned) {
          const missingAnchors: string[] = [];
          if (cleanDecision && !cleaned.includes(cleanDecision.slice(0, 16))) {
            missingAnchors.push(`拍板：${cleanDecision}`);
          }
          if (activeProjectRoot && !cleaned.includes(activeProjectRoot)) {
            missingAnchors.push(`活跃项目根目录：${activeProjectRoot}`);
          }
          const missingAssets = topAssetLocations.filter((loc) => !cleaned.includes(loc));
          if (missingAssets.length > 0) {
            missingAnchors.push(`路径锚点：${missingAssets.join(" ; ")}`);
          }
          const browserAnchorLine = extractBrowserAnchorLine(segMessages);
          if (browserAnchorLine && !cleaned.includes(browserAnchorLine.replace(/^已确认浏览器锚点：/, "").split(" | ")[0] || "")) {
            missingAnchors.push(browserAnchorLine);
          }
          const finalBaton =
            missingAnchors.length > 0 ? `${cleaned}\n${missingAnchors.join("\n")}` : cleaned;
          return {
            baton: finalBaton,
            generatedBy: "llm",
            modelUsed: llmRes.modelUsed,
          };
        }
      }
    } catch {
      // Never block or fail a turn on Baton synthesis; fall back cleanly
    }

    return { baton: localFallback, generatedBy: "local" };
  }
}
