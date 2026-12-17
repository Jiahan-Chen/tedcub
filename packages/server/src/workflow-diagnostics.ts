import type {
  WorkflowFailureCategory,
  WorkflowModelCandidate,
  WorkflowProfilesFile,
  WorkflowStageId,
} from "@chat-sop/sop-kernel";
import { WORKFLOW_STAGE_ORDER } from "./workflow-profiles.js";

export interface TurnFailureDiagnosis {
  failed: boolean;
  category?: WorkflowFailureCategory;
  reason?: string;
  /**
   * When true, retrying the exact same model will deterministically hit the same block
   * (e.g., quota exhausted, auth failure, safety refusal), so failover should skip
   * remaining same-model retries and immediately move to the next candidate.
   */
  skipSameModelRetries: boolean;
}

const QUOTA_OR_BILLING_PATTERNS: RegExp[] = [
  /you(?:'ve| have)\s+hit\s+your\s+(?:weekly|daily|5-hour|5h|hourly|usage|rate|session|message|credit)\s+limit/i,
  /\bhit\s+your\s+(?:weekly|daily|5-hour|5h|hourly|usage|rate|message)\s+limit\b/i,
  /\b(?:usage|weekly|daily|5-hour|rate|quota)\s+limit\s+(?:reached|exceeded|hit)\b/i,
  /\bquota\s+(?:exceeded|exhausted|limit)\b/i,
  /\brate[_\s-]?limit(?:ed|_exceeded)?\b/i,
  /\b(?:insufficient[_\s-]?quota|insufficient[_\s-]?balance|credit\s+balance\s+is\s+too\s+low|out\s+of\s+credits?|billing\s+hard\s+limit|payment\s+required)\b/i,
  /\b(?:http\s*)?(?:429|402)\b.*\b(?:too\s+many\s+requests|rate|quota|limit|payment|credit|billing)\b/i,
  /\b(?:too\s+many\s+requests|overloaded_error|resource_exhausted)\b/i,
  /额度已(?:用完|耗尽|用尽)|配额已(?:用完|耗尽)|余额不足|触发限流|周限额已达上限/i,
];

const AUTH_OR_ACCESS_PATTERNS: RegExp[] = [
  /\b(?:authentication\s+failed|invalid\s+api\s+key|unauthorized|not\s+logged\s+in|please\s+(?:log\s*in|sign\s*in|authenticate)|token\s+expired|oauth\s+token)\b/i,
  /\b(?:permission\s+denied|access\s+denied|forbidden|model[_\s-]?not[_\s-]?found|does\s+not\s+exist|not\s+authorized\s+to\s+use\s+this\s+model)\b/i,
  /\b(?:http\s*)?(?:401|403)\b.*\b(?:unauthorized|forbidden|auth|key|token|access|permission)\b/i,
  /未登录|登录已过期|无权访问该模型|鉴权失败|密钥无效/i,
];

const SAFETY_REFUSAL_PATTERNS: RegExp[] = [
  /\bi(?:'m|\s+am)\s+sorry,?\s+(?:but\s+)?i\s+(?:can't|cannot|won't|am\s+unable\s+to)\s+(?:assist|help|comply|fulfill|complete|do\s+that|provide)\b/i,
  /\bi\s+(?:cannot|can't|am\s+unable\s+to)\s+(?:fulfill|comply\s+with|assist\s+with|complete)\s+this\s+request\b/i,
  /\b(?:violates?\s+(?:our|the)\s+(?:usage|safety|content|acceptable\s+use)\s+polic(?:y|ies)|content\s+policy\s+violation|safety\s+filter\s+triggered)\b/i,
  /抱歉[，,]?\s*我(?:无法|不能)(?:协助|帮助|满足|执行|完成)(?:这个|该|此)(?:请求|要求)/i,
];

const SHORT_ERROR_BANNER_PREFIX = /^\s*(?:⚠️\s*(?:error|success|warning)\s*:|error\s*:|fatal\s*:|api\s+error\s*:)/i;

/**
 * Checks whether a seemingly successful text looks like a short provider/CLI error banner
 * rather than genuine engineering output that merely mentions words like "quota" or "limit".
 */
function isLikelyShortErrorReply(trimmed: string): boolean {
  if (trimmed.length === 0) return true;
  if (trimmed.length > 650) return false;
  // Genuine engineering reports / code responses with fenced blocks or markdown section headings
  // should not be misclassified as CLI error banners.
  if (trimmed.includes("```") || /^#{1,3}\s+\S/m.test(trimmed)) {
    return false;
  }
  const nonEmptyLines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (nonEmptyLines.length > 8) return false;
  return true;
}

function stripLeadingBannerPrefix(trimmed: string): string {
  return trimmed.replace(SHORT_ERROR_BANNER_PREFIX, "").trim();
}

function matchCategory(text: string): { category: WorkflowFailureCategory; skipSameModelRetries: boolean } | null {
  if (QUOTA_OR_BILLING_PATTERNS.some((re) => re.test(text))) {
    return { category: "quota_or_billing", skipSameModelRetries: true };
  }
  if (AUTH_OR_ACCESS_PATTERNS.some((re) => re.test(text))) {
    return { category: "auth_or_access", skipSameModelRetries: true };
  }
  if (SAFETY_REFUSAL_PATTERNS.some((re) => re.test(text))) {
    return { category: "safety_refusal", skipSameModelRetries: true };
  }
  return null;
}

function summarizeDiagnosticSnippet(text: string, max = 220): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= max) return singleLine;
  return `${singleLine.slice(0, max)}…`;
}

/**
 * Classifies a stage turn result to detect silent failures (quota/billing banners,
 * auth/access blocks, safety refusals, empty output, and single-turn aborts when the
 * workflow itself was NOT cancelled).
 */
export function classifyWorkflowTurnFailure(input: {
  ok: boolean;
  text: string;
  error?: string;
  aborted?: boolean;
  workflowAborted: boolean;
  /** True when the stage already delivered a structured tool submission (e.g. review tool). */
  hasStructuredToolSubmission?: boolean;
}): TurnFailureDiagnosis {
  const trimmedText = (input.text || "").trim();
  const trimmedError = (input.error || "").trim();

  // Single-turn abort when workflow itself is still active -> treat as failover-eligible failure.
  if (input.aborted && !input.workflowAborted) {
    const combined = [trimmedError, trimmedText].filter(Boolean).join(" | ");
    const matched = combined ? matchCategory(combined) : null;
    if (matched) {
      return {
        failed: true,
        category: matched.category,
        reason: `${formatFailureCategoryLabel(matched.category)}：${summarizeDiagnosticSnippet(combined)}`,
        skipSameModelRetries: matched.skipSameModelRetries,
      };
    }
    return {
      failed: true,
      category: "turn_aborted",
      reason: trimmedError
        ? `单次 turn 异常中止（${summarizeDiagnosticSnippet(trimmedError)}）`
        : "单次 turn 异常中止，自动切换候选模型",
      skipSameModelRetries: false,
    };
  }

  // Explicit error returned by engine/CLI
  if (!input.ok) {
    const combined = [trimmedError, trimmedText].filter(Boolean).join(" | ");
    const matched = combined ? matchCategory(combined) : null;
    if (matched) {
      return {
        failed: true,
        category: matched.category,
        reason: `${formatFailureCategoryLabel(matched.category)}：${summarizeDiagnosticSnippet(combined)}`,
        skipSameModelRetries: matched.skipSameModelRetries,
      };
    }
    return {
      failed: true,
      category: "provider_error",
      reason: trimmedError || summarizeDiagnosticSnippet(trimmedText) || "阶段执行失败",
      skipSameModelRetries: false,
    };
  }

  // Surface ok === true: guard against empty output (unless structured tool submission already arrived)
  if (!trimmedText && !input.hasStructuredToolSubmission) {
    return {
      failed: true,
      category: "empty_output",
      reason: "模型返回空输出，自动切换候选模型",
      skipSameModelRetries: false,
    };
  }

  // Surface ok === true: guard against CLI/provider error banners printed as normal assistant text
  // (e.g. Claude CLI printing "You've hit your weekly limit · resets ... ⚠️ success: ...")
  if (trimmedText && isLikelyShortErrorReply(trimmedText)) {
    const candidateBody = stripLeadingBannerPrefix(trimmedText);
    const matched = matchCategory(trimmedText) || matchCategory(candidateBody);
    if (matched) {
      return {
        failed: true,
        category: matched.category,
        reason: `${formatFailureCategoryLabel(matched.category)}：${summarizeDiagnosticSnippet(trimmedText)}`,
        skipSameModelRetries: matched.skipSameModelRetries,
      };
    }
    if (/^\s*⚠️\s*error\s*:/i.test(trimmedText)) {
      return {
        failed: true,
        category: "provider_error",
        reason: `模型返回错误横幅：${summarizeDiagnosticSnippet(trimmedText)}`,
        skipSameModelRetries: false,
      };
    }
  }

  return {
    failed: false,
    skipSameModelRetries: false,
  };
}

export function formatFailureCategoryLabel(category: WorkflowFailureCategory): string {
  switch (category) {
    case "quota_or_billing":
      return "额度或计费受限";
    case "safety_refusal":
      return "模型安全拒答";
    case "auth_or_access":
      return "鉴权或访问受限";
    case "empty_output":
      return "模型空输出";
    case "turn_aborted":
      return "单次执行异常中止";
    case "validation_failed":
      return "结构化输出校验失败";
    case "server_restarted":
      return "服务重启中断";
    case "provider_error":
    default:
      return "模型执行报错";
  }
}

/**
 * Collects unique candidate models across all profiles as suggestions for `switch` gates,
 * placing untried candidates before candidates that already failed in the exhausted stage.
 */
export function buildSwitchCandidateSuggestions(
  profilesFile: WorkflowProfilesFile,
  stage: WorkflowStageId,
  failedCandidates: WorkflowModelCandidate[],
  enabledModes?: ReadonlySet<string>,
): WorkflowModelCandidate[] {
  const failedKeys = new Set(failedCandidates.map((c) => `${c.mode}::${c.model}`));
  const seen = new Set<string>();
  const untried: WorkflowModelCandidate[] = [];
  const retriable: WorkflowModelCandidate[] = [];

  const pushCandidate = (c: WorkflowModelCandidate | undefined) => {
    if (!c || !c.mode || !c.model) return;
    if (enabledModes && !enabledModes.has(c.mode)) return;
    const key = `${c.mode}::${c.model}`;
    if (seen.has(key)) return;
    seen.add(key);
    const cloned: WorkflowModelCandidate = {
      mode: c.mode,
      model: c.model,
      ...(c.baseUrl ? { baseUrl: c.baseUrl } : {}),
      ...(c.effort ? { effort: c.effort } : {}),
    };
    if (failedKeys.has(key)) {
      retriable.push(cloned);
    } else {
      untried.push(cloned);
    }
  };

  for (const profile of Object.values(profilesFile.profiles || {})) {
    const stageTmpl = profile.stages?.[stage];
    if (stageTmpl) {
      pushCandidate(stageTmpl.primary);
      for (const fb of stageTmpl.fallbacks || []) pushCandidate(fb);
    }
  }
  for (const profile of Object.values(profilesFile.profiles || {})) {
    for (const s of WORKFLOW_STAGE_ORDER) {
      const tmpl = profile.stages?.[s];
      if (!tmpl) continue;
      pushCandidate(tmpl.primary);
      for (const fb of tmpl.fallbacks || []) pushCandidate(fb);
    }
  }

  return [...untried, ...retriable].slice(0, 12);
}
