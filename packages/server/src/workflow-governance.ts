import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  WorkflowEvolutionTrend,
  WorkflowFindingEvolutionCategory,
  WorkflowGateAuthority,
  WorkflowGateChoice,
  WorkflowGateDecision,
  WorkflowGateState,
  WorkflowNewFindingBreakdownItem,
  WorkflowRejectedBotAnswer,
  WorkflowRetrospectiveResult,
  WorkflowReviewFinding,
  WorkflowReviewRecord,
  WorkflowRoundEvolution,
  WorkflowStageId,
  WorkflowStageRuntimeState,
} from "@chat-sop/sop-kernel";

export const DEFAULT_MAX_BOT_AUTO_GATE_ROUNDS = 3;
export const DEFAULT_MAX_BOT_AUTO_HANDOFF_RETRIES = 2;
export const DEFAULT_MAX_BOT_AUTO_LONG_TASK_CONTINUES = 2;

const OWNER_ZH: Record<string, string> = {
  frontend: "前端",
  backend: "后端",
  contract: "接口契约",
};

export const TREND_TEXT_ZH: Record<WorkflowEvolutionTrend, string> = {
  passed: "已经没有必须修的问题",
  nitpick_only: "核心流程已通，剩下的都是边角挑刺",
  regression_detected: "返修引入了新的回归",
  stagnant: "主干问题没有进展",
  converging: "问题正在收敛",
  initial: "首轮审阅还有核心问题",
};

const ESCALATION_TEXT_ZH: Record<string, string> = {
  explicit_human_gate_mode: "这次任务指定了每轮都由主人拍板",
  bot_auto_limit_exhausted: "项目 bot 的自主续修额度已经用完",
  consecutive_regressions: "连续两轮返修都冒出新的回归，继续自动修可能越修越乱",
  stagnant_core_blockers: "主干问题连续几轮没有进展",
  workspace_conflict: "工作区目录存在冲突",
  workspace_unverified: "工作区路径尚未核实清楚",
  handoff_not_pure_termination: "交接存在除等待收尾外的未核实项",
  bot_auto_handoff_limit_exhausted: "项目 bot 自主重新核实交接的次数已用完",
  longtask_invalid_handoff: "长任务登记信息未通过校验",
  longtask_unhealthy: "长任务状态异常或无法确认正常运行",
  bot_auto_longtask_continue_limit_exhausted: "项目 bot 自主续等长任务的次数已用完",
  all_candidates_exhausted: "配置里的候选模型都已失败",
  longtask_requires_human_input: "长任务需要业务输入或业务拍板",
  bot_choice_not_allowed: "项目 bot 提交了不允许自主选择的动作",
};

const NITPICK_PATTERN = new RegExp(
  [
    "极端输入",
    "极端组合",
    "极端情况下",
    "低概率",
    "理论上",
    "假设性",
    "过度防御",
    "命名洁癖",
    "结构洁癖",
    "代码风格",
    "体验偏好",
    "纯属偏好",
    "nitpick",
    "hypothetical",
    "purely cosmetic",
  ].join("|"),
  "i",
);

const REGRESSION_PATTERN = new RegExp(
  [
    "回归",
    "改坏",
    "原本正常",
    "原来正常",
    "之前正常",
    "破坏原有",
    "破坏了原",
    "修.{0,12}坏",
    "新引入",
    "引入了新",
    "导致原有.{0,20}失败",
    "数据丢失",
    "安全漏洞",
    "崩溃",
    "regression",
    "broke",
    "broken",
    "no longer works",
  ].join("|"),
  "i",
);

export function escalationReasonZh(reason: string): string {
  return ESCALATION_TEXT_ZH[reason] || reason;
}

export function normalizeQuotaCount(raw: unknown, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0
    ? Math.floor(raw)
    : fallback;
}

export function blockingFindings(findings: WorkflowReviewFinding[] = []): WorkflowReviewFinding[] {
  return findings.filter((f) => f.severity === "P0" || f.severity === "P1");
}

function strippedLocation(location: string): string {
  return String(location ?? "")
    .trim()
    .replace(/^([^\s，,]+?):\d+(?::\d+)?(?:-\d+(?::\d+)?)?(?=$|[\s，,])/u, "$1");
}

export function findingIdentity(finding: Pick<WorkflowReviewFinding, "owner" | "location" | "problem">): string {
  return JSON.stringify([
    finding.owner,
    strippedLocation(finding.location),
    String(finding.problem ?? "").trim(),
  ]);
}

