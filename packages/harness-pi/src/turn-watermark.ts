/**
 * In-Turn Watermark Gate — closes the blind spot of Tedcub's between-turn segmenter.
 *
 * `shouldTriggerRollover` (sop-kernel) only runs AFTER a turn. One long agentic turn (e.g. a
 * self-iteration programmer doing 85–99 tool calls) can inflate a black-box agent session to 250k+
 * tokens before the segmenter ever gets a say: slow, expensive, and prone to upstream idle stalls.
 *
 * One policy (the kernel's emergency watermark, `computeEmergencyWatermark`), one gauge (this file),
 * two channel actuators — no model-specific logic:
 *   - external agents (agy / claude / codex / opencode): the runner stops the sub-run at a tool
 *     boundary with `timeoutReason = "context_rollover"`; the engine continues in a FRESH session
 *     carrying a structured baton (original request + completed steps + touched files).
 *   - model APIs (pi runtime): `foldStaleToolResults` is used as `transformContext`, replacing the
 *     bodies of the oldest tool outputs in the outgoing payload with a re-read hint. The stored
 *     transcript is untouched (lossless), and folds are monotonic (prefix-cache friendly).
 */

import { isHighNoiseObservationTool, SensoryMembraneFilter } from "./sensory-membrane.js";

/** Same CJK-aware estimate family used by the kernel (chars → tokens). */
export function estimatePayloadTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
  }
  return Math.ceil(cjk * 0.85 + (text.length - cjk) / 3.5);
}

export function payloadChars(value: unknown): number {
  if (value == null) return 0;
  if (typeof value === "string") return value.length;
  try {
    return Math.min(JSON.stringify(value).length, 2_000_000);
  } catch {
    return 0;
  }
}

export class InTurnWatermark {
  private readonly baseTokens: number;
  private streamedChars = 0;
  private fired = false;

  constructor(
    private readonly limitTokens: number,
    promptText: string,
    /** Never rotate before this many completed tools (protects short turns / warm sessions). */
    private readonly minCompletedTools = 6,
  ) {
    this.baseTokens = estimatePayloadTokens(promptText);
  }

  /** Feed any context-growing payload (tool inputs/outputs, streamed agent text). */
  add(chars: number): void {
    if (chars > 0) this.streamedChars += chars;
  }

  estimateTokens(): number {
    return this.baseTokens + Math.ceil(this.streamedChars / 3.5);
  }

  get limit(): number {
    return this.limitTokens;
  }

  /** True exactly once, only at a safe tool boundary (no tool in flight). */
  shouldRotate(activeTools: number, completedTools: number): boolean {
    if (this.fired || !(this.limitTokens > 0)) return false;
    if (activeTools > 0 || completedTools < this.minCompletedTools) return false;
    if (this.estimateTokens() < this.limitTokens) return false;
    this.fired = true;
    return true;
  }
}

const FOLD_MARK = "[Tedcub 回合内水位折叠]";
const IMAGE_EVICT_MARK = "[Tedcub Image Frame Evicted]";
const MEMBRANE_DEHYDRATE_MARK = "[Membrane]";

type FoldableMessage = {
  role?: string;
  toolName?: string;
  content?: unknown;
  [k: string]: unknown;
};

export interface ImageEvictionStats {
  totalImagesSeen: number;
  retainedImages: number;
  evictedImages: number;
  bytesBefore: number;
  bytesAfter: number;
  bytesSaved: number;
  estimatedTokensSaved: number;
}

function isImageContentPart(part: unknown): part is Record<string, unknown> {
  if (!part || typeof part !== "object") return false;
  const rec = part as Record<string, unknown>;
  const t = String(rec.type || "").toLowerCase();
  return t === "image" || t === "image_url" || t === "input_image";
}

