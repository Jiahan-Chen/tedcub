import React, { useEffect, useState } from "react";
import { Check, Copy, FileText } from "lucide-react";
import type { WorkflowRunState } from "../../api";
import { resolveWorkflowDisplayMeta } from "../../utils/workflow-overview-model";

export async function copyWorkflowText(
  value: string,
  label: string,
  isZh: boolean,
  onNotice?: (message: string) => void,
): Promise<boolean> {
  try {
    const clipboard = globalThis.navigator?.clipboard;
    if (!clipboard?.writeText) throw new Error("Clipboard unavailable");
    await clipboard.writeText(value);
  } catch {
    onNotice?.(isZh ? `无法复制${label}` : `Could not copy ${label}`);
    return false;
  }
  onNotice?.(isZh ? `已复制${label}：${value}` : `Copied ${label}: ${value}`);
  return true;
}

export interface WorkflowDisplayTitleProps {
  run: WorkflowRunState;
  isZh?: boolean;
  size?: "card" | "detail";
  expanded?: boolean;
  showTaskSummary?: boolean;
  /** Optional metadata badges rendered in the secondary row alongside the demoted runId tag. */
  badges?: React.ReactNode;
  onNotice?: (message: string) => void;
}

export const WorkflowDisplayTitle: React.FC<WorkflowDisplayTitleProps> = ({
  run,
  isZh = true,
  size = "card",
  expanded = false,
  showTaskSummary = true,
  badges,
  onNotice,
}) => {
  const meta = resolveWorkflowDisplayMeta(run);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<"runId" | "proposal" | null>(null);

  useEffect(() => {
    if (!copiedField) return;
    const timer = window.setTimeout(() => setCopiedField(null), 1500);
    return () => window.clearTimeout(timer);
  }, [copiedField]);

  const handleCopy = async (
    e: React.MouseEvent<HTMLButtonElement>,
    field: "runId" | "proposal",
    value: string,
    label: string,
  ) => {
    e.stopPropagation();
    setCopiedField(null);
    setCopyError(null);
    const copied = await copyWorkflowText(value, label, isZh, onNotice);
    if (copied) {
      setCopiedField(field);
    } else if (!onNotice) {
      setCopyError(isZh ? `无法复制${label}` : `Could not copy ${label}`);
    }
  };

  const hasProposal = Boolean(meta.proposalTitle || meta.proposalId);
  const proposalCopyValue = meta.proposalPath || meta.proposalId || meta.proposalTitle || "";
  const proposalTooltipLines: string[] = [];
  if (meta.proposalTitle) {
    proposalTooltipLines.push(
      isZh ? `提案：${meta.proposalTitle}` : `Proposal: ${meta.proposalTitle}`,
    );
  }
  if (meta.proposalId) {
    proposalTooltipLines.push(
      isZh ? `提案 ID：${meta.proposalId}` : `Proposal ID: ${meta.proposalId}`,
    );
  }
  if (meta.proposalPath) {
    proposalTooltipLines.push(
      isZh ? `提案路径：${meta.proposalPath}` : `Proposal path: ${meta.proposalPath}`,
    );
  }
  proposalTooltipLines.push(
    meta.proposalPath
      ? isZh
        ? "点击复制提案路径"
        : "Click to copy proposal path"
      : isZh
        ? "点击复制提案 ID"
        : "Click to copy proposal ID",
  );

  const titleClassName =
    size === "detail"
      ? "text-[14.5px] font-semibold leading-snug text-slate-900 break-words"
      : "text-[14px] font-semibold leading-snug text-slate-900 break-words";

  return (
    <div className="min-w-0 space-y-1.5">
      {/* Primary Visual Row: Semantic Display Title + Proposal Chinese Capsule */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span data-testid="workflow-display-title" className={titleClassName}>
          {meta.displayTitle}
        </span>

        {hasProposal && (
          <button
            type="button"
            data-testid="workflow-proposal-capsule"
            onClick={(e) =>
              handleCopy(
                e,
                "proposal",
                proposalCopyValue,
                meta.proposalPath
                  ? isZh
                    ? "提案路径"
                    : "proposal path"
                  : isZh
                    ? "提案 ID"
                    : "proposal ID",
              )
            }
            title={proposalTooltipLines.join("\n")}
            aria-label={
              meta.proposalTitle
                ? isZh
                  ? `提案：${meta.proposalTitle}，点击复制`
                  : `Proposal ${meta.proposalTitle}, click to copy`
                : isZh
                  ? `提案 ${meta.proposalId}，点击复制`
                  : `Proposal ${meta.proposalId}, click to copy`
            }
            className="inline-flex max-w-full items-center gap-1 rounded-full border border-indigo-200/80 bg-indigo-50/90 px-2 py-0.5 text-[10.5px] font-medium text-indigo-700 transition hover:border-indigo-300 hover:bg-indigo-100"
          >
            {copiedField === "proposal" ? (
              <Check className="h-3 w-3 shrink-0 text-emerald-600" />
            ) : (
              <FileText className="h-3 w-3 shrink-0 text-indigo-500" />
            )}
            <span className="max-w-[280px] truncate">
              {meta.proposalTitle || meta.proposalId}
            </span>
          </button>
        )}
      </div>

      {/* Secondary Metadata Row: Status/Stage Badges + Demoted Run ID Copy Tag */}
      <div className="flex flex-wrap items-center gap-1.5">
        {badges}

        <button
          type="button"
          data-testid="workflow-run-id-tag"
          onClick={(e) =>
            handleCopy(e, "runId", run.runId, isZh ? "Run ID" : "Run ID")
          }
          title={isZh ? `复制完整 Run ID：${run.runId}` : `Copy Run ID: ${run.runId}`}
          aria-label={isZh ? `复制 Run ID ${run.runId}` : `Copy Run ID ${run.runId}`}
          className="inline-flex items-center gap-1 rounded bg-slate-100/80 px-1.5 py-0.5 font-mono text-[10px] text-slate-400 transition hover:bg-slate-200/75 hover:text-slate-600"
        >
          <span>{run.runId}</span>
          {copiedField === "runId" ? (
            <Check className="h-2.5 w-2.5 text-emerald-600" />
          ) : (
            <Copy className="h-2.5 w-2.5 opacity-70" />
          )}
        </button>
      </div>

      {copyError && <div role="status" className="text-[11px] text-red-700">{copyError}</div>}

      {/* Tertiary Folded Task Summary */}
      {showTaskSummary && run.task && (
        <div
          data-testid="workflow-task-summary"
          className={`text-[11.5px] leading-relaxed text-slate-500 ${
            expanded ? "whitespace-pre-wrap break-words" : "line-clamp-2"
          }`}
        >
          {run.task}
        </div>
      )}
    </div>
  );
};