export function isNitpickFinding(finding: WorkflowReviewFinding | undefined): boolean {
  return Boolean(finding && finding.category === "edge_case_nitpick" && finding.severity !== "P0");
}

function classifyNewFinding(
  finding: WorkflowReviewFinding,
  ctx: { round: number; reappeared: boolean; reworded: boolean },
): [WorkflowFindingEvolutionCategory, string, boolean] {
  if (finding.category === "regression") {
    return ["real_regression", "审阅标注为回归", true];
  }
  if (isNitpickFinding(finding)) {
    return ["nitpick", "审阅标注为边角挑刺", false];
  }
  if (finding.category === "core_blocker" && finding.introducedInRound === true) {
    return ["real_regression", "审阅标注为本轮返修新引入的核心问题", true];
  }
  const text = String(finding.problem ?? "");
  if (REGRESSION_PATTERN.test(text)) {
    return ["real_regression", "描述中出现回归或破坏原有功能的迹象", true];
  }
  if (finding.severity !== "P0" && NITPICK_PATTERN.test(text)) {
    return ["nitpick", "描述属于极端输入、理论边界或风格洁癖", false];
  }
  if (ctx.reappeared) {
    return ["real_regression", "此前已关闭的问题重新出现（修 A 坏 B）", true];
  }
  if (finding.category === "core_blocker") {
    return ["unclassified", "审阅标注为核心问题，但未指明是否本轮引入", false];
  }
  if (ctx.round >= 1 && ctx.reworded) {
    return ["unclassified", "同一位置问题换了表述，可能仍是旧问题", false];
  }
  if (ctx.round >= 1) {
    return ["real_regression", "复审新冒出的阻断问题（上一轮不存在）", false];
  }
  return ["unclassified", "首轮审阅发现", false];
}

interface InternalRoundStats {
  round: number;
  blocking: WorkflowReviewFinding[];
  keys: string[];
  blockingCount: number;
  fixedFromPrevious: number | null;
  uncertainMatching: boolean;
  items: Array<WorkflowNewFindingBreakdownItem & { explicit: boolean }>;
  realRegressionCount: number;
  explicitRegressionCount: number;
  nitpickCount: number;
  unclassifiedCount: number;
  allNitpick: boolean;
}

/**
 * Multi-round review evolution tracker aligned with T3 Hub v11--v16.
 * Distinguishes real regressions vs low-value nitpicks, detects reappeared bugs and stagnation.
 */
