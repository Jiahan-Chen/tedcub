import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Calendar,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  History,
  Layers,
  Loader2,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import {
  api,
  type VirtualRoom,
  type WorkflowRunState,
  type WorktreeCommitInfo,
  type WorktreeItem,
  type WorktreeOrphan,
  type WorktreeProjectSnapshot,
} from "../../api";
import { copyWorkflowText } from "./WorkflowDisplayTitle";
import { truncateUnicode } from "../../utils/workflow-overview-model";
import {
  canSubmitForcedCleanup,
  type PendingCleanupConfirm,
} from "./WorkflowRunDetailBody";
import {
  cleanupRequestSignal,
  extractCleanupConfirmation,
  useWorktreeCleanupRequest,
  type CleanupConfirmation,
} from "./worktree-cleanup";
import {
  formatWorktreeErrorMessage,
} from "./WorktreeDiffPreview";
import {
  WorktreeChangedFileList,
  formatNullableMetric,
  getWorktreeChangedFilesProbeState,
  isCleanupAllowedForRunStatus,
  summarizeChangedFilesStats,
  worktreeHealthMeta,
  worktreeRoleMeta,
} from "./WorktreeStatusCard";
import {
  buildWorktreeTimeline,
  extractAvailableWorktreeMonths,
  filterWorktreeProjectsByTimeRange,
  formatBeijingTimestamp,
  formatWorktreeTimeRangeLabel,
  isWorktreeProjectCoveredBySnapshot,
  isWorktreeTimeRangeEqual,
  reconcileWorktreeProjectsWithRuns,
  type WorktreeTimeRange,
  type WorktreeTimelineSnapshotMeta,
} from "./worktree-timeline-model";
import { WorktreeRunStagesPanel } from "./WorktreeRunStagesPanel";
import { WorktreeTimelineView } from "./WorktreeTimelineView";

export type WorktreeTopologyFilter =
  | "all"
  | "running"
  | "awaiting_merge"
  | "merged_cleanable"
  | "overlap"
  | "orphans";

export interface WorktreeSummaryCounts {
  totalItems: number;
  running: number;
  awaitingMerge: number;
  mergedCleanable: number;
  conflictWarnings: number;
  orphans: number;
}

export function computeWorktreeSummaryCounts(
  projects: readonly WorktreeProjectSnapshot[],
): WorktreeSummaryCounts {
  let totalItems = 0;
  let running = 0;
  let awaitingMerge = 0;
  let mergedCleanable = 0;
  let conflictWarnings = 0;
  let orphans = 0;

  for (const project of projects) {
    orphans += project.orphans.length;
    for (const item of project.items) {
      totalItems += 1;
      if (item.healthState === "running") running += 1;
      if (item.healthState === "awaiting_merge") awaitingMerge += 1;
      if (item.healthState === "merged_cleanable") mergedCleanable += 1;
      if (item.overlappingFiles.length > 0) conflictWarnings += 1;
    }
  }

  return {
    totalItems,
    running,
    awaitingMerge,
    mergedCleanable,
    conflictWarnings,
    orphans,
  };
}

export function filterWorktreeProjects(
  projects: readonly WorktreeProjectSnapshot[],
  filter: WorktreeTopologyFilter,
): WorktreeProjectSnapshot[] {
  if (filter === "all") return projects.slice();
  if (filter === "orphans") {
    return projects
      .filter((p) => p.orphans.length > 0)
      .map((p) => ({ ...p, items: [] }));
  }

  const result: WorktreeProjectSnapshot[] = [];
  for (const project of projects) {
    const items = project.items.filter((item) => {
      if (filter === "overlap") return item.overlappingFiles.length > 0;
      return item.healthState === filter;
    });
    if (items.length > 0) {
      result.push({ ...project, items });
    }
  }
  return result;
}

export interface TopologyTrunkSlot {
  key: string;
  shortHash: string;
  subject: string;
  behindMainCount: number | null;
  isHead: boolean;
  isUnknown: boolean;
  x: number;
  y: number;
}

export interface TopologyWorktreeNode {
  key: string;
  projectRoot: string;
  item: WorktreeItem;
  x: number;
  y: number;
  width: number;
  height: number;
  baseX: number;
  baseY: number;
  forkPath: string;
  mergeArrowPath: string | null;
}

export interface WorktreeTopologyLayout {
  svgWidth: number;
  svgHeight: number;
  trunkX: number;
  backendX: number;
  frontendX: number;
  nodeWidth: number;
  nodeHeight: number;
  headY: number;
  trunkLineTopY: number;
  trunkLineBottomY: number;
  trunkSlots: TopologyTrunkSlot[];
  nodes: TopologyWorktreeNode[];
}

export function buildWorktreeNodeKey(
  projectRoot: string,
  runId: string,
  role: WorktreeItem["role"],
): string {
  return `${projectRoot}::${runId}::${role}`;
}

export function computeWorktreeTopologyLayout(
  project: WorktreeProjectSnapshot,
): WorktreeTopologyLayout {
  const svgWidth = 940;
  const trunkX = 112;
  const backendX = 256;
  const frontendX = 594;
  const nodeWidth = 304;
  const nodeHeight = 76;
  const rowStep = 90;
  const topY = 58;

  // Build ordered unique trunk commit descriptors
  type RawSlot = {
    key: string;
    shortHash: string;
    subject: string;
    behindMainCount: number | null;
    isHead: boolean;
    isUnknown: boolean;
  };

  const slotMap = new Map<string, RawSlot>();
  const slotOrder: string[] = [];

  const pushSlot = (slot: RawSlot) => {
    if (slotMap.has(slot.key)) return;
    slotMap.set(slot.key, slot);
    slotOrder.push(slot.key);
  };

  const headCommit = project.mainRepo.headCommit;
  if (headCommit) {
    pushSlot({
      key: headCommit.hash,
      shortHash: headCommit.shortHash,
      subject: headCommit.subject,
      behindMainCount: 0,
      isHead: true,
      isUnknown: false,
    });
  } else {
    pushSlot({
      key: "__head__",
      shortHash: "HEAD",
      subject: project.mainRepo.branch || "main",
      behindMainCount: 0,
      isHead: true,
      isUnknown: false,
    });
  }

  for (const commit of project.trunkCommits) {
    pushSlot({
      key: commit.hash,
      shortHash: commit.shortHash,
      subject: commit.subject,
      behindMainCount: commit.behindMainCount,
      isHead: headCommit ? commit.hash === headCommit.hash : false,
      isUnknown: false,
    });
  }

  let hasUnknownBase = false;
  for (const item of project.items) {
    if (item.baseCommit?.hash) {
      pushSlot({
        key: item.baseCommit.hash,
        shortHash: item.baseCommit.shortHash,
        subject: item.baseCommit.subject,
        behindMainCount: item.behindMainCount,
        isHead: headCommit ? item.baseCommit.hash === headCommit.hash : false,
        isUnknown: false,
      });
    } else {
      hasUnknownBase = true;
    }
  }

  if (hasUnknownBase) {
    pushSlot({
      key: "__unknown__",
      shortHash: "未知",
      subject: "未解析基线提交",
      behindMainCount: null,
      isHead: false,
      isUnknown: true,
    });
  }

  // Group worktree items by their base commit key, with deterministic ordering
  const itemsBySlot = new Map<string, WorktreeItem[]>();
  const sortedItems = project.items.slice().sort((a, b) => {
    const aKey = a.baseCommit?.hash || "__unknown__";
    const bKey = b.baseCommit?.hash || "__unknown__";
    const aIdx = slotOrder.indexOf(aKey);
    const bIdx = slotOrder.indexOf(bKey);
    if (aIdx !== bIdx) return aIdx - bIdx;
    if (a.runId !== b.runId) return a.runId.localeCompare(b.runId);
    return a.role === b.role ? 0 : a.role === "backend" ? -1 : 1;
  });

  for (const item of sortedItems) {
    const key = item.baseCommit?.hash || "__unknown__";
    const list = itemsBySlot.get(key);
    if (list) list.push(item);
    else itemsBySlot.set(key, [item]);
  }

  const trunkSlots: TopologyTrunkSlot[] = [];
  const nodes: TopologyWorktreeNode[] = [];
  let cursorY = topY;

  for (let i = 0; i < slotOrder.length; i += 1) {
    const key = slotOrder[i];
    const raw = slotMap.get(key)!;
    const slotItems = itemsBySlot.get(key) || [];
    const backendItems = slotItems.filter((it) => it.role === "backend");
    const frontendItems = slotItems.filter((it) => it.role === "frontend");
    const laneRows = Math.max(backendItems.length, frontendItems.length);

    // Give HEAD extra breathing space if worktrees fork directly off HEAD
    const baseY = cursorY;
    trunkSlots.push({
      ...raw,
      x: trunkX,
      y: baseY,
    });

    const headY = trunkSlots[0]?.y ?? topY;

    const placeLane = (laneItems: WorktreeItem[], laneX: number) => {
      laneItems.forEach((item, idx) => {
        const nodeY = baseY - 22 + idx * rowStep;
        const targetMidY = nodeY + nodeHeight / 2;
        const ctrlOffset = laneX === backendX ? 56 : 110;
        const forkPath = `M ${trunkX + 7} ${baseY} C ${trunkX + ctrlOffset} ${baseY}, ${laneX - ctrlOffset * 0.65} ${targetMidY}, ${laneX} ${targetMidY}`;

        let mergeArrowPath: string | null = null;
        if (item.healthState === "awaiting_merge") {
          const startX = laneX + 18;
          const startY = nodeY;
          const endX = trunkX + 10;
          const endY = headY + 4;
          const midLiftY = Math.max(24, Math.min(startY, endY) - 14);
          mergeArrowPath = `M ${startX} ${startY} C ${startX - 45} ${midLiftY}, ${endX + 55} ${endY}, ${endX} ${endY}`;
        }

        nodes.push({
          key: buildWorktreeNodeKey(project.projectRoot, item.runId, item.role),
          projectRoot: project.projectRoot,
          item,
          x: laneX,
          y: nodeY,
          width: nodeWidth,
          height: nodeHeight,
          baseX: trunkX,
          baseY,
          forkPath,
          mergeArrowPath,
        });
      });
    };

    placeLane(backendItems, backendX);
    placeLane(frontendItems, frontendX);

    const verticalAdvance =
      laneRows > 0 ? Math.max(72, laneRows * rowStep + 6) : 56;
    cursorY += verticalAdvance;
  }

  const headY = trunkSlots[0]?.y ?? topY;
  const trunkLineTopY = headY;
  const trunkLineBottomY =
    trunkSlots.length > 0 ? trunkSlots[trunkSlots.length - 1].y : headY;
  const maxNodeBottom = nodes.reduce(
    (max, n) => Math.max(max, n.y + n.height),
    trunkLineBottomY + 24,
  );
  const svgHeight = Math.max(168, maxNodeBottom + 28);

  return {
    svgWidth,
    svgHeight,
    trunkX,
    backendX,
    frontendX,
    nodeWidth,
    nodeHeight,
    headY,
    trunkLineTopY,
    trunkLineBottomY,
    trunkSlots,
    nodes,
  };
}

