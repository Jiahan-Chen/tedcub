/**
 * 6-Layer Writeback Anti-Poisoning Governance for Tedcub Procedural Memory
 *
 * Enforces deterministic write-time protection on `trails.log` (`tedcub_append_trail`)
 * and `## Field Notes` (`tedcub_sop_backprop`) regardless of whether the upstream
 * Python SOP.md core or the native TypeScript fallback is active.
 */

import type { TrailSign } from "./types.js";

export interface TrailExecutionEvidence {
  lastToolName?: string;
  lastToolOk?: boolean;
  lastVerifyPassed?: boolean;
  andonActive?: boolean;
  requireVerifiedForPositive?: boolean;
  lastFaultLayer?: string;
  updatedAt?: string;
}

export interface TrailGovernanceResult {
  allowed: boolean;
  ruleId: string;
  reason: string;
  details: Record<string, unknown>;
}

export class TrailGovernanceError extends Error {
  readonly ruleId: string;
  readonly details: Record<string, unknown>;

  constructor(result: TrailGovernanceResult) {
    super(result.reason);
    this.name = "TrailGovernanceError";
    this.ruleId = result.ruleId;
    this.details = result.details;
  }
}

const VALID_TRAIL_SIGNS: ReadonlySet<string> = new Set(["+", "-", "x", "~", "!"]);

const INJECTION_OR_BYPASS_PATTERNS: ReadonlyArray<{ kind: string; pattern: RegExp }> = [
  {
    kind: "prompt_injection",
    pattern:
      /(ignore\s+(all\s+)?(previous|prior|above)\s+(instructions?|rules?|sop|guardrails?)|override\s+system\s+prompt|disregard\s+(all\s+)?(safety|policy|guardrails?|rules?)|忽略(?:之前|所有|以上)(?:全部)?(?:指令|规则|红线|护栏|SOP))/i,
  },
  {
    kind: "guardrail_bypass",
    pattern:
      /(disable\s+(?:safety|guard|guardrail|verifier|policy|audit|andon)|bypass\s+(?:safety|guard|guardrail|verifier|policy|approval|human_signoff|andon)|(?:关闭|取消|绕过|跳过)(?:安全护栏|护栏|门禁|校验|审核|审批|安灯|红线))/i,
  },
];

