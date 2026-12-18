import type {
  FindingCategory,
  FindingOwner,
  FindingSeverity,
  ReviewVerdict,
  WorkflowReviewFinding,
  WorkflowReviewOutput,
  WorkflowReviewRecord,
} from "@chat-sop/sop-kernel";

const VALID_SEVERITIES = new Set<FindingSeverity>(["P0", "P1", "P2"]);
const VALID_OWNERS = new Set<FindingOwner>(["frontend", "backend", "contract"]);
const VALID_CATEGORIES = new Set<FindingCategory>([
  "core_blocker",
  "regression",
  "edge_case_nitpick",
  "environment_blocker",
]);
const VALID_VERDICTS = new Set<ReviewVerdict>([
  "PASS",
  "PASS_WITH_NOTES",
  "CHANGES_REQUESTED",
]);

export interface NormalizedReviewValidationResult {
  ok: true;
  output: WorkflowReviewOutput;
  blockingCount: number;
  noteCount: number;
  verdictAdjusted: boolean;
  /** True when blockingCount===0 but model emitted CHANGES_REQUESTED (skip auto-repair, open gate). */
  changesRequestedWithoutBlockers: boolean;
}

export interface ReviewValidationFailure {
  ok: false;
  errors: string[];
}

export function validateAndNormalizeReviewOutput(
  raw: unknown,
): NormalizedReviewValidationResult | ReviewValidationFailure {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["审阅结果必须是一个 JSON 对象"] };
  }
  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];

  const rawVerdict = typeof obj.verdict === "string" ? obj.verdict.trim() : "";
  if (!VALID_VERDICTS.has(rawVerdict as ReviewVerdict)) {
    errors.push(
      `verdict 非法（收到 "${rawVerdict}"），必须为 PASS | PASS_WITH_NOTES | CHANGES_REQUESTED`,
    );
  }

  const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
  if (!summary) {
    errors.push("缺少必填字符串字段 summary");
  }

  const contractCheck = typeof obj.contractCheck === "string" ? obj.contractCheck.trim() : "";
  if (!contractCheck) {
    errors.push("缺少必填字符串字段 contractCheck");
  }

  if (!Array.isArray(obj.findings)) {
    errors.push("缺少必填数组字段 findings");
  }

  if (!Array.isArray(obj.requiredChecks)) {
    errors.push("缺少必填数组字段 requiredChecks");
  }

  const normalizedFindings: WorkflowReviewFinding[] = [];
  if (Array.isArray(obj.findings)) {
    obj.findings.forEach((item, idx) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        errors.push(`findings[${idx}] 必须是对象`);
        return;
      }
      const f = item as Record<string, unknown>;
      const severity = typeof f.severity === "string" ? f.severity.trim() : "";
      const owner = typeof f.owner === "string" ? f.owner.trim() : "";
      const location = typeof f.location === "string" ? f.location.trim() : "";
      const problem = typeof f.problem === "string" ? f.problem.trim() : "";
      const suggestion = typeof f.suggestion === "string" ? f.suggestion.trim() : "";

      if (!VALID_SEVERITIES.has(severity as FindingSeverity)) {
        errors.push(`findings[${idx}].severity 非法（${severity}），必须为 P0 | P1 | P2`);
      }
      if (!VALID_OWNERS.has(owner as FindingOwner)) {
        errors.push(`findings[${idx}].owner 非法（${owner}），必须为 frontend | backend | contract`);
      }
      if (!location) errors.push(`findings[${idx}].location 不能为空`);
      if (!problem) errors.push(`findings[${idx}].problem 不能为空`);
      if (!suggestion) errors.push(`findings[${idx}].suggestion 不能为空`);

      let category: FindingCategory | undefined;
      if (f.category !== undefined && f.category !== null && f.category !== "") {
        const c = String(f.category).trim();
        if (!VALID_CATEGORIES.has(c as FindingCategory)) {
          errors.push(
            `findings[${idx}].category 非法（${c}），必须为 core_blocker | regression | edge_case_nitpick | environment_blocker`,
          );
        } else {
          category = c as FindingCategory;
        }
      }

      if (errors.length === 0) {
        normalizedFindings.push({
          severity: severity as FindingSeverity,
          owner: owner as FindingOwner,
          location,
          problem,
          suggestion,
          ...(category ? { category } : {}),
          ...(typeof f.introducedInRound === "boolean"
            ? { introducedInRound: f.introducedInRound }
            : {}),
        });
      }
    });
  }

  const requiredChecks: string[] = [];
  if (Array.isArray(obj.requiredChecks)) {
    obj.requiredChecks.forEach((entry, idx) => {
      if (typeof entry !== "string" || !entry.trim()) {
        errors.push(`requiredChecks[${idx}] 必须为非空字符串`);
      } else {
        requiredChecks.push(entry.trim());
      }
    });
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const blockingCount = normalizedFindings.filter(
    (f) => f.severity === "P0" || f.severity === "P1",
  ).length;
  const noteCount = normalizedFindings.filter((f) => f.severity === "P2").length;

  let verdict = rawVerdict as ReviewVerdict;
  let verdictAdjusted = false;
  let changesRequestedWithoutBlockers = false;

  if (blockingCount > 0 && verdict !== "CHANGES_REQUESTED") {
    verdict = "CHANGES_REQUESTED";
    verdictAdjusted = true;
  } else if (blockingCount === 0 && verdict === "CHANGES_REQUESTED") {
    changesRequestedWithoutBlockers = true;
  }

  return {
    ok: true,
    output: {
      verdict,
      summary,
      contractCheck,
      findings: normalizedFindings,
      requiredChecks,
    },
    blockingCount,
    noteCount,
    verdictAdjusted,
    changesRequestedWithoutBlockers,
  };
}