export interface WorktreeTopologyGraphProps {
  project: WorktreeProjectSnapshot;
  selectedNodeKey: string | null;
  onSelectNode: (project: WorktreeProjectSnapshot, item: WorktreeItem, trigger: SVGElement) => void;
  isZh?: boolean;
}

export const WorktreeTopologyGraph: React.FC<WorktreeTopologyGraphProps> = ({
  project,
  selectedNodeKey,
  onSelectNode,
  isZh = true,
}) => {
  const layout = useMemo(() => computeWorktreeTopologyLayout(project), [project]);
  const safeMarkerId = useMemo(
    () => `wt-arrow-${project.projectSlug.replace(/[^a-zA-Z0-9_-]/g, "_")}`,
    [project.projectSlug],
  );

  const mainBranchLabel = project.mainRepo.branch || "main";

  return (
    <div className="overflow-x-auto rounded-lg border border-slate-200/80 bg-slate-50/45 p-2">
      <svg
        data-testid={`worktree-topology-svg-${project.projectSlug}`}
        role="img"
        aria-label={
          isZh
            ? `${project.projectSlug} 分支拓扑图`
            : `${project.projectSlug} worktree branch topology`
        }
        viewBox={`0 0 ${layout.svgWidth} ${layout.svgHeight}`}
        className="block min-w-[780px] w-full select-none"
        style={{ height: `${layout.svgHeight}px` }}
      >
        <defs>
          <marker
            id={safeMarkerId}
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="#d97706" />
          </marker>
        </defs>

        {/* Swimlane Column Headers */}
        <text
          x={layout.trunkX}
          y={20}
          textAnchor="middle"
          fill="#475569"
          fontSize="11"
          fontWeight="600"
        >
          {mainBranchLabel} {isZh ? "主干" : "Trunk"}
        </text>
        <text
          x={layout.backendX + 6}
          y={20}
          fill="#0369a1"
          fontSize="11"
          fontWeight="600"
        >
          {isZh ? "后端泳道 (backend)" : "Backend Lane"}
        </text>
        <text
          x={layout.frontendX + 6}
          y={20}
          fill="#4338ca"
          fontSize="11"
          fontWeight="600"
        >
          {isZh ? "前端泳道 (frontend)" : "Frontend Lane"}
        </text>

        {/* Subtle Lane Divider Guides */}
        <line
          x1={layout.backendX - 18}
          y1={28}
          x2={layout.backendX - 18}
          y2={layout.svgHeight - 10}
          stroke="#e2e8f0"
          strokeDasharray="3 4"
          strokeWidth="1"
        />
        <line
          x1={layout.frontendX - 18}
          y1={28}
          x2={layout.frontendX - 18}
          y2={layout.svgHeight - 10}
          stroke="#e2e8f0"
          strokeDasharray="3 4"
          strokeWidth="1"
        />

        {/* Main Trunk Rail */}
        <line
          x1={layout.trunkX}
          y1={layout.trunkLineTopY}
          x2={layout.trunkX}
          y2={layout.trunkLineBottomY}
          stroke="#94a3b8"
          strokeWidth="2.5"
          strokeLinecap="round"
        />

        {/* Fork Bezier Curves (behind cards) */}
        {layout.nodes.map((node) => {
          const roleMeta = worktreeRoleMeta(node.item.role, isZh);
          const isSelected = selectedNodeKey === node.key;
          const isMissing = node.item.healthState === "missing_dir";
          return (
            <path
              key={`fork-${node.key}`}
              d={node.forkPath}
              fill="none"
              stroke={
                node.item.overlappingFiles.length > 0
                  ? "#ef4444"
                  : node.item.healthState === "merged_cleanable"
                    ? "#10b981"
                    : roleMeta.accentHex
              }
              strokeWidth={isSelected ? "2.4" : "1.8"}
              strokeDasharray={isMissing ? "4 3" : undefined}
              opacity={isSelected ? 1 : 0.78}
            />
          );
        })}

        {/* Awaiting-Merge Dashed Return Arrows pointing to main HEAD */}
        {layout.nodes.map((node) =>
          node.mergeArrowPath ? (
            <path
              key={`merge-${node.key}`}
              data-testid={`worktree-merge-arrow-${node.item.runId}-${node.item.role}`}
              d={node.mergeArrowPath}
              fill="none"
              stroke="#d97706"
              strokeWidth="1.6"
              strokeDasharray="5 3"
              markerEnd={`url(#${safeMarkerId})`}
              opacity={0.85}
            />
          ) : null,
        )}

        {/* Trunk Commit Dots & Labels */}
        {layout.trunkSlots.map((slot) => (
          <g key={`trunk-${slot.key}`}>
            <circle
              cx={slot.x}
              cy={slot.y}
              r={slot.isHead ? 7 : 5}
              fill={slot.isHead ? "#059669" : slot.isUnknown ? "#f97316" : "#ffffff"}
              stroke={slot.isHead ? "#047857" : slot.isUnknown ? "#ea580c" : "#64748b"}
              strokeWidth="2"
            />
            <text
              x={slot.x - 13}
              y={slot.y + 3.5}
              textAnchor="end"
              fill={slot.isHead ? "#065f46" : "#475569"}
              fontSize="10.5"
              fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
              fontWeight={slot.isHead ? "700" : "500"}
            >
              {slot.shortHash}
            </text>
            {slot.isHead ? (
              <text
                x={slot.x - 13}
                y={slot.y + 16}
                textAnchor="end"
                fill="#059669"
                fontSize="9"
                fontWeight="600"
              >
                HEAD
              </text>
            ) : slot.behindMainCount !== null && slot.behindMainCount > 0 ? (
              <text
                x={slot.x - 13}
                y={slot.y + 15}
                textAnchor="end"
                fill="#94a3b8"
                fontSize="9"
              >
                {isZh ? `落后 ${slot.behindMainCount}` : `-${slot.behindMainCount}`}
              </text>
            ) : null}
          </g>
        ))}

        {/* Worktree Node Cards */}
        {layout.nodes.map((node) => {
          const { item } = node;
          const roleMeta = worktreeRoleMeta(item.role, isZh);
          const healthMeta = worktreeHealthMeta(item.healthState, isZh);
          const isSelected = selectedNodeKey === node.key;
          const hasOverlap = item.overlappingFiles.length > 0;
          const isMerged = item.healthState === "merged_cleanable";
          const isRunning = item.healthState === "running";
          const isMissing = item.healthState === "missing_dir";
          const probeState = getWorktreeChangedFilesProbeState(item);
          const shortRunId = item.runId.length > 4 ? item.runId.slice(-4) : item.runId;
          const displayTitle = truncateUnicode(item.displayTitle || item.runId, 16);
          const aheadText = `↑${formatNullableMetric(item.aheadCount, isZh)}`;
          const behindText = isZh
            ? `落后${formatNullableMetric(item.behindMainCount, isZh)}`
            : `-${formatNullableMetric(item.behindMainCount, isZh)}`;
          const dirtyText = isZh
            ? `未提交${formatNullableMetric(item.dirtyCount, isZh)}`
            : `dirty ${formatNullableMetric(item.dirtyCount, isZh)}`;
          const filesText =
            probeState === "missing_dir"
              ? isZh
                ? "目录缺失"
                : "missing"
              : probeState === "unknown"
                ? isZh
                  ? "文件未知"
                  : "files ?"
                : isZh
                  ? `${item.changedFiles.length}文件`
                  : `${item.changedFiles.length}f`;

          const strokeColor = hasOverlap
            ? "#dc2626"
            : isMerged
              ? "#10b981"
              : isMissing
                ? "#f97316"
                : isSelected
                  ? roleMeta.accentHex
                  : roleMeta.borderHex;

          const fillColor = isSelected
            ? roleMeta.tintHex
            : isMerged
              ? "#ecfdf5"
              : hasOverlap
                ? "#fff1f2"
                : "#ffffff";

          const ariaLabel = `${roleMeta.label} ${item.displayTitle} (${item.runId}) · ${healthMeta.label}${
            probeState === "unknown" ? (isZh ? " · 文件清单未知" : " · files unknown") : ""
          }${hasOverlap ? ` · 重叠 ${item.overlappingFiles.length}` : ""}`;

          return (
            <g
              key={node.key}
              data-testid={`worktree-node-${item.runId}-${item.role}`}
              role="button"
              tabIndex={0}
              aria-pressed={isSelected}
              aria-label={ariaLabel}
              onClick={(event) => onSelectNode(project, item, event.currentTarget)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelectNode(project, item, e.currentTarget);
                }
              }}
              className="cursor-pointer outline-none focus:outline-none"
            >
              {/* Selection halo */}
              {isSelected && (
                <rect
                  x={node.x - 3}
                  y={node.y - 3}
                  width={node.width + 6}
                  height={node.height + 6}
                  rx={12}
                  fill="none"
                  stroke={hasOverlap ? "#dc2626" : roleMeta.accentHex}
                  strokeWidth="2"
                  opacity="0.45"
                />
              )}

              {/* Card Body */}
              <rect
                x={node.x}
                y={node.y}
                width={node.width}
                height={node.height}
                rx={10}
                fill={fillColor}
                stroke={strokeColor}
                strokeWidth={hasOverlap || isSelected ? "2" : "1.3"}
                strokeDasharray={isMissing ? "5 3" : undefined}
              />

              {/* Left Role Accent Strip */}
              <rect
                x={node.x + 1}
                y={node.y + 8}
                width={4}
                height={node.height - 16}
                rx={2}
                fill={roleMeta.accentHex}
              />

              {/* Running breathing status dot */}
              <circle
                cx={node.x + 17}
                cy={node.y + 21}
                r={4}
                fill={healthMeta.dotHex}
                className={isRunning ? "motion-safe:animate-pulse" : undefined}
              />

              {/* Role + Semantic Title */}
              <text
                x={node.x + 27}
                y={node.y + 24.5}
                fill="#0f172a"
                fontSize="12"
                fontWeight="600"
              >
                {`${roleMeta.label} · ${displayTitle}`}
              </text>

              {/* Demoted Short Run ID (top right) */}
              <text
                x={node.x + node.width - 10}
                y={node.y + 23.5}
                textAnchor="end"
                fill="#94a3b8"
                fontSize="10"
                fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
              >
                #{shortRunId}
              </text>

              {/* Row 2: Health state + Overlap text warning */}
              <text
                x={node.x + 14}
                y={node.y + 44}
                fill={healthMeta.dotHex}
                fontSize="10.5"
                fontWeight="600"
              >
                {healthMeta.label}
              </text>

              {hasOverlap && (
                <text
                  x={node.x + node.width - 10}
                  y={node.y + 44}
                  textAnchor="end"
                  fill="#dc2626"
                  fontSize="10"
                  fontWeight="700"
                >
                  {isZh
                    ? `⚠ 重叠 ${item.overlappingFiles.length}`
                    : `⚠ Overlap ${item.overlappingFiles.length}`}
                </text>
              )}

              {/* Row 3: Ahead / Behind / Changed files / Dirty */}
              <text
                x={node.x + 14}
                y={node.y + 62}
                fill="#64748b"
                fontSize="10"
                fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
              >
                {`${aheadText} · ${behindText} · ${filesText} · ${dirtyText}`}
              </text>
            </g>
          );
        })}

        {layout.nodes.length === 0 && (
          <text
            x={layout.backendX + 20}
            y={layout.headY + 4}
            fill="#94a3b8"
            fontSize="12"
          >
            {isZh
              ? "当前筛选条件下该项目无匹配 Worktree 节点"
              : "No matching worktree nodes for this filter"}
          </text>
        )}
      </svg>
    </div>
  );
};