function extractImagePartInfo(part: Record<string, unknown>): { mimeType: string; approxBytes: number } {
  const mime =
    typeof part.mimeType === "string" && part.mimeType.trim()
      ? part.mimeType.trim()
      : typeof part.mime_type === "string" && part.mime_type.trim()
        ? part.mime_type.trim()
        : "";
  if (typeof part.data === "string") {
    return {
      mimeType: mime || "image/png",
      approxBytes: Math.round((part.data.length * 3) / 4),
    };
  }
  const imgUrlObj =
    part.image_url && typeof part.image_url === "object"
      ? (part.image_url as Record<string, unknown>)
      : null;
  const rawUrl =
    typeof part.image_url === "string"
      ? part.image_url
      : typeof imgUrlObj?.url === "string"
        ? imgUrlObj.url
        : typeof part.url === "string"
          ? part.url
          : "";
  const dataUriMatch = rawUrl.match(/^data:([^;]+);base64,(.*)$/i);
  if (dataUriMatch) {
    return {
      mimeType: mime || dataUriMatch[1] || "image/png",
      approxBytes: Math.round((dataUriMatch[2].length * 3) / 4),
    };
  }
  return {
    mimeType: mime || "image/unknown",
    approxBytes: rawUrl.length,
  };
}

/**
 * Multimodal Image Frame Eviction (prefix-cache friendly, lossless transcript):
 * Keeps only the most recent `maxRetainedImages` raw image parts across user & toolResult
 * messages, replacing older frames with deterministic ultra-short text capsules.
 *
 * Returns both the transformed message list and exact savings metrics.
 */
export function evictStaleImageFramesWithStats<T extends FoldableMessage>(
  messages: T[],
  maxRetainedImages = 2,
): { messages: T[]; stats: ImageEvictionStats } {
  const keepCap = Math.max(0, Math.floor(maxRetainedImages));
  const locations: Array<{ msgIdx: number; partIdx: number; rawPartChars: number; mimeType: string; approxBytes: number }> = [];

  for (let i = 0; i < messages.length; i += 1) {
    const content = messages[i]?.content;
    if (!Array.isArray(content)) continue;
    for (let j = 0; j < content.length; j += 1) {
      const part = content[j];
      if (!isImageContentPart(part)) continue;
      const rawPartChars = payloadChars(part);
      const info = extractImagePartInfo(part);
      locations.push({
        msgIdx: i,
        partIdx: j,
        rawPartChars,
        mimeType: info.mimeType,
        approxBytes: info.approxBytes,
      });
    }
  }

  const totalImagesSeen = locations.length;
  const bytesBefore = locations.reduce((acc, l) => acc + l.rawPartChars, 0);
  if (totalImagesSeen <= keepCap) {
    return {
      messages,
      stats: {
        totalImagesSeen,
        retainedImages: totalImagesSeen,
        evictedImages: 0,
        bytesBefore,
        bytesAfter: bytesBefore,
        bytesSaved: 0,
        estimatedTokensSaved: 0,
      },
    };
  }

  const evictCount = totalImagesSeen - keepCap;
  const toEvict = locations.slice(0, evictCount);
  const byMsg = new Map<number, typeof toEvict>();
  for (const loc of toEvict) {
    const arr = byMsg.get(loc.msgIdx) ?? [];
    arr.push(loc);
    byMsg.set(loc.msgIdx, arr);
  }

  const out = messages.slice();
  let bytesSaved = 0;
  let frameSeq = 0;

  for (const [msgIdx, locs] of byMsg.entries()) {
    const msg = out[msgIdx];
    const parts = Array.isArray(msg.content) ? msg.content.slice() : [];
    for (const loc of locs) {
      frameSeq += 1;
      const kb = Math.max(1, Math.round(loc.approxBytes / 1024));
      const toolLabel = msg.toolName ? ` · tool=${msg.toolName}` : "";
      const stubText = `${IMAGE_EVICT_MARK} #${frameSeq} · role=${msg.role || "message"}${toolLabel} · ${loc.mimeType} · ~${kb}KB · 早期视觉帧已自动瘦身，仅保留最近 ${keepCap} 帧原图以节省多模态 Token；原始记录完整保留。`;
      const replacement = { type: "text", text: stubText };
      const afterChars = payloadChars(replacement);
      bytesSaved += Math.max(0, loc.rawPartChars - afterChars);
      parts[loc.partIdx] = replacement;
    }
    out[msgIdx] = { ...msg, content: parts } as T;
  }

  const bytesAfter = Math.max(0, bytesBefore - bytesSaved);
  // Base64 payload chars plus typical ~1200 multimodal vision tokens per evicted high-res frame
  const textEquivSaved = Math.ceil(bytesSaved / 3.5);
  const visionFrameSaved = evictCount * 1024;
  return {
    messages: out,
    stats: {
      totalImagesSeen,
      retainedImages: keepCap,
      evictedImages: evictCount,
      bytesBefore,
      bytesAfter,
      bytesSaved,
      estimatedTokensSaved: Math.max(textEquivSaved, visionFrameSaved),
    },
  };
}

