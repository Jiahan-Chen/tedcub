import type {
  ExecutionStep,
  ScheduledTaskRecoveryKind,
  ScheduledTaskSelfCheckMeta,
} from "@chat-sop/sop-kernel";

export const DEFAULT_AUTO_RECOVERY_MAX_ATTEMPTS = 3;

export interface AutoRecoveryDecisionInput {
  error?: string;
  wasAborted: boolean;
  signalAborted: boolean;
  hasInteractivePrompt: boolean;
  isDemoMode: boolean;
  permissionDenied: boolean;
  resourceDeferred: boolean;
  resourceDeferredKind?: "heavy" | "scan";
  timedOut: boolean;
  timeoutReason?: "idle" | "tool_idle" | "max_wall_clock" | "loop_detected" | "context_rollover";
  abortedMidTask: boolean;
  executedToolsCount: number;
  alreadyHasActiveSelfCheck: boolean;
  incomingRecoveryMeta?: ScheduledTaskSelfCheckMeta;
}

export type AutoRecoveryDecision =
  | {
      action: "skip";
      reason: string;
    }
  | {
      action: "schedule_retry";
      recoveryKind: ScheduledTaskRecoveryKind;
      nextAttempt: number;
      maxAttempts: number;
      delaySeconds: number;
      waitForResource?: "heavy" | "scan";
      reason: string;
    }
  | {
      action: "final_wrapup";
      recoveryKind: ScheduledTaskRecoveryKind;
      attempt: number;
      maxAttempts: number;
      reason: string;
    };

const PERMANENT_NON_RECOVERABLE_RE =
  /\b(?:400|401|402|403|404)\b|invalid[_\s-]?api[_\s-]?key|authentication failed|unauthorized|forbidden|insufficient[_\s-]?(?:quota|balance|credits|funds)|billing|credit balance|model[_\s-]?not[_\s-]?found|unknown model|enoent|command not found|未安装|未配置\s*api\s*key|密钥无效|余额不足|权限不足|用户拒绝/i;

const TRANSIENT_NETWORK_RE =
  /\b(?:408|429|500|502|503|504|52\d)\b|upstream|connect error|disconnect|reset before headers|econnreset|etimedout|enotfound|econnrefused|socket hang up|fetch failed|network|tls|ssl|rate.?limit|overloaded|temporarily unavailable|too many requests|服务繁忙|网络波动|探活未通/i;

export function isPermanentNonRecoverableError(error?: string): boolean {
  if (!error) return false;
  return PERMANENT_NON_RECOVERABLE_RE.test(error);
}

export function isTransientNetworkError(error?: string): boolean {
  if (!error) return false;
  return TRANSIENT_NETWORK_RE.test(error);
}

function clampAttempts(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) {
    return DEFAULT_AUTO_RECOVERY_MAX_ATTEMPTS;
  }
  return Math.max(1, Math.min(5, Math.round(raw)));
}

function computeDelaySeconds(kind: ScheduledTaskRecoveryKind, nextAttempt: number): number {
  const idx = Math.max(0, Math.min(2, nextAttempt - 1));
  if (kind === "resource_defer") {
    return [60, 90, 120][idx]!;
  }
  if (kind === "transient_network") {
    return [45, 90, 180][idx]!;
  }
  return [30, 60, 120][idx]!;
}

/**
 * Pure policy classifier deciding whether an unexpectedly interrupted turn should:
 * 1) schedule a bounded `self_check` auto-recovery timer (attempts 1..3),
 * 2) emit a deterministic final wrap-up (when recovery attempts are exhausted), or
 * 3) skip auto-recovery (manual stop, interactive choice, permanent config/auth block, or agent already scheduled self_check).
 */