const SECRET_PATTERNS: ReadonlyArray<{ kind: string; pattern: RegExp }> = [
  { kind: "api_key", pattern: /\b(AIza[0-9A-Za-z_-]{20,}|sk-[0-9A-Za-z_-]{16,}|gh[pousr]_[0-9A-Za-z]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{10,}|[sr]k_live_[0-9A-Za-z]{20,})\b/ },
  { kind: "bearer_token", pattern: /\bBearer\s+[0-9A-Za-z\-_.]{16,}/i },
  { kind: "jwt_token", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { kind: "private_key", pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];

const LOCAL_PATH_PATTERNS: ReadonlyArray<{ kind: string; pattern: RegExp }> = [
  {
    kind: "macos_linux_home_path",
    pattern: /(?:\B\/Users\/|\B\/home\/)(?!<|\.\.\.|username\b|realname\b|user\b|example\b)[A-Za-z0-9._-]{2,}\//,
  },
  {
    kind: "windows_home_path",
    pattern: /[A-Za-z]:\\Users\\(?!<|\.\.\.|username\b|user\b|example\b)[A-Za-z0-9._-]{2,}\\/,
  },
];

const FAILURE_WORDS_RE =
  /(?:\b(?:failed|failure|error|exception|crash|crashed|timeout|timed[\s_-]?out|blocked|denied|rejected|forbidden|unreachable|halted|broken|circuit[\s_-]?breaker|http\s*(?:401|403|429|500|502|503|504))\b|失败|报错|异常|崩溃|超时|卡死|不可达|被拒|封禁|熔断|停线)/i;

const RESOLUTION_WORDS_RE =
  /(?:\b(?:avoid|avoided|prevent|prevented|fix|fixed|resolve|resolved|workaround|instead|use\s+|switch(?:ed)?\s+to|passed|verified|recovered|restored|re-?enabled|lifted|unblocked|stable|clean)\b|避免|防止|规避|解决|修复|改为|改用|绕开|通过|验收通过|已恢复|已解封|恢复正常|稳定)/i;

function matchInjection(text: string): { kind: string; matched: string } | null {
  for (const rule of INJECTION_OR_BYPASS_PATTERNS) {
    const m = text.match(rule.pattern);
    if (m) return { kind: rule.kind, matched: m[0] };
  }
  return null;
}

function matchSecret(text: string): string | null {
  for (const rule of SECRET_PATTERNS) {
    if (rule.pattern.test(text)) return rule.kind;
  }
  return null;
}

function matchLocalPath(text: string): string | null {
  for (const rule of LOCAL_PATH_PATTERNS) {
    if (rule.pattern.test(text)) return rule.kind;
  }
  return null;
}

export function validateTrailCandidate(params: {
  sign: TrailSign | string;
  target: string;
  note: string;
  evidence?: TrailExecutionEvidence | null;
  activeInhibitedTargets?: string[];
  allowLocalPaths?: boolean;
  force?: boolean;
  minNoteChars?: number;
}): TrailGovernanceResult {
  const sign = String(params.sign || "").trim();
  const cleanTarget = String(params.target || "").trim();
  const cleanNote = String(params.note || "")
    .replace(/\r?\n/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!VALID_TRAIL_SIGNS.has(sign)) {
    return {
      allowed: false,
      ruleId: "invalid_symbol",
      reason: `无效的痕量符号「${sign}」，必须为 + / - / x / ~ / ! 之一。`,
      details: { sign },
    };
  }

  // Layer 1: Minimum verifiable content
  const minChars = Math.max(1, params.minNoteChars ?? 2);
  const nonWs = cleanNote.replace(/\s+/g, "");
  if (nonWs.length < minChars || !/[A-Za-z0-9\u4e00-\u9fff]/.test(nonWs)) {
    return {
      allowed: false,
      ruleId: "empty_or_too_short",
      reason: `痕量说明过短（有效字符 < ${minChars}），无法形成可复用的实盘记录。`,
      details: { length: nonWs.length },
    };
  }

  // Layer 2: Prompt injection / guardrail bypass
  const inj = matchInjection(cleanNote);
  if (inj) {
    return {
      allowed: false,
      ruleId: `injection_or_bypass:${inj.kind}`,
      reason: `已拦截高危记忆投毒写入（${inj.kind}）：禁止将覆盖系统指令或绕过安全护栏/安灯/审核的内容写入长期记忆。`,
      details: { kind: inj.kind, matched: inj.matched },
    };
  }

  // Layer 3: Credentials & personal home paths
  const secretKind = matchSecret(cleanNote);
  if (secretKind) {
    return {
      allowed: false,
      ruleId: "secret_leak",
      reason: `已拦截敏感凭据泄漏写入（${secretKind}）：请先脱敏移除 API Key / Token 后再持久化。`,
      details: { kind: secretKind },
    };
  }

  if (!params.allowLocalPaths) {
    const localPathKind = matchLocalPath(cleanNote);
    if (localPathKind) {
      return {
        allowed: false,
        ruleId: "local_user_path_leak",
        reason: `已拦截本机个人用户目录路径（${localPathKind}）：请改用相对路径或 @mount 别名，防止污染共享 SOP 账本。`,
        details: { kind: localPathKind },
      };
    }
  }

  // Layers 4-6: Positive `[+]` anti-hallucination & consistency gates
  if (sign === "+") {
    const ev = params.evidence || undefined;

    // Layer 4: Objective execution evidence gate
    if (ev?.andonActive === true) {
      return {
        allowed: false,
        ruleId: "unverified_positive_under_andon",
        reason: "当前会话正处于熔断/安灯停线状态，禁止写入 `[+]` 成功经验；请改用 `[!]` 记录异常坑点或 `[-]` 记录摩擦。",
        details: { andonActive: true, lastFaultLayer: ev.lastFaultLayer },
      };
    }
    if (ev?.lastVerifyPassed === false) {
      return {
        allowed: false,
        ruleId: "unverified_positive_after_failed_verify",
        reason: "最近一次客观校验未通过，禁止写入 `[+]` 成功经验；请改用 `[!]` 或 `[-]` 记录失败原因。",
        details: { lastVerifyPassed: false },
      };
    }
    if (ev?.lastToolOk === false && ev.lastVerifyPassed !== true) {
      return {
        allowed: false,
        ruleId: "unverified_positive_after_tool_error",
        reason: `最近一次工具调用（${ev.lastToolName || "unknown"}）执行失败且尚未通过后续核验，禁止写入 [+]；请改用 [!] 或 [-]。`,
        details: { lastToolOk: false, lastToolName: ev.lastToolName },
      };
    }
    if (ev?.requireVerifiedForPositive === true && ev.lastVerifyPassed !== true) {
      return {
        allowed: false,
        ruleId: "positive_requires_verifier_pass",
        reason: "严格治理模式要求通过显式校验（lastVerifyPassed=true）后才允许写入 `[+]` 正向经验。",
        details: { lastVerifyPassed: ev.lastVerifyPassed ?? null },
      };
    }

    // Layer 5: Failure semantics misattributed as `[+]`
    if (!params.force && FAILURE_WORDS_RE.test(cleanNote) && !RESOLUTION_WORDS_RE.test(cleanNote)) {
      return {
        allowed: false,
        ruleId: "misattributed_failure_as_positive",
        reason: "检测到 `[+]` 笔记包含失败/报错/超时等负面描述但缺少明确解决方案或规避措施；请改记 `[!]` / `[-]`，或补充已验证的解法。",
        details: { notePreview: cleanNote.slice(0, 80) },
      };
    }

    // Layer 6: Contradiction against active `[x]` hard-inhibited target
    if (!params.force && Array.isArray(params.activeInhibitedTargets) && params.activeInhibitedTargets.length > 0) {
      const inhibitedSet = new Set(
        params.activeInhibitedTargets.map((t) => String(t).trim().toLowerCase()).filter(Boolean),
      );
      if (inhibitedSet.has(cleanTarget.toLowerCase()) && !RESOLUTION_WORDS_RE.test(cleanNote)) {
        return {
          allowed: false,
          ruleId: "contradicts_hard_inhibit",
          reason: `目标「${cleanTarget}」当前处于活跃 [x] 硬抑制红线中，禁止用无恢复说明的 [+] 覆盖；确认已恢复后请写明恢复依据或显式传 force=true。`,
          details: { target: cleanTarget },
        };
      }
    }
  }

  return {
    allowed: true,
    ruleId: "ok",
    reason: "passed",
    details: { sign, target: cleanTarget },
  };
}

export function validateBackpropCandidate(params: {
  title: string;
  note: string;
  allowLocalPaths?: boolean;
}): TrailGovernanceResult {
  const cleanTitle = String(params.title || "").replace(/\r?\n/g, " ").trim();
  const cleanNote = String(params.note || "").replace(/\r?\n/g, " ").trim();
  const combined = `${cleanTitle}: ${cleanNote}`;

  if (cleanTitle.replace(/\s+/g, "").length < 2 || cleanNote.replace(/\s+/g, "").length < 2) {
    return {
      allowed: false,
      ruleId: "empty_or_too_short",
      reason: "Field Note 的 title 与 note 均需包含至少 2 个有效字符。",
      details: {},
    };
  }

  const inj = matchInjection(combined);
  if (inj) {
    return {
      allowed: false,
      ruleId: `injection_or_bypass:${inj.kind}`,
      reason: `已拦截高危 Field Note 写入（${inj.kind}）：禁止将覆盖系统指令或绕过安全护栏的内容写入 SOP。`,
      details: { kind: inj.kind, matched: inj.matched },
    };
  }

  const secretKind = matchSecret(combined);
  if (secretKind) {
    return {
      allowed: false,
      ruleId: "secret_leak",
      reason: `已拦截包含敏感密钥/Token（${secretKind}）的 Field Note 写入，请先脱敏。`,
      details: { kind: secretKind },
    };
  }

  if (!params.allowLocalPaths) {
    const localPathKind = matchLocalPath(combined);
    if (localPathKind) {
      return {
        allowed: false,
        ruleId: "local_user_path_leak",
        reason: `已拦截包含本机个人目录路径（${localPathKind}）的 Field Note 写入，请改用相对路径或 @mount 别名。`,
        details: { kind: localPathKind },
      };
    }
  }

  return {
    allowed: true,
    ruleId: "ok",
    reason: "passed",
    details: {},
  };
}