export function evictStaleImageFrames<T extends FoldableMessage>(
  messages: T[],
  maxRetainedImages = 2,
): T[] {
  return evictStaleImageFramesWithStats(messages, maxRetainedImages).messages;
}

/**
 * Dehydrate older verbose browser/desktop observation tool outputs (e.g. `read_page`,
 * `get_window_state`, `tabs_context`) into compact Sensory Membrane capsules + delta summaries,
 * keeping the most recent `keepRecentRaw` observation tool results untouched.
 * Never touches code/file reads (`read_file`, etc.).
 */
export function dehydrateStaleObservationToolResults<T extends FoldableMessage>(
  messages: T[],
  keepRecentRaw = 2,
  minRawChars = 900,
): T[] {
  if (messages.length === 0) return messages;
  const obsIndices: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (m.role === "toolResult" && m.toolName && isHighNoiseObservationTool(m.toolName)) {
      obsIndices.push(i);
    }
  }
  if (obsIndices.length <= keepRecentRaw) return messages;

  const filter = new SensoryMembraneFilter();
  const staleLimit = obsIndices.length - keepRecentRaw;
  let mutated = false;
  const out = messages.slice();

  for (let k = 0; k < staleLimit; k += 1) {
    const idx = obsIndices[k];
    const m = out[idx];
    const rawStr = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
    if (rawStr.length < minRawChars || rawStr.includes(MEMBRANE_DEHYDRATE_MARK) || rawStr.includes(FOLD_MARK)) {
      continue;
    }
    const textExtract = Array.isArray(m.content)
      ? m.content
          .map((p: unknown) =>
            p && typeof p === "object" && (p as Record<string, unknown>).type === "text"
              ? String((p as Record<string, unknown>).text ?? "")
              : "",
          )
          .filter(Boolean)
          .join("\n") || rawStr
      : rawStr;
    const res = filter.dehydrate({
      toolName: m.toolName || "observation",
      rawObservation: textExtract,
      scopeKey: m.toolName || "observation",
    });
    if (res.metrics.savedChars > 0) {
      out[idx] = { ...m, content: [{ type: "text", text: res.compactBody }] } as T;
      mutated = true;
    }
  }
  return mutated ? out : messages;
}

/**
 * Model-API actuator. Returns `messages` unchanged while under `limitTokens`; otherwise folds the
 * oldest tool-result bodies (keeping the most recent `keepRecent`) until the payload fits.
 */
export function foldStaleToolResults<T extends FoldableMessage>(
  messages: T[],
  limitTokens: number,
  keepRecent = 6,
): T[] {
  if (!(limitTokens > 0) || messages.length === 0) return messages;
  const sizeOf = (m: FoldableMessage) => estimatePayloadTokens(JSON.stringify(m.content ?? ""));
  let total = messages.reduce((acc, m) => acc + sizeOf(m), 0);
  if (total < limitTokens) return messages;

  const toolIdx = messages
    .map((m, i) => (m.role === "toolResult" ? i : -1))
    .filter((i) => i >= 0);
  const foldable = toolIdx.slice(0, Math.max(0, toolIdx.length - keepRecent));
  if (foldable.length === 0) return messages;

  const out = messages.slice();
  for (const i of foldable) {
    if (total < limitTokens) break;
    const m = out[i];
    if (JSON.stringify(m.content ?? "").includes(FOLD_MARK)) continue; // already folded → stable
    const before = sizeOf(m);
    const chars = payloadChars(m.content);
    const stub = `${FOLD_MARK} 工具「${m.toolName || "tool"}」较早的输出（约 ${chars} 字符）已从本次请求中折叠以控制上下文；原始记录完整保留，如仍需要请重新调用该工具读取。`;
    out[i] = { ...m, content: [{ type: "text", text: stub }] } as T;
    total -= before - sizeOf(out[i]);
  }
  return out;
}