interface PendingOrphanConfirm extends CleanupConfirmation {
  projectRoot: string;
  targetPath: string;
}

export interface WorktreeOrphanStripProps {
  projectRoot: string;
  projectSlug: string;
  orphans: readonly WorktreeOrphan[];
  cleanupScope?: string;
  defaultExpanded?: boolean;
  isZh?: boolean;
  onCopy: (text: string, label: string) => void;
  onNotice?: (message: string) => void;
  onCleaned: () => Promise<void>;
}

export const WorktreeOrphanStrip: React.FC<WorktreeOrphanStripProps> = ({
  projectRoot,
  projectSlug,
  orphans,
  cleanupScope = "",
  defaultExpanded = false,
  isZh = true,
  onCopy,
  onNotice,
  onCleaned,
}) => {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [busyBulkEmpty, setBusyBulkEmpty] = useState(false);
  const [orphanError, setOrphanError] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingOrphanConfirm | null>(null);

  useEffect(() => {
    if (defaultExpanded) {
      setExpanded(true);
    }
  }, [defaultExpanded]);

  const emptyDirOrphans = useMemo(
    () => orphans.filter((orphan) => orphan.kind === "empty_residual_dir"),
    [orphans],
  );

  const busyTargetRemoved = busyPath !== null && !orphans.some((orphan) => orphan.path === busyPath);
  const cleanupTarget = JSON.stringify([
    projectRoot,
    expanded,
    busyTargetRemoved,
    cleanupScope,
  ]);
  const cleanupRequest = useWorktreeCleanupRequest(cleanupTarget);

  useEffect(() => {
    setBusyPath(null);
    setBusyBulkEmpty(false);
    setPendingConfirm(null);
    setOrphanError(null);
  }, [cleanupTarget]);

  useEffect(() => {
    setPendingConfirm((current) =>
      current && orphans.some((orphan) => orphan.path === current.targetPath) ? current : null,
    );
  }, [orphans]);

  const handleCleanupEmptyDirs = useCallback(async () => {
    if (emptyDirOrphans.length === 0) return;
    const request = cleanupRequest.begin();
    if (!request) return;
    setPendingConfirm(null);
    setBusyBulkEmpty(true);
    setOrphanError(null);
    try {
      const res = await api.cleanupEmptyWorktreeDirs(
        { projectRoot },
        { signal: cleanupRequestSignal(request) },
      );
      if (!cleanupRequest.isCurrent(request)) return;
      const parts: string[] = [
        isZh
          ? `已清理 ${res.removedCount} 个空壳残留目录`
          : `Cleaned ${res.removedCount} empty residual dirs`,
      ];
      if (res.skippedCount > 0) {
        parts.push(
          isZh ? `跳过 ${res.skippedCount} 个` : `skipped ${res.skippedCount}`,
        );
      }
      if (res.warnings.length > 0) {
        parts.push(res.warnings.join(isZh ? "；" : "; "));
      }
      onNotice?.(parts.join(" · "));
      await onCleaned();
    } catch (err) {
      if (!cleanupRequest.isCurrent(request)) return;
      setOrphanError(formatWorktreeErrorMessage(err, isZh));
      await onCleaned();
    } finally {
      if (cleanupRequest.finish(request)) setBusyBulkEmpty(false);
    }
  }, [emptyDirOrphans.length, cleanupRequest, projectRoot, isZh, onNotice, onCleaned]);

  const handleCleanupOrphan = useCallback(
    async (orphan: WorktreeOrphan, confirmation?: PendingOrphanConfirm) => {
      if (!expanded || !orphans.some((entry) => entry.path === orphan.path)) return;
      if (confirmation && (confirmation.projectRoot !== projectRoot || confirmation.targetPath !== orphan.path ||
          confirmation.confirmationId !== pendingConfirm?.confirmationId)) return;
      const request = cleanupRequest.begin();
      if (!request) return;
      setPendingConfirm(null);
      setBusyPath(orphan.path);
      setOrphanError(null);
      try {
        const res = await api.cleanupOrphanWorktree({
          projectRoot,
          targetPath: orphan.path,
          force: Boolean(confirmation),
          confirmationId: confirmation?.confirmationId,
        }, { signal: cleanupRequestSignal(request) });
        if (!cleanupRequest.isCurrent(request)) return;
        if (!res.ok) {
          setOrphanError(res.message || (isZh ? "清理孤儿残留失败" : "Orphan cleanup failed"));
          return;
        }
        onNotice?.(
          isZh
            ? `已安全清理孤儿残留：${orphan.path}`
            : `Cleaned orphan residual: ${orphan.path}`,
        );
        await onCleaned();
      } catch (err) {
        if (!cleanupRequest.isCurrent(request)) return;
        const latest = extractCleanupConfirmation(err);
        if (latest) {
          setPendingConfirm({ projectRoot, targetPath: orphan.path, ...latest });
        } else {
          setOrphanError(formatWorktreeErrorMessage(err, isZh));
          await onCleaned();
        }
      } finally {
        if (cleanupRequest.finish(request)) setBusyPath(null);
      }
    },
    [projectRoot, expanded, orphans, pendingConfirm, cleanupRequest, isZh, onNotice, onCleaned],
  );

  if (orphans.length === 0) return null;

  const isAnyBusy = busyBulkEmpty || busyPath !== null;

  return (
    <div
      data-testid={`worktree-orphans-${projectSlug}`}
      className="rounded-lg border border-amber-200/90 bg-amber-50/65 px-3 py-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left text-[11.5px] font-medium text-amber-900"
        >
          <span className="inline-flex items-center gap-1.5">
            {expanded ? (
              <ChevronDown className="h-3.5 w-3.5 text-amber-700" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 text-amber-700" />
            )}
            <AlertTriangle className="h-3.5 w-3.5 text-amber-600" />
            <span>
              {isZh
                ? `孤儿残留 (${orphans.length})`
                : `Orphan Residuals (${orphans.length})`}
            </span>
          </span>
          <span className="text-[10.5px] font-normal text-amber-700">
            {expanded
              ? isZh
                ? "点击收起"
                : "Hide"
              : isZh
                ? "展开查看与安全清理"
                : "Expand to inspect & clean"}
          </span>
        </button>

        {emptyDirOrphans.length > 0 && (
          <button
            type="button"
            data-testid={`worktree-clean-empty-dirs-${projectSlug}`}
            disabled={isAnyBusy}
            onClick={() => void handleCleanupEmptyDirs()}
            title={
              isZh
                ? "仅批量清理空壳残留目录，不触碰未登记 Git Worktree"
                : "Clean empty residual directories only; never touches untracked Git worktrees"
            }
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-amber-300 bg-white px-2 py-0.5 text-[10.5px] font-medium text-amber-900 hover:bg-amber-100/80 disabled:opacity-50"
          >
            {busyBulkEmpty ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Trash2 className="h-3 w-3" />
            )}
            <span>
              {isZh
                ? `一键清理 ${emptyDirOrphans.length} 个空壳目录`
                : `Clean ${emptyDirOrphans.length} empty dirs`}
            </span>
          </button>
        )}
      </div>

      {orphanError && (
        <div
          role="alert"
          className="mt-2 flex items-center justify-between gap-2 rounded-md border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11px] text-red-700"
        >
          <span className="min-w-0 flex-1 break-words">{orphanError}</span>
          <button
            type="button"
            aria-label={isZh ? "关闭提示" : "Dismiss"}
            onClick={() => setOrphanError(null)}
            className="rounded p-0.5 text-red-500 hover:bg-red-100"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {expanded && (
        <div className="mt-2 space-y-1.5">
          {orphans.map((orphan) => {
            const isConfirming =
              pendingConfirm?.projectRoot === projectRoot &&
              pendingConfirm?.targetPath === orphan.path;
            const kindLabel =
              orphan.kind === "untracked_git_worktree"
                ? isZh
                  ? "未登记 Git Worktree"
                  : "Untracked Git Worktree"
                : isZh
                  ? "空壳残留目录"
                  : "Empty Residual Dir";

            return (
              <div
                key={orphan.path}
                className="space-y-1.5 rounded-md border border-amber-200/80 bg-white/90 px-2.5 py-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded bg-amber-100 px-1.5 py-0.2 text-[10px] font-semibold text-amber-800">
                        {kindLabel}
                      </span>
                      {orphan.branch && (
                        <span className="inline-flex items-center gap-0.5 font-mono text-[10px] text-slate-600">
                          <GitBranch className="h-2.5 w-2.5 text-slate-400" />
                          {orphan.branch}
                        </span>
                      )}
                    </div>
                    <div
                      className="truncate font-mono text-[10.5px] text-slate-600"
                      title={orphan.path}
                    >
                      {orphan.path}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => onCopy(orphan.path, isZh ? "孤儿路径" : "orphan path")}
                      className="inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[10px] text-slate-600 hover:bg-slate-100"
                    >
                      <Copy className="h-2.5 w-2.5" />
                      <span>{isZh ? "复制" : "Copy"}</span>
                    </button>
                    <button
                      type="button"
                      disabled={isAnyBusy}
                      onClick={() => void handleCleanupOrphan(orphan)}
                      className="inline-flex items-center gap-1 rounded border border-amber-300 bg-amber-100/80 px-2 py-0.5 text-[10.5px] font-medium text-amber-900 hover:bg-amber-200/80 disabled:opacity-50"
                    >
                      {busyPath === orphan.path ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Trash2 className="h-3 w-3" />
                      )}
                      <span>{isZh ? "安全清理" : "Safe Clean"}</span>
                    </button>
                  </div>
                </div>

                {isConfirming && pendingConfirm && (
                  <div
                    data-testid="orphan-cleanup-confirm"
                    className="space-y-1.5 rounded-md border border-red-300 bg-red-50 p-2 text-[11px] text-red-800"
                  >
                    <div className="font-semibold">
                      {isZh
                        ? "安全拦截：请核对以下信息后确认清理此孤儿："
                        : "Safety check: review before cleaning this orphan:"}
                    </div>
                    <ul className="list-disc space-y-0.5 pl-4 text-[10.5px]">
                      {pendingConfirm.warnings.map((w, idx) => (
                        <li key={idx}>{w}</li>
                      ))}
                    </ul>
                    <div className="flex justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => setPendingConfirm(null)}
                        className="rounded border border-slate-300 bg-white px-2 py-0.5 text-[10.5px] text-slate-700"
                      >
                        {isZh ? "取消" : "Cancel"}
                      </button>
                      <button
                        type="button"
                        disabled={isAnyBusy}
                        onClick={() => void handleCleanupOrphan(orphan, pendingConfirm)}
                        className="rounded bg-red-600 px-2 py-0.5 text-[10.5px] font-medium text-white hover:bg-red-700 disabled:opacity-50"
                      >
                        {isZh ? "确认强制清理此孤儿" : "Confirm Force Clean"}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export interface WorktreeNodeDetailDrawerProps {
  project: WorktreeProjectSnapshot;
  item: WorktreeItem;
  run?: WorkflowRunState;
  runItems?: readonly WorktreeItem[];
  snapshotMeta?: WorktreeTimelineSnapshotMeta;
  projectCovered?: boolean;
  nowMs?: number;
  diffRefreshToken?: string | number;
  retryingProbe?: boolean;
  isZh?: boolean;
  onClose: () => void;
  onRetryProbe?: () => Promise<void>;
  onOpenStageSubRoom: (subRoomId: string) => void;
  onOpenProjectRoom: (projectRoomId: string) => void;
  onSelectRoleItem?: (targetItem: WorktreeItem) => void;
  onCopy: (text: string, label: string) => void;
  onNotice?: (message: string) => void;
  onRoomsUpdated?: (rooms: VirtualRoom[]) => void;
  onAfterCleanup: () => Promise<void>;
}

export const WorktreeNodeDetailDrawer: React.FC<WorktreeNodeDetailDrawerProps> = ({
  project,
  item,
  run,
  runItems,
  snapshotMeta,
  projectCovered = false,
  nowMs,
  diffRefreshToken,
  retryingProbe = false,
  isZh = true,
  onClose,
  onRetryProbe,
  onOpenStageSubRoom,
  onOpenProjectRoom,
  onSelectRoleItem,
  onCopy,
  onNotice,
  onRoomsUpdated,
  onAfterCleanup,
}) => {
  const [activeTab, setActiveTab] = useState<"diff" | "stages">("diff");
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [busyCleanup, setBusyCleanup] = useState(false);
  const [cleanupError, setCleanupError] = useState<string | null>(null);
  const [cleanupConfirm, setCleanupConfirm] = useState<PendingCleanupConfirm | null>(null);
  const roleWorktreeStatus = run?.worktrees?.[item.role]?.status;
  const roleArchivedOrSkipped =
    roleWorktreeStatus === "cleaned" || roleWorktreeStatus === "skipped";
  const cleanupAllowed =
    !roleArchivedOrSkipped &&
    isCleanupAllowedForRunStatus(run?.status ?? item.runStatus);
  const nodeKey = buildWorktreeNodeKey(project.projectRoot, item.runId, item.role);
  const cleanupTarget = JSON.stringify([nodeKey, item.path, cleanupAllowed]);
  const cleanupRequest = useWorktreeCleanupRequest(cleanupTarget);
  const drawerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    setSelectedFile(null);
    setActiveTab("diff");
    drawerRef.current?.scrollIntoView?.({ block: "start" });
    drawerRef.current?.focus({ preventScroll: true });
  }, [nodeKey]);

  useEffect(() => {
    setCleanupError(null);
    setCleanupConfirm(null);
    setBusyCleanup(false);
  }, [cleanupTarget]);

  // Clear selected file if a refreshed snapshot removes it from changedFiles
  useEffect(() => {
    setSelectedFile((prev) => {
      if (!prev) return null;
      return item.changedFiles.some((cf) => cf.path === prev) ? prev : null;
    });
  }, [item.changedFiles]);

  // Close drawer on Escape
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const roleMeta = worktreeRoleMeta(item.role, isZh);
  const healthMeta = worktreeHealthMeta(item.healthState, isZh);
  const probeState = getWorktreeChangedFilesProbeState(item);
  const stats = summarizeChangedFilesStats(item.changedFiles);
  const activeSelectedFile =
    selectedFile && item.changedFiles.some((cf) => cf.path === selectedFile)
      ? selectedFile
      : null;

  const handleSafeCleanupRun = useCallback(
    async (confirmation?: PendingCleanupConfirm) => {
      const requestRunId = item.runId;
      if (!cleanupAllowed || (confirmation &&
          !canSubmitForcedCleanup(requestRunId, cleanupConfirm, confirmation))) return;
      const request = cleanupRequest.begin();
      if (!request) return;
      setCleanupConfirm(null);
      setBusyCleanup(true);
      setCleanupError(null);
      try {
        const res = await api.finalizeWorkflowRun(requestRunId, {
          action: "cleanup_worktrees",
          force: Boolean(confirmation),
          confirmationId: confirmation?.confirmationId,
        }, { signal: cleanupRequestSignal(request) });
        if (!cleanupRequest.isCurrent(request)) return;
        if (res.rooms) onRoomsUpdated?.(res.rooms);
        if (!res.ok) {
          setCleanupError(res.message || (isZh ? "清理失败" : "Cleanup failed"));
          return;
        }
        onNotice?.(res.message || (isZh ? "已清理工作流 worktree" : "Worktrees cleaned"));
        await onAfterCleanup();
      } catch (err) {
        if (!cleanupRequest.isCurrent(request)) return;
        const latest = extractCleanupConfirmation(err);
        if (latest) {
          setCleanupConfirm({ runId: requestRunId, ...latest });
        } else {
          setCleanupError(formatWorktreeErrorMessage(err, isZh));
          await onAfterCleanup();
        }
      } finally {
        if (cleanupRequest.finish(request)) setBusyCleanup(false);
      }
    },
    [item.runId, cleanupAllowed, cleanupConfirm, cleanupRequest, isZh, onRoomsUpdated, onNotice, onAfterCleanup],
  );

  const formatCommit = (commit: WorktreeCommitInfo | null): string => {
    if (!commit) return isZh ? "未知" : "Unknown";
    return `${commit.shortHash} · ${commit.subject}`;
  };

  return (
    <aside
      ref={drawerRef}
      tabIndex={-1}
      data-testid="worktree-node-drawer"
      aria-label={isZh ? "Worktree 节点详情" : "Worktree node details"}
      className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm"
    >
      {/* Drawer Header */}
      <div className="flex items-start justify-between gap-2 border-b border-slate-100 pb-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className={`rounded border px-1.5 py-0.5 text-[10.5px] font-semibold ${roleMeta.badgeClass}`}>
              {roleMeta.label}
            </span>
            <span className={`rounded-full border px-2 py-0.5 text-[10.5px] font-medium ${healthMeta.badgeClass}`}>
              {healthMeta.label}
            </span>
            <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-500">
              {project.projectSlug}
            </span>
          </div>

          <h3 className="text-[14px] font-semibold leading-snug text-slate-900">
            {item.displayTitle}
          </h3>

          <div className="flex flex-wrap items-center gap-1.5">
            {item.proposalTitle && (
              <span className="rounded-full border border-indigo-200/80 bg-indigo-50 px-2 py-0.5 text-[10.5px] font-medium text-indigo-700">
                {item.proposalTitle}
              </span>
            )}
            <button
              type="button"
              onClick={() => onCopy(item.runId, "Run ID")}
              className="inline-flex items-center gap-1 rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-500 hover:bg-slate-200/80"
            >
              <span>{item.runId}</span>
              <Copy className="h-2.5 w-2.5" />
            </button>
            {item.runCreatedAt && (
              <span className="inline-flex items-center gap-1 rounded bg-slate-50 px-1.5 py-0.5 font-mono text-[10px] text-slate-500">
                <Calendar className="h-2.5 w-2.5 text-slate-400" />
                <span>
                  {isZh ? "创建 " : "Created "}
                  {formatBeijingTimestamp(item.runCreatedAt)}
                </span>
              </span>
            )}
            {item.finalizedAt && (
              <span className="inline-flex items-center gap-1 rounded bg-emerald-50 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700">
                <span>
                  {isZh ? "结单 " : "Finalized "}
                  {formatBeijingTimestamp(item.finalizedAt)}
                </span>
              </span>
            )}
          </div>
        </div>

        <button
          type="button"
          onClick={onClose}
          aria-label={isZh ? "关闭节点详情" : "Close details"}
          className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Metadata Grid */}
      <div className="grid grid-cols-2 gap-2 text-[11px] max-sm:grid-cols-1">
        <div className="rounded-lg bg-slate-50 px-2.5 py-1.5">
          <div className="text-[10px] text-slate-400">{isZh ? "分支" : "Branch"}</div>
          <div className="mt-0.5 truncate font-mono text-slate-800" title={item.branch}>
            {item.branch}
          </div>
        </div>
        <div className="rounded-lg bg-slate-50 px-2.5 py-1.5">
          <div className="text-[10px] text-slate-400">{isZh ? "基线提交" : "Base Commit"}</div>
          <div
            className="mt-0.5 truncate font-mono text-slate-700"
            title={formatCommit(item.baseCommit)}
          >
            {formatCommit(item.baseCommit)}
          </div>
        </div>
        <div className="col-span-2 rounded-lg bg-slate-50 px-2.5 py-1.5 max-sm:col-span-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10px] text-slate-400">{isZh ? "物理路径" : "Worktree Path"}</span>
            <button
              type="button"
              onClick={() => onCopy(item.path, isZh ? "worktree 路径" : "worktree path")}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.2 text-[10px] text-sky-700 hover:bg-sky-100/70"
            >
              <Copy className="h-2.5 w-2.5" />
              <span>{isZh ? "复制路径" : "Copy path"}</span>
            </button>
          </div>
          <div className="mt-0.5 truncate font-mono text-[10.5px] text-slate-700" title={item.path}>
            {item.path}
          </div>
        </div>
      </div>

      {/* Metrics Strip */}
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-200/80 bg-slate-50/70 px-2.5 py-1.5 font-mono text-[10.5px] tabular-nums text-slate-700">
        <span>
          {isZh ? "领先" : "Ahead"}: {formatNullableMetric(item.aheadCount, isZh)}
        </span>
        <span className="text-slate-300">|</span>
        <span>
          {isZh ? "落后主干" : "Behind"}: {formatNullableMetric(item.behindMainCount, isZh)}
        </span>
        <span className="text-slate-300">|</span>
        <span>
          {isZh ? "未提交" : "Dirty"}: {formatNullableMetric(item.dirtyCount, isZh)}
        </span>
        <span className="text-slate-300">|</span>
        <span>
          {probeState === "missing_dir" ? (
            <span className="text-orange-700">
              {isZh ? "文件: 目录缺失" : "Files: missing"}
            </span>
          ) : probeState === "unknown" ? (
            <span className="text-amber-700">
              {isZh ? "文件: 未知" : "Files: unknown"}
            </span>
          ) : (
            <>
              {item.changedFiles.length} {isZh ? "文件" : "files"}{" "}
              <span className="text-emerald-700">+{stats.additions}</span>/
              <span className="text-rose-700">-{stats.deletions}</span>
              {stats.hasBinary && (
                <span className="text-slate-400">
                  {isZh ? " · 含二进制" : " · bin"}
                </span>
              )}
            </>
          )}
        </span>
        {!item.exists && (
          <span className="rounded bg-orange-100 px-1.5 py-0.2 text-[10px] font-semibold text-orange-800">
            {isZh ? "磁盘目录已缺失" : "Dir missing"}
          </span>
        )}
        {probeState !== "ready" && onRetryProbe && (
          <button
            type="button"
            disabled={retryingProbe}
            onClick={() => void onRetryProbe()}
            className="ml-auto inline-flex items-center gap-1 rounded border border-amber-300 bg-white px-1.5 py-0.2 font-sans text-[10px] font-medium text-amber-900 hover:bg-amber-50 disabled:opacity-50"
          >
            <RefreshCw className={`h-2.5 w-2.5 ${retryingProbe ? "animate-spin" : ""}`} />
            <span>{isZh ? "重新探测" : "Retry probe"}</span>
          </button>
        )}
      </div>

      {/* Quick Actions */}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          disabled={!item.stageSubRoomId}
          onClick={() => item.stageSubRoomId && onOpenStageSubRoom(item.stageSubRoomId)}
          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-45"
        >
          <ExternalLink className="h-3 w-3" />
          <span>{isZh ? "进子房" : "Stage Room"}</span>
        </button>

        <button
          type="button"
          onClick={() => onOpenProjectRoom(item.projectRoomId)}
          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
        >
          <FolderOpen className="h-3 w-3" />
          <span>{isZh ? "进母房" : "Project Room"}</span>
        </button>

        <button
          type="button"
          disabled={!cleanupAllowed || busyCleanup}
          onClick={() => void handleSafeCleanupRun()}
          title={
            cleanupAllowed
              ? isZh
                ? "清理本工作流下全部活跃 worktree（含未提交安全检查）"
                : "Clean all active worktrees for this workflow run"
              : isZh
                ? "运行中、暂停或关口等待阶段禁止清理 worktree"
                : "Cleanup disabled while workflow is active or paused"
          }
          className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-100 disabled:cursor-not-allowed disabled:opacity-45"
        >
          {busyCleanup ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            <Trash2 className="h-3 w-3" />
          )}
          <span>{isZh ? "安全清理本工作流全部 WT" : "Safe Clean Run WTs"}</span>
        </button>
      </div>

      {cleanupError && (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11px] text-red-700"
        >
          {cleanupError}
        </div>
      )}

      {cleanupConfirm && cleanupConfirm.runId === item.runId && (
        <div
          data-testid="drawer-cleanup-confirm"
          className="space-y-2 rounded-lg border border-red-300 bg-red-50 p-2.5 text-[11px] text-red-800"
        >
          <div className="font-semibold">
            {isZh
              ? "清理前安全告警（将清理本工作流全部活跃 worktree）："
              : "Cleanup safety warning (cleans all active worktrees of this run):"}
          </div>
          <ul className="list-disc space-y-0.5 pl-4 text-[10.5px]">
            {cleanupConfirm.warnings.map((w, idx) => (
              <li key={idx}>{w}</li>
            ))}
          </ul>
          <div className="flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setCleanupConfirm(null)}
              className="rounded border border-slate-300 bg-white px-2 py-0.5 text-[10.5px] text-slate-700"
            >
              {isZh ? "取消" : "Cancel"}
            </button>
            <button
              type="button"
              disabled={busyCleanup}
              onClick={() =>
                void handleSafeCleanupRun(cleanupConfirm)
              }
              className="rounded bg-red-600 px-2.5 py-0.5 text-[10.5px] font-medium text-white hover:bg-red-700 disabled:opacity-50"
            >
              {isZh ? "我已确认，强制清理 worktree" : "Confirm Force Clean"}
            </button>
          </div>
        </div>
      )}

      {/* Drawer Content Switcher: Changed Files & Diff vs 5-Stage Review */}
      {run && (
        <div
          role="group"
          aria-label={isZh ? "节点详情视图切换" : "Node detail view switcher"}
          className="inline-flex items-center rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-[11px]"
        >
          <button
            type="button"
            data-testid="drawer-tab-diff"
            aria-pressed={activeTab === "diff"}
            onClick={() => setActiveTab("diff")}
            className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
              activeTab === "diff"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            <span>{isZh ? "改动与 Diff" : "Changes & Diff"}</span>
          </button>
          <button
            type="button"
            data-testid="drawer-tab-stages"
            aria-pressed={activeTab === "stages"}
            onClick={() => setActiveTab("stages")}
            className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
              activeTab === "stages"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            <Layers className="h-3 w-3" />
            <span>{isZh ? "5 阶段回顾" : "5-Stage Review"}</span>
          </button>
        </div>
      )}

      {activeTab === "stages" && run ? (
        <WorktreeRunStagesPanel
          run={run}
          items={runItems ?? [item]}
          snapshotMeta={snapshotMeta}
          projectCovered={projectCovered}
          nowMs={nowMs ?? Date.now()}
          isZh={isZh}
          onRetryProbe={onRetryProbe}
          retryingProbe={retryingProbe}
          onOpenStageSubRoom={onOpenStageSubRoom}
          onOpenProjectRoom={onOpenProjectRoom}
          onOpenDiff={(targetItem) => {
            if (targetItem.role !== item.role && onSelectRoleItem) {
              onSelectRoleItem(targetItem);
            }
            setActiveTab("diff");
          }}
        />
      ) : (
        /* Changed Files List + Inline Read-only Diff */
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-slate-700">
            <span>
              {probeState === "missing_dir"
                ? isZh
                  ? "改动文件清单 (目录缺失)"
                  : "Changed Files (missing dir)"
                : probeState === "unknown"
                  ? isZh
                    ? "改动文件清单 (未知)"
                    : "Changed Files (unknown)"
                  : isZh
                    ? `改动文件清单 (${item.changedFiles.length})`
                    : `Changed Files (${item.changedFiles.length})`}
            </span>
            {item.overlappingFiles.length > 0 && (
              <span className="rounded border border-rose-300 bg-rose-50 px-1.5 py-0.2 text-[10px] font-semibold text-rose-700">
                {isZh
                  ? `重叠预警 ${item.overlappingFiles.length} 个（已置顶）`
                  : `${item.overlappingFiles.length} overlapping (pinned)`}
              </span>
            )}
          </div>

          <WorktreeChangedFileList
            runId={item.runId}
            role={item.role}
            files={item.changedFiles}
            overlappingFiles={item.overlappingFiles}
            selectedFile={activeSelectedFile}
            onSelectFile={setSelectedFile}
            probeState={probeState}
            diffRefreshToken={diffRefreshToken}
            onRetryProbe={onRetryProbe ? () => void onRetryProbe() : undefined}
            retryingProbe={retryingProbe}
            onCopy={onCopy}
            isZh={isZh}
          />
        </div>
      )}
    </aside>
  );
};

export type WorktreeWorkspaceViewMode = "topology" | "timeline";

export interface WorktreeTopologyWorkspaceProps {
  projects: WorktreeProjectSnapshot[];
  workflowRuns?: readonly WorkflowRunState[];
  nowMs?: number;
  generatedAt: string | null;
  stale?: boolean;
  snapshotVersion?: number;
  loading: boolean;
  error: string | null;
  isZh?: boolean;
  onRetry: () => Promise<void>;
  onAfterMutation: () => Promise<void>;
  onOpenStageSubRoom: (subRoomId: string) => void;
  onOpenProjectRoom: (projectRoomId: string) => void;
  onRoomsUpdated?: (rooms: VirtualRoom[]) => void;
  onNotice?: (message: string) => void;
}

export const WorktreeTopologyWorkspace: React.FC<WorktreeTopologyWorkspaceProps> = ({
  projects,
  workflowRuns = [],
  nowMs,
  generatedAt,
  stale = false,
  snapshotVersion,
  loading,
  error,
  isZh = true,
  onRetry,
  onAfterMutation,
  onOpenStageSubRoom,
  onOpenProjectRoom,
  onRoomsUpdated,
  onNotice,
}) => {
  const [viewMode, setViewMode] = useState<WorktreeWorkspaceViewMode>("topology");
  const [timeRange, setTimeRange] = useState<WorktreeTimeRange>("all");
  const [filter, setFilter] = useState<WorktreeTopologyFilter>("all");
  const [timelineProjectSlug, setTimelineProjectSlug] = useState<string>("");
  const [timelineKeyword, setTimelineKeyword] = useState<string>("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const nodeTriggerRef = useRef<SVGElement | null>(null);
  const closeDrawer = useCallback(() => {
    setSelectedKey(null);
    if (nodeTriggerRef.current?.isConnected) nodeTriggerRef.current.focus();
    nodeTriggerRef.current = null;
  }, []);
  const [localRefreshSeq, setLocalRefreshSeq] = useState(0);
  const prevSnapshotRef = useRef<{
    projects: WorktreeProjectSnapshot[];
    generatedAt: string | null;
  }>({ projects, generatedAt });

  useEffect(() => {
    if (snapshotVersion !== undefined) return;
    if (
      prevSnapshotRef.current.projects !== projects ||
      prevSnapshotRef.current.generatedAt !== generatedAt
    ) {
      prevSnapshotRef.current = { projects, generatedAt };
      setLocalRefreshSeq((n) => n + 1);
    }
  }, [snapshotVersion, projects, generatedAt]);

  const diffRefreshToken = snapshotVersion !== undefined ? snapshotVersion : localRefreshSeq;
  const effectiveNowMs = nowMs ?? Date.now();

  const runsById = useMemo(() => {
    const map = new Map<string, WorkflowRunState>();
    for (const run of workflowRuns) {
      map.set(run.runId, run);
    }
    return map;
  }, [workflowRuns]);

  const snapshotMeta = useMemo<WorktreeTimelineSnapshotMeta>(
    () => ({
      loaded: Boolean(generatedAt) && !loading,
      error,
      stale,
    }),
    [generatedAt, loading, error, stale],
  );

  const reconciledProjects = useMemo(
    () => reconcileWorktreeProjectsWithRuns(projects, runsById),
    [projects, runsById],
  );

  const availableMonths = useMemo(
    () => extractAvailableWorktreeMonths(workflowRuns, reconciledProjects),
    [workflowRuns, reconciledProjects],
  );

  const timeScopedProjects = useMemo(
    () =>
      filterWorktreeProjectsByTimeRange(
        reconciledProjects,
        timeRange,
        effectiveNowMs,
        runsById,
      ),
    [reconciledProjects, timeRange, effectiveNowMs, runsById],
  );

  const summary = useMemo(() => {
    const scopedCounts = computeWorktreeSummaryCounts(timeScopedProjects);
    let globalOrphans = 0;
    for (const project of reconciledProjects) {
      globalOrphans += project.orphans.length;
    }
    return {
      ...scopedCounts,
      orphans: globalOrphans,
    };
  }, [timeScopedProjects, reconciledProjects]);

  const filteredProjects = useMemo(() => {
    if (filter === "orphans") {
      return filterWorktreeProjects(reconciledProjects, "orphans");
    }
    return filterWorktreeProjects(timeScopedProjects, filter);
  }, [reconciledProjects, timeScopedProjects, filter]);

  const timelineModel = useMemo(
    () =>
      buildWorktreeTimeline(
        workflowRuns,
        reconciledProjects,
        {
          range: timeRange,
          projectSlug: timelineProjectSlug || undefined,
          keyword: timelineKeyword || undefined,
          isZh,
          snapshotMeta,
        },
        effectiveNowMs,
      ),
    [
      workflowRuns,
      reconciledProjects,
      timeRange,
      timelineProjectSlug,
      timelineKeyword,
      isZh,
      snapshotMeta,
      effectiveNowMs,
    ],
  );

  // Resolve currently selected (project, item) from latest reconciled time-scoped snapshot
  const selectedEntry = useMemo(() => {
    if (!selectedKey) return null;
    for (const project of timeScopedProjects) {
      for (const item of project.items) {
        if (buildWorktreeNodeKey(project.projectRoot, item.runId, item.role) === selectedKey) {
          const run = runsById.get(item.runId);
          return {
            project,
            item,
            run,
            runItems: project.items.filter((entry) => entry.runId === item.runId),
            projectCovered: isWorktreeProjectCoveredBySnapshot(
              run?.projectRoot ?? project.projectRoot,
              reconciledProjects,
              snapshotMeta,
            ),
          };
        }
      }
    }
    return null;
  }, [timeScopedProjects, selectedKey, runsById, reconciledProjects, snapshotMeta]);

  useEffect(() => {
    if (selectedKey && !selectedEntry) {
      closeDrawer();
    }
  }, [selectedKey, selectedEntry, closeDrawer]);

  const handleViewModeChange = useCallback(
    (nextMode: WorktreeWorkspaceViewMode) => {
      if (nextMode === viewMode) return;
      closeDrawer();
      setViewMode(nextMode);
    },
    [viewMode, closeDrawer],
  );

  const handleTimeRangeChange = useCallback(
    (nextRange: WorktreeTimeRange) => {
      closeDrawer();
      setTimeRange(nextRange);
    },
    [closeDrawer],
  );

  const handleCopy = useCallback(
    (text: string, label: string) => {
      void copyWorkflowText(text, label, isZh, onNotice);
    },
    [isZh, onNotice],
  );

  const timeRangePresets: Array<{
    id: "today" | "week" | "month" | "last30days" | "all";
    label: string;
  }> = [
    { id: "today", label: isZh ? "今天" : "Today" },
    { id: "week", label: isZh ? "本周" : "This Week" },
    { id: "month", label: isZh ? "本月" : "This Month" },
    { id: "last30days", label: isZh ? "近 30 天" : "Last 30d" },
    { id: "all", label: isZh ? "全部时间" : "All Time" },
  ];

  const selectedMonthValue =
    typeof timeRange === "object" && "month" in timeRange ? timeRange.month : "";

  const summaryPills: Array<{
    id: WorktreeTopologyFilter;
    label: string;
    count: number;
    activeClass: string;
    badgeClass: string;
  }> = [
    {
      id: "all",
      label: isZh ? "全部节点" : "All",
      count: summary.totalItems,
      activeClass: "border-slate-900 bg-slate-900 text-white",
      badgeClass: "bg-slate-100 text-slate-600",
    },
    {
      id: "running",
      label: isZh ? "活跃" : "Running",
      count: summary.running,
      activeClass: "border-sky-600 bg-sky-600 text-white",
      badgeClass: summary.running > 0 ? "bg-sky-100 text-sky-700 font-semibold" : "bg-slate-100 text-slate-500",
    },
    {
      id: "awaiting_merge",
      label: isZh ? "待总审合并" : "Awaiting Merge",
      count: summary.awaitingMerge,
      activeClass: "border-amber-600 bg-amber-600 text-white",
      badgeClass: summary.awaitingMerge > 0 ? "bg-amber-100 text-amber-800 font-semibold" : "bg-slate-100 text-slate-500",
    },
    {
      id: "merged_cleanable",
      label: isZh ? "已合入可清理" : "Cleanable",
      count: summary.mergedCleanable,
      activeClass: "border-emerald-600 bg-emerald-600 text-white",
      badgeClass: summary.mergedCleanable > 0 ? "bg-emerald-100 text-emerald-700 font-semibold" : "bg-slate-100 text-slate-500",
    },
    {
      id: "overlap",
      label: isZh ? "冲突预警" : "Overlap",
      count: summary.conflictWarnings,
      activeClass: "border-rose-600 bg-rose-600 text-white",
      badgeClass: summary.conflictWarnings > 0 ? "bg-rose-100 text-rose-700 font-semibold" : "bg-slate-100 text-slate-500",
    },
    {
      id: "orphans",
      label: isZh ? "孤儿残留" : "Orphans",
      count: summary.orphans,
      activeClass: "border-amber-700 bg-amber-700 text-white",
      badgeClass: summary.orphans > 0 ? "bg-amber-100 text-amber-800 font-semibold" : "bg-slate-100 text-slate-500",
    },
  ];

  return (
    <div data-testid="worktree-topology-workspace" className="space-y-4">
      {/* Unified Top Control Bar: View Switcher + Time Range Filter + Probe Status */}
      <div className="space-y-2.5 rounded-xl border border-slate-200/80 bg-white p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {/* Dual View Switcher */}
          <div
            role="group"
            aria-label={isZh ? "Worktree 视图切换" : "Worktree view mode"}
            className="inline-flex items-center rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-[11.5px]"
          >
            <button
              type="button"
              data-testid="worktree-view-topology"
              aria-pressed={viewMode === "topology"}
              onClick={() => handleViewModeChange("topology")}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition ${
                viewMode === "topology"
                  ? "bg-white text-slate-900 shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              <GitBranch className="h-3.5 w-3.5" />
              <span>{isZh ? "分支拓扑" : "Topology"}</span>
            </button>
            <button
              type="button"
              data-testid="worktree-view-timeline"
              aria-pressed={viewMode === "timeline"}
              onClick={() => handleViewModeChange("timeline")}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition ${
                viewMode === "timeline"
                  ? "bg-white text-slate-900 shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              <History className="h-3.5 w-3.5" />
              <span>{isZh ? "时间线回顾" : "Timeline"}</span>
            </button>
          </div>

          {/* Unified Time Range Selector */}
          <div
            role="group"
            aria-label={isZh ? "时间范围筛选" : "Time range filter"}
            className="flex flex-wrap items-center gap-1"
          >
            {timeRangePresets.map((preset) => {
              const active = isWorktreeTimeRangeEqual(timeRange, preset.id);
              return (
                <button
                  key={preset.id}
                  type="button"
                  data-testid={`worktree-time-${preset.id}`}
                  aria-pressed={active}
                  onClick={() => handleTimeRangeChange(preset.id)}
                  className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition ${
                    active
                      ? "border-slate-900 bg-slate-900 text-white"
                      : "border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:bg-slate-50"
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}

            {availableMonths.length > 0 && (
              <select
                data-testid="worktree-time-month-select"
                aria-label={isZh ? "按月筛选" : "Filter by month"}
                value={selectedMonthValue}
                onChange={(e) => {
                  const value = e.target.value;
                  if (value) {
                    handleTimeRangeChange({ month: value });
                  } else {
                    handleTimeRangeChange("all");
                  }
                }}
                className={`h-6 rounded-full border px-2 text-[11px] font-medium outline-none transition ${
                  selectedMonthValue
                    ? "border-slate-900 bg-slate-900 text-white"
                    : "border-slate-200 bg-white text-slate-600 hover:border-slate-300"
                }`}
              >
                <option value="" className="bg-white text-slate-700">
                  {isZh ? "按月快选" : "By Month"}
                </option>
                {availableMonths.map((month) => (
                  <option key={month} value={month} className="bg-white text-slate-700">
                    {month}
                  </option>
                ))}
              </select>
            )}
          </div>

          {/* Snapshot Status & Re-probe */}
          <div className="flex items-center gap-2 text-[10.5px] text-slate-400">
            {generatedAt && (
              <span className="font-mono">
                {isZh ? "快照" : "Snapshot"}: {generatedAt.slice(11, 19)}
                {stale && (isZh ? " · 待刷新" : " · Refresh needed")}
              </span>
            )}
            <button
              type="button"
              disabled={loading}
              onClick={() => void onRetry()}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
              <span>{isZh ? "重新体检" : "Re-probe"}</span>
            </button>
          </div>
        </div>

        {/* Topology-only Health Status Filter Capsules */}
        {viewMode === "topology" && (
          <div
            role="group"
            aria-label={isZh ? "Worktree 状态筛选" : "Filter worktrees"}
            className="flex flex-wrap items-center gap-1.5 border-t border-slate-100 pt-2"
          >
            {summaryPills.map((pill) => {
              const active = filter === pill.id;
              return (
                <button
                  key={pill.id}
                  type="button"
                  data-testid={`worktree-filter-${pill.id}`}
                  aria-pressed={active}
                  onClick={() => setFilter(pill.id)}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition ${
                    active
                      ? pill.activeClass
                      : "border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:bg-slate-50"
                  }`}
                >
                  <span>{pill.label}</span>
                  <span
                    className={`rounded-full px-1.5 py-0.2 text-[10px] tabular-nums ${
                      active ? "bg-white/20 text-white" : pill.badgeClass
                    }`}
                  >
                    {pill.count}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Error State */}
      {error && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700"
        >
          <span className="min-w-0 flex-1 break-words">
            {isZh ? `Worktree 体检失败：${error}` : `Worktree probe failed: ${error}`}
          </span>
          <button
            type="button"
            onClick={() => void onRetry()}
            className="shrink-0 rounded-md bg-red-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-red-700"
          >
            {isZh ? "重试" : "Retry"}
          </button>
        </div>
      )}

      {viewMode === "timeline" ? (
        <WorktreeTimelineView
          model={timelineModel}
          range={timeRange}
          projectSlugFilter={timelineProjectSlug}
          keyword={timelineKeyword}
          onProjectSlugFilterChange={setTimelineProjectSlug}
          onKeywordChange={setTimelineKeyword}
          onResetFilters={() => {
            setTimeRange("all");
            setTimelineProjectSlug("");
            setTimelineKeyword("");
          }}
          nowMs={effectiveNowMs}
          diffRefreshToken={diffRefreshToken}
          retryingProbe={loading}
          isZh={isZh}
          onRetryProbe={onRetry}
          onOpenStageSubRoom={onOpenStageSubRoom}
          onOpenProjectRoom={onOpenProjectRoom}
          onCopy={handleCopy}
          onNotice={onNotice}
          onRoomsUpdated={onRoomsUpdated}
          onAfterMutation={onAfterMutation}
          renderOrphanStrip={(proj, cleanupScope) => (
            <WorktreeOrphanStrip
              projectRoot={proj.projectRoot}
              projectSlug={proj.projectSlug}
              orphans={proj.orphans}
              cleanupScope={cleanupScope}
              isZh={isZh}
              onCopy={handleCopy}
              onNotice={onNotice}
              onCleaned={onAfterMutation}
            />
          )}
        />
      ) : loading && projects.length === 0 ? (
        <div className="flex items-center justify-center gap-2 rounded-2xl border border-slate-200 bg-white px-6 py-14 text-xs text-slate-500">
          <Loader2 className="h-4 w-4 animate-spin text-sky-600" />
          <span>{isZh ? "正在扫描跨项目 Worktree 实时状态与分支拓扑…" : "Probing worktree topology…"}</span>
        </div>
      ) : projects.length === 0 && !error ? (
        <div className="rounded-2xl border border-dashed border-slate-200 bg-white px-6 py-12 text-center">
          <FolderGit2 className="mx-auto h-9 w-9 text-slate-300" />
          <div className="mt-3 text-[13.5px] font-semibold text-slate-700">
            {isZh ? "暂无受管项目的活跃 Worktree 记录" : "No active managed project worktrees"}
          </div>
          <div className="mx-auto mt-1 max-w-md text-[12px] text-slate-400">
            {isZh
              ? "当工作流启用独立 git worktree 执行前后端并行开发时，分支拓扑与实时体检将在此呈现。"
              : "Worktree topology appears here once workflows use isolated git worktrees."}
          </div>
          {workflowRuns.length > 0 && (
            <button
              type="button"
              onClick={() => handleViewModeChange("timeline")}
              className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <History className="h-3.5 w-3.5" />
              <span>{isZh ? "查看时间线历史归档" : "View timeline archive"}</span>
            </button>
          )}
        </div>
      ) : filteredProjects.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-200 bg-white px-6 py-10 text-center">
          <div className="text-[13px] font-semibold text-slate-700">
            {timeRange !== "all"
              ? isZh
                ? `${formatWorktreeTimeRangeLabel(timeRange, isZh)} 内暂无匹配的活跃 Worktree 节点`
                : `No active worktrees match ${formatWorktreeTimeRangeLabel(timeRange, isZh)}`
              : isZh
                ? "当前筛选条件下暂无匹配的 Worktree 节点"
                : "No worktrees match this filter"}
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => {
                setFilter("all");
                setTimeRange("all");
              }}
              className="rounded-lg border border-slate-200 bg-white px-3 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              {isZh ? "显示全部节点" : "Show all"}
            </button>
            {workflowRuns.length > 0 && (
              <button
                type="button"
                onClick={() => handleViewModeChange("timeline")}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
              >
                <History className="h-3.5 w-3.5" />
                <span>{isZh ? "切换时间线查看已归档记录" : "View archived in timeline"}</span>
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {filteredProjects.map((project) => (
            <section
              key={project.projectRoot}
              data-testid={`worktree-project-${project.projectSlug}`}
              className="space-y-3 rounded-xl border border-slate-200/90 bg-white p-3.5 shadow-[0_1px_2px_rgba(15,23,42,0.03)]"
            >
              {/* Project Main Repo Header */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <FolderGit2 className="h-4 w-4 shrink-0 text-emerald-600" />
                  <h2 className="text-[13.5px] font-semibold text-slate-900">
                    {project.projectSlug}
                  </h2>
                  <button
                    type="button"
                    onClick={() => handleCopy(project.projectRoot, isZh ? "项目根目录" : "project root")}
                    className="inline-flex max-w-[280px] items-center gap-1 rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-500 hover:bg-slate-200/75"
                    title={project.projectRoot}
                  >
                    <span className="truncate">{project.projectRoot}</span>
                    <Copy className="h-2.5 w-2.5 shrink-0" />
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]">
                  <span className="inline-flex items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 font-mono text-emerald-800">
                    <GitBranch className="h-3 w-3" />
                    <span>{project.mainRepo.branch || (isZh ? "主干未知" : "unknown")}</span>
                  </span>
                  {project.mainRepo.headCommit && (
                    <span
                      className="inline-flex max-w-[260px] items-center gap-1 truncate rounded-md bg-slate-100 px-2 py-0.5 font-mono text-slate-600"
                      title={`${project.mainRepo.headCommit.shortHash} ${project.mainRepo.headCommit.subject}`}
                    >
                      <GitCommitHorizontal className="h-3 w-3 shrink-0 text-slate-400" />
                      <span className="font-semibold">{project.mainRepo.headCommit.shortHash}</span>
                      <span className="truncate font-sans">{project.mainRepo.headCommit.subject}</span>
                    </span>
                  )}
                  <span
                    className={`rounded-md px-2 py-0.5 font-mono text-[10px] ${
                      project.mainRepo.mainDirtyCount === null
                        ? "bg-slate-100 text-slate-500"
                        : project.mainRepo.mainDirtyCount > 0
                          ? "bg-amber-100 text-amber-800"
                          : "bg-slate-100 text-slate-600"
                    }`}
                  >
                    {isZh ? "主仓未提交" : "Main dirty"}:{" "}
                    {formatNullableMetric(project.mainRepo.mainDirtyCount, isZh)}
                  </span>
                </div>
              </div>

              {/* Project Probe Warnings */}
              {project.warnings.length > 0 && (
                <div className="rounded-lg border border-amber-200 bg-amber-50/80 px-2.5 py-1.5 text-[11px] text-amber-800">
                  {project.warnings.map((w, idx) => (
                    <div key={idx} className="flex items-start gap-1.5">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
                      <span>{w}</span>
                    </div>
                  ))}
                </div>
              )}

              {/* Deterministic SVG Topology Canvas */}
              {filter !== "orphans" && (
                <WorktreeTopologyGraph
                  project={project}
                  selectedNodeKey={selectedKey}
                  onSelectNode={(proj, item, trigger) => {
                    const key = buildWorktreeNodeKey(proj.projectRoot, item.runId, item.role);
                    if (selectedKey === key) {
                      closeDrawer();
                    } else {
                      nodeTriggerRef.current = trigger;
                      setSelectedKey(key);
                    }
                  }}
                  isZh={isZh}
                />
              )}

              {/* Orphan Residuals Collapsible Strip */}
              <WorktreeOrphanStrip
                projectRoot={project.projectRoot}
                projectSlug={project.projectSlug}
                orphans={project.orphans}
                defaultExpanded={filter === "orphans"}
                isZh={isZh}
                onCopy={handleCopy}
                onNotice={onNotice}
                onCleaned={onAfterMutation}
              />
            </section>
          ))}

          {/* Selected Node Detail Drawer */}
          {selectedEntry && (
            <WorktreeNodeDetailDrawer
              project={selectedEntry.project}
              item={selectedEntry.item}
              run={selectedEntry.run}
              runItems={selectedEntry.runItems}
              snapshotMeta={snapshotMeta}
              projectCovered={selectedEntry.projectCovered}
              nowMs={effectiveNowMs}
              diffRefreshToken={diffRefreshToken}
              retryingProbe={loading}
              isZh={isZh}
              onClose={closeDrawer}
              onRetryProbe={onRetry}
              onOpenStageSubRoom={onOpenStageSubRoom}
              onOpenProjectRoom={onOpenProjectRoom}
              onSelectRoleItem={(targetItem) => {
                setSelectedKey(
                  buildWorktreeNodeKey(
                    selectedEntry.project.projectRoot,
                    targetItem.runId,
                    targetItem.role,
                  ),
                );
              }}
              onCopy={handleCopy}
              onNotice={onNotice}
              onRoomsUpdated={onRoomsUpdated}
              onAfterCleanup={onAfterMutation}
            />
          )}
        </div>
      )}
    </div>
  );
};