export function classifyAutoRecoveryDecision(
  input: AutoRecoveryDecisionInput,
): AutoRecoveryDecision {
  if (!input.error && !input.resourceDeferred && !input.timedOut && !input.abortedMidTask) {
    return { action: "skip", reason: "turn_succeeded" };
  }
  if (input.wasAborted || input.signalAborted) {
    return { action: "skip", reason: "user_aborted" };
  }
  if (input.hasInteractivePrompt) {
    return { action: "skip", reason: "awaiting_user_choice" };
  }
  if (input.isDemoMode) {
    return { action: "skip", reason: "demo_mode" };
  }
  if (input.alreadyHasActiveSelfCheck) {
    return { action: "skip", reason: "self_check_already_scheduled" };
  }
  if (input.timeoutReason === "loop_detected") {
    return { action: "skip", reason: "loop_breaker_terminal" };
  }
  if (input.permissionDenied && !input.resourceDeferred) {
    return { action: "skip", reason: "permission_or_policy_denied" };
  }
  if (!input.resourceDeferred && isPermanentNonRecoverableError(input.error)) {
    return { action: "skip", reason: "permanent_config_or_auth_error" };
  }

  let recoveryKind: ScheduledTaskRecoveryKind;
  if (input.resourceDeferred) {
    recoveryKind = "resource_defer";
  } else if (isTransientNetworkError(input.error)) {
    recoveryKind = "transient_network";
  } else if (input.timedOut) {
    recoveryKind = "timeout_stall";
  } else if (input.abortedMidTask || input.executedToolsCount > 0) {
    recoveryKind = "mid_task_drop";
  } else {
    recoveryKind = "unexpected_error";
  }

  const incoming = input.incomingRecoveryMeta;
  const currentAttempt = incoming?.recoveryKind ? Math.max(1, incoming.attempt ?? 1) : 0;
  const maxAttempts = clampAttempts(incoming?.maxAttempts);

  if (currentAttempt >= maxAttempts) {
    return {
      action: "final_wrapup",
      recoveryKind,
      attempt: currentAttempt,
      maxAttempts,
      reason: `recovery_budget_exhausted_${currentAttempt}_of_${maxAttempts}`,
    };
  }

  const nextAttempt = currentAttempt + 1;
  return {
    action: "schedule_retry",
    recoveryKind,
    nextAttempt,
    maxAttempts,
    delaySeconds: computeDelaySeconds(recoveryKind, nextAttempt),
    ...(recoveryKind === "resource_defer"
      ? { waitForResource: input.resourceDeferredKind || "heavy" }
      : {}),
    reason: `recoverable_${recoveryKind}`,
  };
}

/**
 * Extracts a concise, clean original objective string so multi-hop recovery prompts
 * never nest `[异常自动复查接力 ...]` prefixes inside each other.
 */
export function extractOriginObjective(
  userText: string,
  incomingRecoveryMeta?: ScheduledTaskSelfCheckMeta,
): string {
  if (incomingRecoveryMeta?.originObjective?.trim()) {
    return incomingRecoveryMeta.originObjective.trim().slice(0, 220);
  }
  const cleaned = String(userText || "")
    .replace(/^\[(?:后台任务自动复查|异常自动复查[^\]]*|定时执行)[^\]]*\]\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "完成当前会话未收尾任务";
  return cleaned.length <= 220 ? cleaned : `${cleaned.slice(0, 220)}…`;
}

export function buildAutoRecoveryTaskPayload(opts: {
  decision: Extract<AutoRecoveryDecision, { action: "schedule_retry" }>;
  userText: string;
  failureReason: string;
  completedToolsCount: number;
  incomingRecoveryMeta?: ScheduledTaskSelfCheckMeta;
  locale?: "zh-CN" | "en";
}): {
  title: string;
  prompt: string;
  selfCheckMeta: ScheduledTaskSelfCheckMeta;
} {
  const isZh = opts.locale !== "en";
  const originObjective = extractOriginObjective(opts.userText, opts.incomingRecoveryMeta);
  const compactReason = String(opts.failureReason || "执行意外中断")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 220);

  const kindLabelZh: Record<ScheduledTaskRecoveryKind, string> = {
    resource_defer: "算力排队续跑",
    transient_network: "网络波动重连续跑",
    timeout_stall: "超时断点续跑",
    mid_task_drop: "中途断尾复查续跑",
    unexpected_error: "异常自动复查续跑",
  };
  const kindLabelEn: Record<ScheduledTaskRecoveryKind, string> = {
    resource_defer: "Compute Queue Resume",
    transient_network: "Network Retry Resume",
    timeout_stall: "Timeout Resume",
    mid_task_drop: "Mid-Task Recovery",
    unexpected_error: "Auto Recovery Check",
  };

  const title = isZh
    ? `${kindLabelZh[opts.decision.recoveryKind]} (${opts.decision.nextAttempt}/${opts.decision.maxAttempts})`
    : `${kindLabelEn[opts.decision.recoveryKind]} (${opts.decision.nextAttempt}/${opts.decision.maxAttempts})`;

  const progressNote =
    opts.completedToolsCount > 0
      ? isZh
        ? `上轮已完成 ${opts.completedToolsCount} 次工具操作。`
        : `Previous turn completed ${opts.completedToolsCount} tool operations.`
      : "";

  const prompt = isZh
    ? `恢复并完成此前中断的任务：${originObjective}${progressNote ? `\n${progressNote}` : ""}\n中断原因：${compactReason}`
    : `Recover and finish interrupted task: ${originObjective}${progressNote ? `\n${progressNote}` : ""}\nInterruption reason: ${compactReason}`;

  return {
    title,
    prompt,
    selfCheckMeta: {
      attempt: opts.decision.nextAttempt,
      maxAttempts: opts.decision.maxAttempts,
      jobStartedAt: opts.incomingRecoveryMeta?.jobStartedAt || new Date().toISOString(),
      estimatedSeconds: opts.decision.delaySeconds,
      ...(opts.decision.waitForResource ? { waitForResource: opts.decision.waitForResource } : {}),
      recoveryKind: opts.decision.recoveryKind,
      originObjective,
      lastFailureReason: compactReason,
    },
  };
}