export type RolloverBatonMode = "continue" | "final_continue" | "force_wrapup";

export interface RolloverBatonStep {
  kind?: string;
  title?: string;
  detail?: string;
  outputPreview?: string;
  state?: string;
}

export interface RolloverBatonToolCall {
  toolName: string;
  paths?: string[];
}

/**
 * Builds a compact, amnesia-proof handoff baton when an external agent rotates to a fresh session
 * mid-turn. Preserves the agent's latest thinking/root-cause conclusions, already-read files,
 * modified files, and recent tool outputs so the new session continues instead of re-reading from 0.
 */
export function buildInTurnRolloverBaton(params: {
  steps: RolloverBatonStep[];
  rawToolCalls?: RolloverBatonToolCall[];
  partialText?: string;
  isZh: boolean;
  mode: RolloverBatonMode;
  abortReason?: string;
}): string {
  const { steps, rawToolCalls = [], partialText = "", isZh, mode, abortReason = "" } = params;
  const completedDoneTools = steps.filter((s) => s.kind === "tool" && s.state === "done");
  const failedOrBlockedTools = steps.filter(
    (s) => s.kind === "tool" && (s.state === "error" || s.state === "blocked"),
  );

  // Preserve the AI's own latest reasoning/conclusions (captured from agent_thought_chunk)
  const thinkingTail = steps
    .filter((s) => s.kind === "thinking" && typeof s.outputPreview === "string" && s.outputPreview.trim())
    .slice(-3)
    .map((s) => s.outputPreview!.trim())
    .join("\n---\n")
    .slice(-3200);

  const recent = completedDoneTools
    .slice(-12)
    .map((s, idx) => {
      const preview = (s.outputPreview || "").replace(/\s+/g, " ").trim().slice(0, 140);
      return `${idx + 1}. ${s.title || "tool"}${s.detail ? ` (${s.detail})` : ""}${preview ? ` → ${preview}` : ""}`;
    })
    .join("\n");

  const recentFailures = failedOrBlockedTools
    .slice(-5)
    .map((s, idx) => {
      const preview = (s.outputPreview || "").replace(/\s+/g, " ").trim().slice(0, 180);
      return `${idx + 1}. [${s.state}] ${s.title || "tool"}${s.detail ? ` (${s.detail})` : ""}${preview ? ` → ${preview}` : ""}`;
    })
    .join("\n");

  const touched = Array.from(
    new Set(
      rawToolCalls
        .filter((ev) => /write|edit|replace|create|patch|file_change|multi_edit/i.test(ev.toolName))
        .flatMap((ev) => ev.paths || []),
    ),
  ).slice(0, 30);

  const readFiles = Array.from(
    new Set([
      ...rawToolCalls
        .filter((ev) => /read|view|open|cat/i.test(ev.toolName))
        .flatMap((ev) => ev.paths || []),
      ...completedDoneTools
        .filter((s) => /读取文件|read_file|view_file/i.test(s.title || "") && s.detail)
        .map((s) => s.detail!.trim()),
    ]),
  ).slice(0, 25);

  const isFailureWrapup = mode === "force_wrapup" && Boolean(abortReason.trim());

  const directiveZh = isFailureWrapup
    ? "【强制收尾模式 · 异常中止汇报】本轮任务未能自动跑完，已由系统安全中止。严禁再调用任何工具（不要读文件、不要搜索、不要跑命令）；请立刻基于上述已完成步骤、报错记录与中止原因，用自然、直接的语气向用户清楚交代：1）已经完成了哪些具体进度；2）卡在哪一步、为什么没能完成；3）建议用户下一步怎么处理或是否直接回复「继续」。"
    : mode === "force_wrapup"
      ? "【强制收尾模式】本轮已达到自动换段上限。严禁再调用任何工具（不要读文件、不要搜索、不要跑命令）；请立刻基于上述已查明的分析结论、已完成步骤与已改动文件，直接向用户输出清晰、诚实的阶段性汇报（已定位的问题、已完成修改、剩余待办与下一步建议）。"
      : mode === "final_continue"
        ? "【最终接力】这是本轮最后一次自动换段，严禁再从头重复读取上方已读文件或大范围检索；请直接复用上述推理结论，立刻完成核心修改或直接向用户输出最终答复收尾。"
        : "请以磁盘真实状态和上方已查明的推理结论为准继续完成「当前用户消息」的剩余工作：严禁从头重读已经分析过的文件，直接动手修改或只精读尚未看过的关键片段；剩余工作量大时，优先收尾当前子任务并向用户汇报进度。";

  const directiveEn = isFailureWrapup
    ? "[Forced Wrap-Up Mode · Interrupted Task Report] This turn could not finish and was stopped by the runtime. Do NOT call any more tools (no file reads, searches, or commands); immediately give the user a clear, honest summary based on the completed steps, tool errors, and stop reason above: (1) what was completed, (2) where it got stuck and why it could not finish, and (3) recommended next steps."
    : mode === "force_wrapup"
      ? "[Forced Wrap-Up Mode] This turn reached the automatic rollover cap. Do NOT call any more tools (no file reads, searches, or commands); immediately deliver a clear, honest status report to the user based on the findings, completed steps, and touched files above (what was diagnosed, what was changed, and what remains)."
      : mode === "final_continue"
        ? "[Final Handoff] This is the last automatic rollover for this turn. Do NOT re-read the files listed above or do broad searches; reuse the reasoning findings above and immediately apply the core fix or deliver your final answer."
        : "Continue the remaining work of the Current User Message using the real disk state and the reasoning findings above: do NOT re-read already-inspected files from scratch; apply edits directly or read only missing snippets, and wrap up cleanly if much work remains.";

  const header = isFailureWrapup
    ? isZh
      ? `[系统异常中止收尾] 本轮长任务在执行过程中被中止（原因：${abortReason.trim()}），系统已为你切到干净只读收尾会话，请向用户说明已完成进度与失败原因。`
      : `[System Interrupted-Task Wrap-Up] This turn stopped early (${abortReason.trim()}). You are in a clean 0-tool wrap-up session to report completed progress and the failure reason to the user.`
    : isZh
      ? "[系统回合内换段接力] 本轮任务上下文已到达水位，系统在工具间隙把你切到了干净新会话（磁盘上的改动与以下分析成果全部保留）。"
      : "[System In-Turn Rollover Baton] This turn's context hit the watermark; you were moved to a fresh session at a tool boundary (all disk changes and findings below are preserved).";

  const blocks = isZh
    ? [
        header,
        thinkingTail ? `换段前核心推理与已查明结论（直接复用，勿重查）：\n${thinkingTail}` : "",
        `累计已完成 ${completedDoneTools.length} 步，最近操作：\n${recent || "（无）"}`,
        recentFailures ? `最近失败/受阻操作：\n${recentFailures}` : "",
        touched.length > 0 ? `已改动文件：\n${touched.map((p) => `- ${p}`).join("\n")}` : "",
        readFiles.length > 0 ? `已读取过的文件（勿从头重读）：\n${readFiles.map((p) => `- ${p}`).join("\n")}` : "",
        partialText.trim() ? `中止前已输出：\n${partialText.trim().slice(-1200)}` : "",
        directiveZh,
      ]
    : [
        header,
        thinkingTail ? `Prior reasoning & findings (reuse directly, do not re-investigate):\n${thinkingTail}` : "",
        `${completedDoneTools.length} steps completed in total. Recent:\n${recent || "(none)"}`,
        recentFailures ? `Recent failed/blocked operations:\n${recentFailures}` : "",
        touched.length > 0 ? `Files touched:\n${touched.map((p) => `- ${p}`).join("\n")}` : "",
        readFiles.length > 0 ? `Files already read (do not re-read from scratch):\n${readFiles.map((p) => `- ${p}`).join("\n")}` : "",
        partialText.trim() ? `Output so far:\n${partialText.trim().slice(-1200)}` : "",
        directiveEn,
      ];

  return blocks.filter(Boolean).join("\n\n");
}