export function analyzeRoundEvolution(
  reviewsByRound: Array<Pick<WorkflowReviewRecord, "findings"> | undefined>,
): WorkflowRoundEvolution {
  const rounds: InternalRoundStats[] = [];
  const everSeen = new Set<string>();

  for (let round = 0; round < reviewsByRound.length; round++) {
    const review = reviewsByRound[round];
    const blocking = review ? blockingFindings(review.findings) : [];
    const keys = blocking.map(findingIdentity);
    const previous = rounds[round - 1];
    let fixedFromPrevious: number | null = null;
    let uncertainMatching = false;
    const items: Array<WorkflowNewFindingBreakdownItem & { explicit: boolean }> = [];

    if (previous) {
      const prevKeys = new Set(previous.keys);
      const currKeys = new Set(keys);
      const place = (f: WorkflowReviewFinding) =>
        JSON.stringify([f.owner, strippedLocation(f.location)]);
      const missing = previous.blocking.filter((f) => !currKeys.has(findingIdentity(f)));
      const unmatchedPlaces = missing.map(place);
      const reworded = new Set<WorkflowReviewFinding>();
      for (const finding of blocking) {
        const idx = prevKeys.has(findingIdentity(finding))
          ? -1
          : unmatchedPlaces.indexOf(place(finding));
        if (idx === -1) continue;
        unmatchedPlaces.splice(idx, 1);
        reworded.add(finding);
      }
      uncertainMatching = reworded.size > 0;
      fixedFromPrevious = missing.length - reworded.size;

      for (const finding of blocking) {
        const key = findingIdentity(finding);
        if (prevKeys.has(key) && finding.introducedInRound !== true) continue;
        const reappeared = everSeen.has(key) && !prevKeys.has(key);
        const [category, reason, explicit] = classifyNewFinding(finding, {
          round,
          reappeared,
          reworded: reworded.has(finding),
        });
        items.push({
          owner: finding.owner,
          severity: finding.severity,
          location: finding.location,
          problem: finding.problem,
          category,
          reason,
          explicit,
        });
      }
    }

    const realRegressionCount = items.filter((item) => item.category === "real_regression").length;
    const explicitRegressionCount = items.filter(
      (item) => item.category === "real_regression" && item.explicit,
    ).length;
    const nitpickCount = items.filter((item) => item.category === "nitpick").length;
    rounds.push({
      round,
      blocking,
      keys,
      blockingCount: blocking.length,
      fixedFromPrevious,
      uncertainMatching,
      items,
      realRegressionCount,
      explicitRegressionCount,
      nitpickCount,
      unclassifiedCount: items.length - realRegressionCount - nitpickCount,
      allNitpick: blocking.length > 0 && blocking.every(isNitpickFinding),
    });
    keys.forEach((k) => everSeen.add(k));
  }

  const last = rounds[rounds.length - 1];
  const countBack = (predicate: (curr: InternalRoundStats, prev: InternalRoundStats) => boolean) => {
    let count = 0;
    for (let i = rounds.length - 1; i >= 1 && predicate(rounds[i], rounds[i - 1]); i--) {
      count++;
    }
    return count;
  };

  const consecutiveRegressionRounds = countBack(
    (curr, prev) =>
      curr.realRegressionCount > 0 &&
      (curr.blockingCount >= prev.blockingCount || curr.explicitRegressionCount > 0),
  );
  const stagnantRounds = countBack(
    (curr, prev) => curr.blockingCount >= prev.blockingCount && curr.fixedFromPrevious === 0,
  );
  const previous = rounds[rounds.length - 2];

  let trend: WorkflowEvolutionTrend;
  if (!last || last.blockingCount === 0) trend = "passed";
  else if (last.allNitpick) trend = "nitpick_only";
  else if (last.realRegressionCount > 0) trend = "regression_detected";
  else if (!previous) trend = "initial";
  else if (stagnantRounds > 0) trend = "stagnant";
  else trend = "converging";

  return {
    blockingCountsByRound: rounds.map((r) => r.blockingCount),
    fixedFromPrevious: last?.fixedFromPrevious ?? null,
    uncertainMatching: last?.uncertainMatching ?? false,
    newlyIntroducedCount: last?.items.length ?? 0,
    newlyIntroducedBreakdown: {
      realRegressionCount: last?.realRegressionCount ?? 0,
      nitpickCount: last?.nitpickCount ?? 0,
      unclassifiedCount: last?.unclassifiedCount ?? 0,
      items: (last?.items ?? []).map(({ explicit: _explicit, ...item }) => item),
    },
    allCurrentBlockersAreNitpick: last?.allNitpick ?? false,
    consecutiveRegressionRounds,
    stagnantRounds,
    trend,
  };
}

export function evaluateReviewGateAuthority(input: {
  gateMode: "bot-auto" | "human";
  needsFix: boolean;
  evolution: WorkflowRoundEvolution;
  botAutoGateRoundsUsed: number;
  maxBotAutoGateRounds: number;
}): WorkflowGateAuthority {
  const remaining = Math.max(0, input.maxBotAutoGateRounds - input.botAutoGateRoundsUsed);
  const base = {
    gateMode: input.gateMode,
    maxBotAutoGateRounds: input.maxBotAutoGateRounds,
    botAutoGateRoundsUsed: input.botAutoGateRoundsUsed,
    botAutoGateRoundsRemaining: remaining,
  };
  const human = (escalationReasons: string[], recommendedReason: string): WorkflowGateAuthority => ({
    ...base,
    authority: "human",
    mustEscalateToHuman: true,
    escalationReasons,
    allowedBotChoices: [],
    recommendedAction: "human-review",
    recommendedReason,
  });
  const bot = (
    recommendedAction: string,
    allowedBotChoices: WorkflowGateChoice[],
    recommendedReason: string,
  ): WorkflowGateAuthority => ({
    ...base,
    authority: "project-bot",
    mustEscalateToHuman: false,
    escalationReasons: [],
    allowedBotChoices,
    recommendedAction,
    recommendedReason,
  });

  if (input.gateMode === "human") {
    return human(["explicit_human_gate_mode"], "这次任务指定由主人逐轮拍板。");
  }
  if (!input.needsFix) {
    return bot(
      "summarize",
      ["summarize", "fix-all", "instruct-frontend", "instruct-backend", "instruct-contract", "stop"],
      "没有必须修的阻断问题，可直接收口进入最终总结并停在提交前等主人总审。",
    );
  }
  if (input.evolution.allCurrentBlockersAreNitpick) {
    return bot(
      "summarize",
      ["summarize", "stop"],
      "核心流程和主要验收已通，剩余均为边角挑刺，建议直接收口并将边角项记作备注，不再空转返修。",
    );
  }
  if (input.evolution.consecutiveRegressionRounds >= 2) {
    return human(
      ["consecutive_regressions"],
      "连续两轮返修都引入了新的回归，需要主人拍板收窄范围、回退还是停止。",
    );
  }
  if (remaining <= 0) {
    return human(
      [
        "bot_auto_limit_exhausted",
        ...(input.evolution.stagnantRounds >= 2 ? ["stagnant_core_blockers"] : []),
      ],
      "项目 bot 的自主续修额度已用完，是否继续修必须由主人决定。",
    );
  }
  if (input.evolution.newlyIntroducedBreakdown.realRegressionCount > 0) {
    return bot(
      "instruct-narrow",
      ["instruct-backend", "instruct-frontend", "instruct-contract", "summarize", "stop"],
      "本轮返修引入了新回归，禁止整体盲目重修，请定向下发收窄指示让对应端回退过度改动、只修核心问题。",
    );
  }
  return bot(
    "fix-all",
    ["fix-all", "instruct-backend", "instruct-frontend", "instruct-contract", "summarize", "stop"],
    "核心问题仍在收敛中且自主额度有余，项目 bot 可继续安排一轮返修。",
  );
}