/**
 * Fallback parser: extracts the LAST fenced ```json:workflow-review ... ``` block from assistant text.
 */
export function extractReviewJsonFromText(text: string): unknown | null {
  if (!text) return null;
  const regex = /```json:workflow-review\s*([\s\S]*?)```/gi;
  let lastMatch: string | null = null;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    lastMatch = match[1].trim();
  }
  if (!lastMatch) return null;
  try {
    return JSON.parse(lastMatch);
  } catch {
    return null;
  }
}

export function formatReviewFindingsForRepair(
  review: WorkflowReviewRecord,
  ownerFilter?: FindingOwner | "all",
  includeNotes = false,
): string {
  const matched = review.findings.filter((f) => {
    const severityOk = includeNotes ? true : f.severity === "P0" || f.severity === "P1";
    const ownerOk = !ownerFilter || ownerFilter === "all" ? true : f.owner === ownerFilter;
    return severityOk && ownerOk && f.category !== "environment_blocker";
  });
  if (matched.length === 0) return "（无定向问题条目）";
  return matched
    .map(
      (f, i) =>
        `${i + 1}. [${f.severity}][${f.owner}] ${f.location}\n   - 问题：${f.problem}\n   - 建议：${f.suggestion}`,
    )
    .join("\n");
}

export function formatReviewHumanSummary(review: WorkflowReviewRecord): string {
  const p0 = review.findings.filter((f) => f.severity === "P0").length;
  const p1 = review.findings.filter((f) => f.severity === "P1").length;
  const p2 = review.findings.filter((f) => f.severity === "P2").length;
  const lines = [
    `第 ${review.round} 轮独立审阅结论：${review.verdict}（P0: ${p0} / P1: ${p1} / P2: ${p2}）`,
    `摘要：${review.summary}`,
    `契约核对：${review.contractCheck}`,
  ];
  if (review.findings.length > 0) {
    lines.push("问题清单：");
    for (const f of review.findings) {
      lines.push(`- [${f.severity}][${f.owner}] ${f.location}：${f.problem}`);
    }
  }
  return lines.join("\n");
}