/**
 * Replaces stale per-subturn tool counts (e.g. `（已完成 1 次工具操作）`) in timeout/abort
 * error strings with the true cumulative count across all in-turn continuations/rollovers.
 */
export function patchCumulativeToolCountInError(
  errorMsg: string,
  totalCompletedTools: number,
): string {
  if (!errorMsg || totalCompletedTools <= 0) return errorMsg;
  if (/（(?:累计)?已完成 \d+ 次工具操作）/.test(errorMsg)) {
    return errorMsg.replace(
      /（(?:累计)?已完成 \d+ 次工具操作）/,
      `（累计已完成 ${totalCompletedTools} 次工具操作）`,
    );
  }
  return errorMsg;
}

/**
 * Pure deterministic local fallback report used when a long turn aborts with tool progress
 * and even the 0-tool LLM wrap-up synthesis call fails (e.g. upstream outage).
 */
export function buildDeterministicFailureProgressReport(params: {
  steps: RolloverBatonStep[];
  rawToolCalls?: RolloverBatonToolCall[];
  isZh: boolean;
}): string {
  const { steps, rawToolCalls = [], isZh } = params;
  const completed = steps.filter((s) => s.kind === "tool" && s.state === "done");
  const failed = steps.filter(
    (s) => s.kind === "tool" && (s.state === "error" || s.state === "blocked"),
  );
  if (completed.length === 0 && failed.length === 0) return "";

  const recentDone = completed
    .slice(-6)
    .map((s) => `- ${s.title || "tool"}${s.detail ? `：${s.detail.slice(0, 120)}` : ""}`);
  const recentFail = failed
    .slice(-3)
    .map((s) => {
      const preview = (s.outputPreview || "").replace(/\s+/g, " ").trim().slice(0, 140);
      return `- [${s.state}] ${s.title || "tool"}${s.detail ? `（${s.detail.slice(0, 100)}）` : ""}${preview ? ` → ${preview}` : ""}`;
    });
  const touched = Array.from(
    new Set(
      rawToolCalls
        .filter((ev) => /write|edit|replace|create|patch|file_change|multi_edit/i.test(ev.toolName))
        .flatMap((ev) => ev.paths || []),
    ),
  ).slice(0, 10);

  if (isZh) {
    const lines: string[] = [
      `本轮任务因运行异常提前中止（累计已完成 **${completed.length}** 次工具操作），未能完成最终收尾。内核已自动保留当前现场进度：`,
    ];
    if (recentDone.length > 0) {
      lines.push(`**中止前最近已完成步骤**：\n${recentDone.join("\n")}`);
    }
    if (recentFail.length > 0) {
      lines.push(`**中止前捕获到的失败/受阻操作**：\n${recentFail.join("\n")}`);
    }
    if (touched.length > 0) {
      lines.push(`**已改动文件**：\n${touched.map((p) => `- ${p}`).join("\n")}`);
    }
    lines.push("你可以直接回复「继续」从当前进度接续剩余工作。");
    return lines.join("\n\n");
  }

  const lines: string[] = [
    `This turn stopped early due to a runtime error (**${completed.length}** tool operations completed in total). Preserved progress snapshot:`,
  ];
  if (recentDone.length > 0) {
    lines.push(`**Recent completed steps**:\n${recentDone.join("\n")}`);
  }
  if (recentFail.length > 0) {
    lines.push(`**Recent failed/blocked operations**:\n${recentFail.join("\n")}`);
  }
  if (touched.length > 0) {
    lines.push(`**Touched files**:\n${touched.map((p) => `- ${p}`).join("\n")}`);
  }
  lines.push('Reply "continue" to resume from the current state.');
  return lines.join("\n\n");
}