export function evaluateHandoffGateAuthority(input: {
  gateMode: "bot-auto" | "human";
  pending: string[];
  workspaceConflicts: string[];
  botAutoHandoffRetriesUsed: number;
  maxBotAutoHandoffRetries: number;
}): WorkflowGateAuthority {
  const remaining = Math.max(0, input.maxBotAutoHandoffRetries - input.botAutoHandoffRetriesUsed);
  const base = {
    gateMode: input.gateMode,
    botAutoHandoffRetriesUsed: input.botAutoHandoffRetriesUsed,
    maxBotAutoHandoffRetries: input.maxBotAutoHandoffRetries,
    botAutoHandoffRetriesRemaining: remaining,
  };
  const reasons: string[] = [];
  if (input.gateMode === "human") reasons.push("explicit_human_gate_mode");
  if (input.workspaceConflicts.length > 0) reasons.push("workspace_conflict");
  if (input.pending.includes("workspace")) reasons.push("workspace_unverified");
  const isPureTermination =
    input.pending.length === 1 &&
    input.pending[0] === "termination" &&
    input.workspaceConflicts.length === 0;
  if (
    !reasons.includes("workspace_conflict") &&
    !reasons.includes("workspace_unverified") &&
    !isPureTermination
  ) {
    reasons.push("handoff_not_pure_termination");
  }
  if (remaining <= 0) reasons.push("bot_auto_handoff_limit_exhausted");
  if (reasons.length > 0) {
    return {
      ...base,
      authority: "human",
      mustEscalateToHuman: true,
      escalationReasons: reasons,
      allowedBotChoices: [],
      recommendedAction: "human-review",
      recommendedReason: reasons.some((r) => r.startsWith("workspace"))
        ? "工作区目录存在冲突或尚未核实清楚，放行下一个模型存在并行写冲突风险，必须由主人确认。"
        : "交接关口需要主人确认后再放行。",
    };
  }
  return {
    ...base,
    authority: "project-bot",
    mustEscalateToHuman: false,
    escalationReasons: [],
    allowedBotChoices: ["retry"],
    recommendedAction: "retry",
    recommendedReason: "工作区无冲突，仅等待原对话自然收尾；项目 bot 核实空闲后可提交 retry 放行。",
  };
}

export function evaluateLongTaskLimitAuthority(input: {
  gateMode: "bot-auto" | "human";
  healthy: boolean;
  registrationError?: boolean;
  botAutoLongTaskContinuesUsed: number;
  maxBotAutoLongTaskContinues: number;
}): WorkflowGateAuthority {
  const remaining = Math.max(
    0,
    input.maxBotAutoLongTaskContinues - input.botAutoLongTaskContinuesUsed,
  );
  const base = {
    gateMode: input.gateMode,
    botAutoLongTaskContinuesUsed: input.botAutoLongTaskContinuesUsed,
    maxBotAutoLongTaskContinues: input.maxBotAutoLongTaskContinues,
    botAutoLongTaskContinuesRemaining: remaining,
  };
  const reasons: string[] = [];
  if (input.gateMode === "human") reasons.push("explicit_human_gate_mode");
  if (input.registrationError) reasons.push("longtask_invalid_handoff");
  else if (!input.healthy) reasons.push("longtask_unhealthy");
  if (remaining <= 0) reasons.push("bot_auto_longtask_continue_limit_exhausted");
  if (reasons.length > 0) {
    return {
      ...base,
      authority: "human",
      mustEscalateToHuman: true,
      escalationReasons: reasons,
      allowedBotChoices: [],
      recommendedAction: "human-review",
      recommendedReason: "长任务状态或自主续等额度需要主人确认后再决定继续等待还是停止。",
    };
  }
  return {
    ...base,
    authority: "project-bot",
    mustEscalateToHuman: false,
    escalationReasons: [],
    allowedBotChoices: ["continue"],
    recommendedAction: "continue",
    recommendedReason: "原长任务仍在正常运行且未报错，项目 bot 可在自主续等额度内选择 continue 继续等待。",
  };
}