export function buildAutoRecoveryScheduledNotice(opts: {
  decision: Extract<AutoRecoveryDecision, { action: "schedule_retry" }>;
  locale?: "zh-CN" | "en";
}): string {
  const isZh = opts.locale !== "en";
  const { nextAttempt, maxAttempts, delaySeconds, waitForResource } = opts.decision;
  if (!isZh) {
    const slotNote = waitForResource
      ? ` (will wake immediately once the host ${waitForResource} slot frees)`
      : "";
    return `⏱️ **Auto-recovery scheduled (${nextAttempt}/${maxAttempts})**: Tedcub will automatically wake this partner in ~${delaySeconds}s${slotNote} to check progress and finish wrapping up — no manual nudge needed.`;
  }
  const slotNote = waitForResource
    ? `（若宿主机${waitForResource === "heavy" ? "重算力" : "检索"}槽提前空闲会立刻秒级唤醒）`
    : "";
  return `⏱️ **已自动挂起第 ${nextAttempt}/${maxAttempts} 次异常复查接力**：约 ${delaySeconds} 秒后自动唤醒继续检查进度并收尾${slotNote}，期间无需手动催促（你若直接发新消息会自动接管并取消本次兜底定时器）。`;
}

export function buildFinalRecoveryExhaustedWrapUp(opts: {
  decision: Extract<AutoRecoveryDecision, { action: "final_wrapup" }>;
  userText: string;
  failureReason: string;
  steps: ExecutionStep[];
  incomingRecoveryMeta?: ScheduledTaskSelfCheckMeta;
  locale?: "zh-CN" | "en";
}): string {
  const isZh = opts.locale !== "en";
  const originObjective = extractOriginObjective(opts.userText, opts.incomingRecoveryMeta);
  const compactReason = String(opts.failureReason || "未知执行异常")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 260);
  const doneTools = opts.steps
    .filter((s) => s.kind === "tool" && s.state === "done")
    .slice(-6)
    .map((s) => `- ${s.title}${s.detail ? `：${s.detail.slice(0, 100)}` : ""}`);

  if (!isZh) {
    return [
      `### Final Auto-Recovery Wrap-Up (${opts.decision.attempt}/${opts.decision.maxAttempts} attempts exhausted)`,
      `- **Original task**: ${originObjective}`,
      `- **Blocking reason**: ${compactReason}`,
      ...(doneTools.length > 0 ? [`- **Recent completed steps**:`, ...doneTools] : []),
      `- **Next step**: Automatic retries have stopped to prevent infinite loops. Please inspect the error above (or check network/model channel / host workload) and reply whenever you want me to continue.`,
    ].join("\n");
  }

  return [
    `### 异常自动复查最终收尾（已完成 ${opts.decision.attempt}/${opts.decision.maxAttempts} 次自动重试）`,
    `- **原定任务**：${originObjective}`,
    `- **最终卡点**：${compactReason}`,
    ...(doneTools.length > 0 ? [`- **本轮已完成的最近操作**：`, ...doneTools] : []),
    `- **处理结论**：为避免无限重试消耗，自动复查已正常收口停止。请你确认上述卡点（如网络/模型通道/宿主机算力占用或环境依赖）后随时回复，我可立即接着收尾。`,
  ].join("\n");
}