export function evaluateSwitchGateAuthority(gateMode: "bot-auto" | "human"): WorkflowGateAuthority {
  return {
    gateMode,
    authority: "human",
    mustEscalateToHuman: true,
    escalationReasons: [
      ...(gateMode === "human" ? ["explicit_human_gate_mode"] : []),
      "all_candidates_exhausted",
    ],
    allowedBotChoices: [],
    recommendedAction: "human-review",
    recommendedReason: "配置里的候选模型均已失败；是否切换外部模型或降级本地模型必须由主人决定。",
  };
}

export function evaluateLongTaskInputAuthority(
  gateMode: "bot-auto" | "human",
): WorkflowGateAuthority {
  return {
    gateMode,
    authority: "human",
    mustEscalateToHuman: true,
    escalationReasons: [
      ...(gateMode === "human" ? ["explicit_human_gate_mode"] : []),
      "longtask_requires_human_input",
    ],
    allowedBotChoices: [],
    recommendedAction: "human-review",
    recommendedReason: "长任务需要业务输入或业务拍板，必须由主人亲自提供。",
  };
}

/**
 * Checks whether a project-bot answer violates gate authority or allowedBotChoices.
 * When violated, records the rejection and reopens the gate as `<baseGateId>-human-<k>`
 * locked strictly to human-only authority.
 */
export function checkAndReopenOnBotOverreach(
  gate: WorkflowGateState,
  choice: WorkflowGateChoice,
  reason?: string,
): {
  rejected: boolean;
  reopenedGate?: WorkflowGateState;
  causes: string[];
  humanMessage?: string;
} {
  const auth = gate.authority;
  const disallowedByAuthority =
    gate.humanOnly ||
    Boolean(auth?.mustEscalateToHuman) ||
    (auth ? auth.authority === "human" : false);
  const disallowedChoice =
    Boolean(auth && auth.allowedBotChoices.length > 0 && !auth.allowedBotChoices.includes(choice));

  if (!disallowedByAuthority && !disallowedChoice) {
    return { rejected: false, causes: [] };
  }

  const causes =
    disallowedByAuthority && auth?.escalationReasons && auth.escalationReasons.length > 0
      ? [...auth.escalationReasons]
      : disallowedChoice
        ? ["bot_choice_not_allowed"]
        : ["explicit_human_gate_mode"];

  const record: WorkflowRejectedBotAnswer = {
    wait: gate.gateId,
    choice,
    ...(reason?.trim() ? { reason: reason.trim() } : {}),
    cause: causes,
    rejectedAt: new Date().toISOString(),
  };

  const baseGateId = gate.baseGateId || gate.gateId.replace(/-human-\d+$/, "");
  const nextAttempt = (gate.reopenAttempt ?? 0) + 1;
  const nextGateId = `${baseGateId}-human-${nextAttempt}`;
  const reasonZh = Array.from(new Set(causes)).map(escalationReasonZh).join("；");

  const nextAuthority: WorkflowGateAuthority | undefined = auth
    ? {
        ...auth,
        authority: "human",
        mustEscalateToHuman: true,
        escalationReasons: Array.from(new Set([...auth.escalationReasons, ...causes])),
        allowedBotChoices: [],
        recommendedAction: "human-review",
      }
    : undefined;

  const reopenedGate: WorkflowGateState = {
    ...gate,
    gateId: nextGateId,
    baseGateId,
    reopenAttempt: nextAttempt,
    humanOnly: true,
    authority: nextAuthority,
    rejectedBotAnswers: [...(gate.rejectedBotAnswers || []), record],
    reason: `此关口已升级为主人专属关口（${nextGateId}），项目 bot 的自主作答「${choice}」被拒：${reasonZh}`,
    openedAt: new Date().toISOString(),
  };

  const humanMessage =
    `权限拦截并重开关口（${nextGateId}）：项目 bot 提交的动作「${choice}」未被采纳（原因：${reasonZh}）。` +
    `已将该关口锁定为主人专属（humanOnly=true），请由主人在界面亲自拍板。`;

  return {
    rejected: true,
    reopenedGate,
    causes,
    humanMessage,
  };
}

export function renderEvolutionSummary(
  evolution: WorkflowRoundEvolution,
  authority?: WorkflowGateAuthority,
): string {
  const counts = evolution.blockingCountsByRound
    .map((count, round) => `第 ${round} 轮 ${count} 个`)
    .join("，");
  const lines = [
    "多轮返修演化监测：",
    `- 各轮阻断问题数：${counts || "暂无"}`,
    evolution.fixedFromPrevious === null
      ? "- 首轮审阅，尚无历史返修对比"
      : `- 较上一轮确认关闭：${evolution.fixedFromPrevious} 个${evolution.uncertainMatching ? "（含同位置改写，按保守口径计）" : ""}`,
    evolution.newlyIntroducedCount > 0
      ? `- 本轮新冒出 ${evolution.newlyIntroducedCount} 个（真回归 ${evolution.newlyIntroducedBreakdown.realRegressionCount} / 边角挑刺 ${evolution.newlyIntroducedBreakdown.nitpickCount} / 待归类 ${evolution.newlyIntroducedBreakdown.unclassifiedCount}）`
      : "- 本轮未引入新的阻断问题",
    `- 演化趋势：${TREND_TEXT_ZH[evolution.trend] || evolution.trend}（连续回归 ${evolution.consecutiveRegressionRounds} 轮，停滞 ${evolution.stagnantRounds} 轮）`,
  ];
  if (authority && typeof authority.botAutoGateRoundsUsed === "number") {
    lines.push(
      `- 自主续修额度：已用 ${authority.botAutoGateRoundsUsed}/${authority.maxBotAutoGateRounds ?? DEFAULT_MAX_BOT_AUTO_GATE_ROUNDS} 次，剩余 ${authority.botAutoGateRoundsRemaining ?? 0} 次；裁决归属：${authority.mustEscalateToHuman ? "须主人拍板" : "项目 bot 可自主作答"}`,
    );
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Read-only Retrospective Lesson Extraction (never throws; degrades gracefully)
// ---------------------------------------------------------------------------

const TOPIC_RULES: Array<[string, RegExp]> = [
  ["credential-redaction", /凭据|脱敏|token|secret|password|cookie|authorization|密钥/i],
  ["path-boundary", /路径穿越|符号链接|symlink|path traversal|越界|路径边界/i],
  ["test-environment", /测试|单测|回归测试|test|pytest|node --test|夹具|fixture/i],
  ["provider-availability", /提供方|503|429|超时|timeout|断流|unschedulable|下线|退役|模型不可用/i],
  ["workspace-handoff", /worktree|工作区|交接|handoff|接替/i],
  ["long-task", /长任务|GPU|队列|watcher|systemd|挂起/i],
  ["contract-drift", /契约|接口|字段|schema/i],
  ["concurrency-lock", /并发|锁|lock|竞态|race/i],
  ["data-integrity", /数据丢失|覆盖|回滚|损坏|结果失真/i],
  ["user-facing-copy", /文案|提示|错误信息|说人话|通知/i],
];

const PLACEHOLDER_REASONS = new Set(["", "fixture", "ok", "test", "测试", "无", "同上"]);
const CROSS_PROJECT_RE = /协作|规范|所有项目|全局|工作流|项目 bot|项目经理|跨项目/;

function oneLine(val: string): string {
  return String(val ?? "")
    .replace(/\s*\n+\s*/g, " ")
    .trim();
}

function normalizeLessonText(text: string): string {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[\s，。,.;；:：、"'“”‘’`()（）[\]【】]+/g, " ")
    .replace(/\d+/g, "#")
    .trim();
}

function topicSlug(text: string): string {
  for (const [slug, pattern] of TOPIC_RULES) {
    if (pattern.test(text)) return slug;
  }
  return `general-${createHash("sha256").update(normalizeLessonText(text)).digest("hex").slice(0, 8)}`;
}

function lessonFingerprint(type: string, title: string, how: string): string {
  return createHash("sha256")
    .update(`${type}\n${normalizeLessonText(title)}\n${normalizeLessonText(how)}`)
    .digest("hex")
    .slice(0, 16);
}

export interface LessonSignal {
  source: "review_blocker" | "human_correction" | "environment_pitfall" | "summary_signal";
  scope: "project" | "global";
  type: "lesson" | "rule-candidate";
  title: string;
  why: string;
  how: string;
  fingerprint: string;
  slug: string;
}

function parseSummaryRetroSignals(summaryText: string): Array<{ title: string; why: string; how: string }> {
  const match = String(summaryText ?? "").match(
    /#{2,4}\s*复盘候选信号\s*\n([\s\S]*?)(?=\n#{1,4}\s|\s*$)/,
  );
  if (!match) return [];
  return match[1]
    .split("\n")
    .map((line) => line.match(/^\s*[-*]\s+(.+)$/)?.[1]?.trim())
    .filter((line): line is string => Boolean(line && !/^（?无）?$/.test(line)))
    .map((line) => {
      const why = line.match(/原因[:：]\s*([^；;）)]+)/)?.[1]?.trim();
      const how = line.match(/做法[:：]\s*([^；;）)]+)/)?.[1]?.trim();
      const title = line.replace(/[（(]\s*原因[:：][\s\S]*$/, "").trim();
      return { title, why: why ?? title, how: how ?? title };
    });
}

export function extractLessonSignals(input: {
  reviews: WorkflowReviewRecord[];
  gateDecisions: WorkflowGateDecision[];
  stages: Record<WorkflowStageId, WorkflowStageRuntimeState>;
  summaryText?: string;
}): LessonSignal[] {
  const signals: LessonSignal[] = [];
  const add = (sig: Omit<LessonSignal, "fingerprint" | "slug">) => {
    const title = oneLine(sig.title).slice(0, 120);
    const why = oneLine(sig.why).slice(0, 400);
    const how = oneLine(sig.how).slice(0, 400);
    if (!title || !how) return;
    const fingerprint = lessonFingerprint(sig.type, title, how);
    if (signals.some((s) => s.fingerprint === fingerprint)) return;
    signals.push({
      ...sig,
      title,
      why,
      how,
      fingerprint,
      slug: topicSlug(`${title} ${why} ${how}`),
    });
  };

  // 1. Resolved review blockers from earlier rounds (root cause + working fix).
  const finalKeys = new Set(
    blockingFindings(input.reviews[input.reviews.length - 1]?.findings ?? []).map(findingIdentity),
  );
  const seen = new Set<string>();
  for (let i = 0; i < input.reviews.length - 1; i++) {
    for (const f of blockingFindings(input.reviews[i]?.findings ?? [])) {
      const key = findingIdentity(f);
      if (seen.has(key) || finalKeys.has(key) || isNitpickFinding(f)) continue;
      seen.add(key);
      add({
        source: "review_blocker",
        scope: "project",
        type: "lesson",
        title: `${OWNER_ZH[f.owner] || f.owner}：${f.problem}`,
        why: f.problem,
        how: f.suggestion,
      });
    }
  }

  // 2. Explicit human corrections at gates.
  for (const dec of input.gateDecisions) {
    const reason = String(dec.reason ?? "").trim();
    if (dec.decidedBy !== "human" || PLACEHOLDER_REASONS.has(reason.toLowerCase()) || reason.length < 6) {
      continue;
    }
    if (!/^instruct-|^fix-all$/.test(dec.choice)) continue;
    const isGlobal = CROSS_PROJECT_RE.test(reason);
    add({
      source: "human_correction",
      scope: isGlobal ? "global" : "project",
      type: isGlobal ? "rule-candidate" : "lesson",
      title: `主人纠正：${reason.slice(0, 60)}`,
      why: `第 ${dec.round} 轮关口主人给出的明确指示`,
      how: reason,
    });
  }

  // 3. Repeated model/provider failures across stage attempts.
  let failedAttempts = 0;
  const failedModels = new Set<string>();
  for (const st of Object.values(input.stages || {})) {
    for (const att of st?.attempts || []) {
      if (att.outcome === "failed" || att.outcome === "superseded") {
        failedAttempts += 1;
        failedModels.add(`${att.mode}/${att.model}`);
      }
    }
  }
  if (failedAttempts >= 2) {
    add({
      source: "environment_pitfall",
      scope: "global",
      type: "lesson",
      title: `单次运行多次触发候选模型切换（${Array.from(failedModels).slice(0, 3).join("、")}）`,
      why: `本次运行出现 ${failedAttempts} 次阶段模型失败并切换候选链`,
      how: "核查对应 provider 额度与连通性，必要时在 workflow-profiles.json 调整候选链顺序（须主人确认）",
    });
  }

  // 4. Optional structured signals explicitly emitted by summary stage.
  for (const s of parseSummaryRetroSignals(input.summaryText || "")) {
    add({
      source: "summary_signal",
      scope: CROSS_PROJECT_RE.test(s.title) ? "global" : "project",
      type: "lesson",
      ...s,
    });
  }

  return signals;
}

function renderLessonDraftMarkdown(input: {
  runId: string;
  projectRoot: string;
  projectSlug: string;
  createdAt: string;
  signals: LessonSignal[];
}): string {
  const esc = (v: string) => oneLine(v).replace(/^([>|&*!%@`#'"-])/, " $1").trim();
  const head = [
    "---",
    `run_id: ${input.runId}`,
    `project: ${esc(input.projectRoot)}`,
    `project_slug: ${input.projectSlug}`,
    `created_at: ${input.createdAt}`,
    `entry_count: ${input.signals.length}`,
    "status: pending",
    "---",
    "",
    `# 结项复盘草稿：${input.projectSlug}`,
    "",
    "以下教训由工作流在结项阶段只读提取，尚未生效；经主人审核确认后方可沉淀为项目或全局规范。",
  ];
  const entries = input.signals.map((sig, idx) =>
    [
      "",
      `## 条目 ${idx + 1}：${sig.title}`,
      "",
      "```lesson",
      `id: lesson-${sig.slug}-${input.runId}-${idx + 1}`,
      `scope: ${sig.scope}`,
      `type: ${sig.type}`,
      `slug: ${sig.slug}`,
      `fingerprint: ${sig.fingerprint}`,
      `source: ${sig.source}`,
      `title: ${esc(sig.title)}`,
      `why: ${esc(sig.why)}`,
      `how_to_apply: ${esc(sig.how)}`,
      `evidence_run_id: ${input.runId}`,
      `project: ${esc(input.projectRoot)}`,
      `project_slug: ${input.projectSlug}`,
      `created_at: ${input.createdAt}`,
      "status: pending",
      "```",
    ].join("\n"),
  );
  return [...head, ...entries, ""].join("\n");
}

/**
 * Runs read-only retrospective lesson extraction.
 * NEVER throws: any filesystem or extraction error degrades to `{ status: "degraded" }`
 * so workflow finalization is never blocked.
 */
export function runWorkflowRetrospective(input: {
  runId: string;
  projectRoot: string;
  projectSlug: string;
  runDir: string;
  reviews: WorkflowReviewRecord[];
  gateDecisions: WorkflowGateDecision[];
  stages: Record<WorkflowStageId, WorkflowStageRuntimeState>;
  summaryText?: string;
  extraLessonsDirs?: string[];
  writeFile?: (target: string, body: string) => void;
}): WorkflowRetrospectiveResult {
  const createdAt = new Date().toISOString();
  const writtenPaths: string[] = [];
  let extractedCount = 0;

  try {
    const signals = extractLessonSignals({
      reviews: input.reviews,
      gateDecisions: input.gateDecisions,
      stages: input.stages,
      summaryText: input.summaryText,
    });
    extractedCount = signals.length;
    if (signals.length === 0) {
      return { status: "no_signal", extractedCount: 0, writtenPaths, createdAt };
    }

    const safeRun = String(input.runId || "").replace(/[^A-Za-z0-9_-]/g, "");
    if (!safeRun || !input.runDir) {
      return { status: "no_target", extractedCount, writtenPaths, createdAt };
    }

    const markdown = renderLessonDraftMarkdown({
      runId: safeRun,
      projectRoot: input.projectRoot,
      projectSlug: input.projectSlug,
      createdAt,
      signals,
    });

    const targets = [
      path.join(input.runDir, "lessons.md"),
      ...(input.extraLessonsDirs || []).map((dir) => path.join(dir, "pending", `${safeRun}.md`)),
    ];

    const warnings: string[] = [];
    for (const target of targets) {
      try {
        if (input.writeFile) {
          input.writeFile(target, markdown);
        } else {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, markdown, { encoding: "utf8", mode: 0o644 });
        }
        writtenPaths.push(target);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`${target}：${msg}`);
      }
    }

    if (warnings.length > 0) {
      return {
        status: "degraded",
        extractedCount,
        writtenPaths,
        warning: `复盘草稿部分或全部写入失败（${warnings.join("；")}）`,
        createdAt,
      };
    }
    return { status: "written", extractedCount, writtenPaths, createdAt };
  } catch (err) {
    return {
      status: "degraded",
      extractedCount,
      writtenPaths,
      warning: `复盘提取异常（已降级放行）：${err instanceof Error ? err.message : String(err)}`,
      createdAt,
    };
  }
}
