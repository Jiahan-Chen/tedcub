import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  GitBranch,
  GitMerge,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Square,
  Trash2,
  X,
} from "lucide-react";
import {
  api,
  type RunWorktreesResponse,
  type VirtualRoom,
  type WorkflowBotInterventionVerification,
  type WorkflowDeliveryPolicy,
  type WorkflowFinalizeAction,
  type WorkflowFinalizePayload,
  type WorkflowInterventionEdit,
  type WorkflowInterventionRole,
  type WorkflowModelCandidate,
  type WorkflowRunState,
  type WorkflowStageId,
} from "../../api";
import {
  ACTIVE_WORKFLOW_STATUSES,
  HOST_VERIFICATION_READY_HINT_ZH,
  MAX_DELIVERY_BRANCH_LENGTH,
  MAX_DELIVERY_TEXT_LENGTH,
  STAGE_META,
  WORKFLOW_MERGE_RETRY_IDLE_MS,
  areAllExistingWorktreesMergedCleanable,
  canRetryWorkflowMerge,
  deliveryStatusBadge,
  extractErrorCode,
  extractErrorHttpStatus,
  extractErrorRooms,
  formatBotInterventionBadgeLabel,
  formatBotInterventionTriggerLabel,
  formatConvergenceFuseProgress,
  formatConvergenceFuseReason,
  formatDeliveryActionErrorMessage,
  formatDeliveryLocalTime,
  formatDeliveryP2ActionBadge,
  formatDurationMs,
  getActiveInterventionWorktreeRoles,
  getBotInterventionQuota,
  getBotInterventions,
  getGateAllowedChoices,
  getGateInterventionTriggers,
  getGateInterventionVerification,
  getGateRootCauseReport,
  getHostVerificationQuota,
  getLatestReviewCounts,
  getLatestReviewP2Findings,
  getWorkflowBotSignoff,
  getWorkflowConvergenceFuseInfo,
  getWorkflowMergeIdleElapsedMs,
  isBotInterventionGate,
  isEnvironmentBlockerFinding,
  isHostVerificationGate,
  isInterventionVerificationPassed,
  isRunWaitingBotIntervention,
  isRunWaitingHostVerification,
  longTaskIsolationBadge,
  parseManualMergedCommitsInput,
  resolveWorkflowDeliveryState,
  runStatusBadge,
  shortCommitHash,
  shouldRefreshOnDeliveryError,
  stageStatusVisual,
  validateDeliveryTextInput,
  validateInterventionPrepareInput,
  type WorkflowGateChoiceCompat,
  type WorkflowStageLivePatch,
} from "./workflow-view-helpers";
import { copyWorkflowText, WorkflowDisplayTitle } from "./WorkflowDisplayTitle";
import { isCleanupAllowedForRunStatus, WorktreeStatusCard } from "./WorktreeStatusCard";
import {
  cleanupRequestSignal,
  extractCleanupConfirmation,
  useWorktreeCleanupRequest,
  type CleanupConfirmation,
} from "./worktree-cleanup";
import {
  formatWorktreeErrorMessage,
} from "./WorktreeDiffPreview";

export interface WorkflowRunDetailBodyProps {
  run: WorkflowRunState;
  liveStageByKey: Record<string, WorkflowStageLivePatch>;
  activeRoomId?: string | null;
  /** Render the full run summary card at top (used in right-pane WorkflowBoardTab; overview cards already render their own summary header). */
  showOverviewHeader?: boolean;
  /** Optional scroll target triggered from quick action buttons in WorkflowOverviewStage. */
  focusSection?: "gate" | "final_review" | null;
  focusSectionSeq?: number;
  onOpenProjectRoom?: (projectRoomId: string) => void;
  onOpenStageSubRoom: (subRoomId: string) => void;
  onRefreshRuns: () => Promise<void>;
  onWorktreesMutated?: (runId: string) => void;
  worktreeRefreshSeq?: number;
  onRoomsUpdated?: (rooms: VirtualRoom[]) => void;
  onNotice?: (message: string) => void;
}

export interface PendingCleanupConfirm extends CleanupConfirmation {
  runId: string;
}

export function canSubmitForcedCleanup(
  activeRunId: string,
  confirmation: PendingCleanupConfirm | null,
  displayed: PendingCleanupConfirm | undefined,
): boolean {
  return Boolean(confirmation?.runId === activeRunId &&
    displayed?.runId === activeRunId &&
    displayed.confirmationId === confirmation.confirmationId);
}

interface PreparedInterventionReceipt {
  runId: string;
  gateId: string;
  revision: number;
  verification: WorkflowBotInterventionVerification;
}

function createEmptyInterventionEdit(role: WorkflowInterventionRole): WorkflowInterventionEdit {
  return { role, file: "", before: "", after: "" };
}

export const WorkflowRunDetailBody: React.FC<WorkflowRunDetailBodyProps> = ({
  run,
  liveStageByKey,
  activeRoomId = null,
  showOverviewHeader = true,
  focusSection = null,
  focusSectionSeq = 0,
  onOpenProjectRoom,
  onOpenStageSubRoom,
  onRefreshRuns,
  onWorktreesMutated,
  worktreeRefreshSeq = 0,
  onRoomsUpdated,
  onNotice,
}) => {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmingStop, setConfirmingStop] = useState(false);

  const activeGate = run.activeGate;
  const activeGateId = activeGate?.gateId ?? null;
  const isHostVerification = isHostVerificationGate(activeGate);
  const isBotIntervention = isBotInterventionGate(activeGate);
  const isWaitingHostVerification = isRunWaitingHostVerification(run);
  const isWaitingBotIntervention = isRunWaitingBotIntervention(run);
  const effectiveAllowedChoices = getGateAllowedChoices(activeGate);
  const canReReview = effectiveAllowedChoices.includes("re-review");
  const autoOpenReReview = isHostVerification && canReReview;
  const hostQuota = isHostVerification ? getHostVerificationQuota(run) : null;
  const botInterventionQuota = isBotIntervention ? getBotInterventionQuota(run) : null;
  const convergenceFuse = getWorkflowConvergenceFuseInfo(run);
  const isConvergenceFuse = convergenceFuse.triggered && !activeGate?.humanOnly;
  const botSignoff = getWorkflowBotSignoff(run);
  const botInterventions = getBotInterventions(run);
  const interventionTriggers = isBotIntervention ? getGateInterventionTriggers(activeGate) : [];
  const gateRootCauseReport = getGateRootCauseReport(activeGate);
  const isAutoBotGate = Boolean(activeGate) && !activeGate?.humanOnly;
  const isCalmAutoGate =
    isAutoBotGate &&
    !(isHostVerification && hostQuota?.humanTakeover) &&
    !(isBotIntervention && botInterventionQuota?.humanTakeover);
  const latestInterventionWithDiagnosis =
    botInterventions.length > 0
      ? [...botInterventions]
          .reverse()
          .find((rec) => Boolean(rec.diagnosis?.trim() || rec.reason?.trim())) || null
      : null;
  const showPinnedRootCause =
    Boolean(activeGate) &&
    ((isBotIntervention && Boolean(botInterventionQuota?.humanTakeover)) ||
      (Boolean(activeGate?.humanOnly) && Boolean(gateRootCauseReport)));
  const pinnedRootCauseText =
    gateRootCauseReport ||
    latestInterventionWithDiagnosis?.diagnosis?.trim() ||
    latestInterventionWithDiagnosis?.reason?.trim() ||
    (activeGate?.authority?.escalationReasons?.length
      ? activeGate.authority.escalationReasons.join("；")
      : activeGate?.reason || "");

  const activeInterventionRoles = getActiveInterventionWorktreeRoles(run);
  const defaultInterventionRole: WorkflowInterventionRole =
    activeInterventionRoles[0] ?? "frontend";
  const serverGateVerification = isBotIntervention
    ? getGateInterventionVerification(run, activeGateId)
    : null;

  // Gate & finalize inline prompt states
  const [pendingGateChoice, setPendingGateChoice] = useState<WorkflowGateChoiceCompat | null>(() =>
    autoOpenReReview ? "re-review" : null,
  );
  const [reReviewReason, setReReviewReason] = useState("");
  const [gateReason, setGateReason] = useState("");
  const [interventionEdits, setInterventionEdits] = useState<WorkflowInterventionEdit[]>(() => [
    createEmptyInterventionEdit(defaultInterventionRole),
  ]);
  const [interventionTestsRaw, setInterventionTestsRaw] = useState<
    Record<WorkflowInterventionRole, string>
  >({ backend: "", frontend: "" });
  const [preparedReceipt, setPreparedReceipt] = useState<PreparedInterventionReceipt | null>(null);
  const [receiptInvalidated, setReceiptInvalidated] = useState(false);
  const [prepareNotice, setPrepareNotice] = useState<string | null>(null);

  const localPreparedVerification =
    preparedReceipt &&
    preparedReceipt.runId === run.runId &&
    preparedReceipt.gateId === activeGateId &&
    preparedReceipt.revision >= (typeof run.revision === "number" ? run.revision : 0)
      ? preparedReceipt.verification
      : null;
  const activeGateVerification = localPreparedVerification ?? serverGateVerification;
  const hasPassedInterventionReceipt =
    isBotIntervention &&
    !receiptInvalidated &&
    isInterventionVerificationPassed(activeGateVerification);
  const isInterventionVerificationRunning =
    isBotIntervention && activeGateVerification?.status === "running";
  const touchedInterventionRoles: WorkflowInterventionRole[] = (
    ["backend", "frontend"] as const
  ).filter((role) => interventionEdits.some((edit) => edit.role === role));
  const [showRequestChanges, setShowRequestChanges] = useState(false);
  const [requestChangesText, setRequestChangesText] = useState("");
  const [showMergeOptions, setShowMergeOptions] = useState(false);
  const [mergePolicy, setMergePolicy] = useState<WorkflowDeliveryPolicy>("auto_p2_then_merge");
  const [mergeInstruction, setMergeInstruction] = useState("");
  const [showManualMarkMerged, setShowManualMarkMerged] = useState(false);
  const [manualCommitsRaw, setManualCommitsRaw] = useState("");
  const [manualTargetBranch, setManualTargetBranch] = useState("");
  const [manualSummary, setManualSummary] = useState("");
  const [manualInputError, setManualInputError] = useState<string | null>(null);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [showRetryInput, setShowRetryInput] = useState(false);
  const [retryInstruction, setRetryInstruction] = useState("");
  const [worktreeSnapshot, setWorktreeSnapshot] = useState<RunWorktreesResponse | null>(null);
  const [worktreeProbeFailed, setWorktreeProbeFailed] = useState(false);
  const [deliveryNowMs, setDeliveryNowMs] = useState(() => Date.now());
  const [cleanupConfirm, setCleanupConfirm] = useState<PendingCleanupConfirm | null>(null);
  const resolvedDelivery = resolveWorkflowDeliveryState(run);
  const delivery = resolvedDelivery.delivery;
  const effectiveDeliveryStatus = resolvedDelivery.effectiveStatus;
  const isDeliveryMerging = effectiveDeliveryStatus === "merging";
  const deliveryBadge = deliveryStatusBadge(resolvedDelivery, true);
  const latestP2Findings = getLatestReviewP2Findings(run);
  const canRetryMerge = canRetryWorkflowMerge(run, deliveryNowMs);
  const mergeIdleElapsedMs = getWorkflowMergeIdleElapsedMs(run, deliveryNowMs);
  const allExistingWorktreesMergedCleanable =
    areAllExistingWorktreesMergedCleanable(worktreeSnapshot, worktreeProbeFailed);
  const { backend, frontend } = run.worktrees;
  const cleanupAllowed =
    isCleanupAllowedForRunStatus(run.status) &&
    !isDeliveryMerging &&
    (backend?.status === "active" || frontend?.status === "active");
  const cleanupTarget = JSON.stringify([
    run.runId, run.projectRoot, cleanupAllowed, backend?.path, backend?.branch, frontend?.path, frontend?.branch,
  ]);
  const cleanupRequest = useWorktreeCleanupRequest(cleanupTarget);
  useEffect(() => {
    setCleanupConfirm(null);
    setBusyAction((current) => current === "finalize:cleanup_worktrees" ? null : current);
  }, [cleanupTarget]);
  useEffect(() => {
    if (!isDeliveryMerging) return;
    setDeliveryNowMs(Date.now());
    const timer = window.setInterval(() => {
      setDeliveryNowMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [isDeliveryMerging]);
  useEffect(() => {
    if (effectiveDeliveryStatus === "merged" || effectiveDeliveryStatus === "discarded") {
      setShowManualMarkMerged(false);
      setManualInputError(null);
      setConfirmingDiscard(false);
      setShowRetryInput(false);
    }
  }, [effectiveDeliveryStatus]);
  const [worktreeRevision, setWorktreeRevision] = useState(0);
  const [expandedStageAttempts, setExpandedStageAttempts] = useState<Record<string, boolean>>({});
  const [showReviewHistory, setShowReviewHistory] = useState(false);
  const [showBotInterventions, setShowBotInterventions] = useState(() =>
    Boolean(isBotIntervention && botInterventionQuota?.humanTakeover && botInterventions.length > 0),
  );

  const gateCardRef = useRef<HTMLDivElement | null>(null);
  const reReviewTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pendingFocusReReviewRef = useRef(false);
  const finalReviewCardRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const activeRunIdRef = useRef(run.runId);
  activeRunIdRef.current = run.runId;
  const activeGateKey = `${run.runId}:${activeGateId ?? ""}`;
  const activeGateKeyRef = useRef(activeGateKey);
  activeGateKeyRef.current = activeGateKey;
  const prevGateKeyRef = useRef(activeGateKey);
  const submittingGateRef = useRef(false);
  const submittingFinalizeRef = useRef(false);
  const preserveErrorFromGateKeyRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isStillCurrentRun = useCallback(
    (requestRunId: string) => mountedRef.current && activeRunIdRef.current === requestRunId,
    [],
  );

  const isStillCurrentGate = useCallback(
    (requestRunId: string, requestGateId: string) =>
      mountedRef.current && activeGateKeyRef.current === `${requestRunId}:${requestGateId}`,
    [],
  );

  // Reset per-run transient state when switching runs (defense-in-depth even if parent omits key={run.runId})
  useEffect(() => {
    submittingGateRef.current = false;
    submittingFinalizeRef.current = false;
    preserveErrorFromGateKeyRef.current = null;
    setBusyAction(null);
    setPendingGateChoice(autoOpenReReview ? "re-review" : null);
    setReReviewReason("");
    setGateReason("");
    setInterventionEdits([createEmptyInterventionEdit(defaultInterventionRole)]);
    setInterventionTestsRaw({ backend: "", frontend: "" });
    setPreparedReceipt(null);
    setReceiptInvalidated(false);
    setPrepareNotice(null);
    setShowRequestChanges(false);
    setRequestChangesText("");
    setShowMergeOptions(false);
    setMergePolicy("auto_p2_then_merge");
    setMergeInstruction("");
    setShowManualMarkMerged(false);
    setManualCommitsRaw("");
    setManualTargetBranch("");
    setManualSummary("");
    setManualInputError(null);
    setConfirmingDiscard(false);
    setShowRetryInput(false);
    setRetryInstruction("");
    setWorktreeSnapshot(null);
    setWorktreeProbeFailed(false);
    setCleanupConfirm(null);
    setActionError(null);
    setConfirmingStop(false);
    setShowBotInterventions(
      Boolean(isBotIntervention && botInterventionQuota?.humanTakeover && botInterventions.length > 0),
    );
  }, [run.runId]);

  // Isolate gate form drafts and inflight busy state by runId + gateId
  useEffect(() => {
    if (prevGateKeyRef.current === activeGateKey) return;
    const prevKey = prevGateKeyRef.current;
    prevGateKeyRef.current = activeGateKey;
    submittingGateRef.current = false;
    setBusyAction((prev) => (prev?.startsWith("gate:") ? null : prev));
    setPendingGateChoice(autoOpenReReview ? "re-review" : null);
    setReReviewReason("");
    setGateReason("");
    setInterventionEdits([createEmptyInterventionEdit(defaultInterventionRole)]);
    setInterventionTestsRaw({ backend: "", frontend: "" });
    setPreparedReceipt(null);
    setReceiptInvalidated(false);
    setPrepareNotice(null);
    if (preserveErrorFromGateKeyRef.current === prevKey) {
      preserveErrorFromGateKeyRef.current = null;
    } else {
      setActionError(null);
    }
  }, [activeGateKey, autoOpenReReview, defaultInterventionRole]);

  // Auto-expand intervention history when an active intervention escalates to humanOnly
  useEffect(() => {
    if (isBotIntervention && botInterventionQuota?.humanTakeover && botInterventions.length > 0) {
      setShowBotInterventions(true);
    }
  }, [isBotIntervention, botInterventionQuota?.humanTakeover, botInterventions.length]);

  useEffect(() => {
    if (!focusSection || focusSectionSeq <= 0) return;
    const target =
      focusSection === "gate" ? gateCardRef.current : finalReviewCardRef.current;
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
    if (focusSection === "gate" && autoOpenReReview) {
      setPendingGateChoice("re-review");
      if (reReviewTextareaRef.current) {
        reReviewTextareaRef.current.focus();
      } else {
        pendingFocusReReviewRef.current = true;
      }
    }
  }, [focusSection, focusSectionSeq, autoOpenReReview]);

  useEffect(() => {
    if (pendingGateChoice === "re-review" && pendingFocusReReviewRef.current) {
      pendingFocusReReviewRef.current = false;
      reReviewTextareaRef.current?.focus();
    }
  }, [pendingGateChoice]);

  const copyText = useCallback(
    (text: string, label: string) => {
      void copyWorkflowText(text, label, true, onNotice);
    },
    [onNotice],
  );

  const handlePrepareInterventionReReview = useCallback(async () => {
    if (!run.activeGate || !isBotInterventionGate(run.activeGate)) return;
    if (submittingGateRef.current) return;
    const requestRunId = run.runId;
    const requestGateId = run.activeGate.gateId;
    const requestGateKey = `${requestRunId}:${requestGateId}`;
    const trimmedReason = reReviewReason.trim();

    if (!trimmedReason) {
      setPendingGateChoice("re-review");
      setActionError("请先填写根因诊断与改动说明，再执行受控替换与定向测试。");
      if (reReviewTextareaRef.current) {
        reReviewTextareaRef.current.focus();
      } else {
        pendingFocusReReviewRef.current = true;
      }
      return;
    }

    const validated = validateInterventionPrepareInput({
      edits: interventionEdits,
      testsRaw: interventionTestsRaw,
      activeRoles: activeInterventionRoles,
    });
    if (!validated.ok) {
      setActionError(validated.error);
      return;
    }

    submittingGateRef.current = true;
    preserveErrorFromGateKeyRef.current = null;
    setBusyAction("gate:re-review-prepare");
    setActionError(null);
    setPrepareNotice(null);
    try {
      const res = await api.answerWorkflowGate(requestRunId, {
        gateId: requestGateId,
        choice: "re-review",
        decidedBy: "human",
        reason: trimmedReason,
        interventionEdits: validated.edits,
        interventionTests: validated.tests,
      });
      if (!isStillCurrentGate(requestRunId, requestGateId)) return;
      if (!res.ok) {
        setPreparedReceipt(null);
        setActionError(res.message || "受控改动与定向测试准备失败");
        if (res.statusCode === 403 || res.statusCode === 404 || res.statusCode === 409) {
          preserveErrorFromGateKeyRef.current = requestGateKey;
          try {
            await onRefreshRuns();
          } catch {
            // Keep the backend error visible if refresh also fails.
          }
        }
      } else if (res.statusCode === 202) {
        const returnedRun = res.run;
        const returnedGateId = returnedRun?.activeGate?.gateId ?? null;
        const returnedVerification = returnedRun
          ? getGateInterventionVerification(returnedRun, requestGateId)
          : null;
        if (
          returnedRun &&
          returnedGateId === requestGateId &&
          isInterventionVerificationPassed(returnedVerification)
        ) {
          setPreparedReceipt({
            runId: requestRunId,
            gateId: requestGateId,
            revision:
              typeof returnedRun.revision === "number" ? returnedRun.revision : run.revision ?? 0,
            verification: returnedVerification,
          });
          setReceiptInvalidated(false);
          setPrepareNotice(
            res.message || "定向测试已通过（202），请核对回执后点击「确认直接复审」提交。",
          );
          onNotice?.(res.message);
        } else {
          setPreparedReceipt(null);
          setActionError(
            returnedGateId && returnedGateId !== requestGateId
              ? `当前关口已切换为 ${returnedGateId}，已忽略旧关口准备回执，请刷新后核对。`
              : "服务端返回 202 但未包含当前关口已通过的定向测试回执，请刷新状态后核对。",
          );
          preserveErrorFromGateKeyRef.current = requestGateKey;
        }
        try {
          await onRefreshRuns();
        } catch {
          // Keep the prepared receipt / status visible if refresh fails.
        }
      } else {
        setPreparedReceipt(null);
        setActionError(
          res.message || "直接复审准备未返回 202 验证回执，请刷新当前关口状态后核对。",
        );
        preserveErrorFromGateKeyRef.current = requestGateKey;
        try {
          await onRefreshRuns();
        } catch {
          // Keep the error visible if refresh fails.
        }
      }
    } catch (err) {
      if (!isStillCurrentGate(requestRunId, requestGateId)) return;
      setPreparedReceipt(null);
      setActionError(err instanceof Error ? err.message : String(err));
      const status =
        err && typeof err === "object" && "status" in err
          ? Number((err as { status?: unknown }).status)
          : undefined;
      if (status === 403 || status === 404 || status === 409) {
        preserveErrorFromGateKeyRef.current = requestGateKey;
        try {
          await onRefreshRuns();
        } catch {
          // Keep the backend error visible if refresh also fails.
        }
      }
    } finally {
      if (isStillCurrentGate(requestRunId, requestGateId)) {
        submittingGateRef.current = false;
        setBusyAction(null);
      }
    }
  }, [
    run,
    reReviewReason,
    interventionEdits,
    interventionTestsRaw,
    activeInterventionRoles,
    isStillCurrentGate,
    onNotice,
    onRefreshRuns,
  ]);

  const handleGateSubmit = useCallback(
    async (
      choice: WorkflowGateChoiceCompat,
      reason?: string,
      switchModel?: WorkflowModelCandidate,
    ) => {
      if (!run.activeGate) return;
      if (submittingGateRef.current) return;
      const requestRunId = run.runId;
      const requestGateId = run.activeGate.gateId;
      const requestGateKey = `${requestRunId}:${requestGateId}`;
      const trimmedReason = (reason || "").trim();
      const interventionGate = isBotInterventionGate(run.activeGate);
      const hostGate = isHostVerificationGate(run.activeGate);
      const allowedNow = getGateAllowedChoices(run.activeGate);

      if (choice === "re-review") {
        if (!allowedNow.includes("re-review")) {
          setActionError("当前关口不支持直接复审。");
          return;
        }
        if (!trimmedReason) {
          setPendingGateChoice("re-review");
          setActionError(
            interventionGate
              ? "请填写根因诊断与改动说明后再提交直接复审。"
              : hostGate
                ? "请填写宿主机验证回执路径与摘要后再提交直接复审。"
                : "请填写变更核对说明或复审重点后再提交直接复审。",
          );
          if (reReviewTextareaRef.current) {
            reReviewTextareaRef.current.focus();
          } else {
            pendingFocusReReviewRef.current = true;
          }
          return;
        }
        if (interventionGate && !hasPassedInterventionReceipt) {
          setPendingGateChoice("re-review");
          setActionError(
            "直接复审需要当前关口已通过的受控替换与定向测试回执（202），禁止仅凭文字绕过验证；请先准备改动与测试，或改选定向返修。",
          );
          return;
        }
      }

      if (
        (choice === "instruct-backend" ||
          choice === "instruct-frontend" ||
          choice === "instruct-contract" ||
          ((choice === "fix-all" || choice === "summarize") && interventionGate)) &&
        !trimmedReason
      ) {
        setPendingGateChoice(choice);
        return;
      }

      submittingGateRef.current = true;
      preserveErrorFromGateKeyRef.current = null;
      setBusyAction(`gate:${choice}`);
      setActionError(null);
      try {
        const res = await api.answerWorkflowGate(requestRunId, {
          gateId: requestGateId,
          choice,
          decidedBy: "human",
          reason: trimmedReason || undefined,
          ...(switchModel ? { switchModel } : {}),
        });
        if (!isStillCurrentGate(requestRunId, requestGateId)) return;
        if (!res.ok) {
          if (interventionGate && choice === "re-review" && res.statusCode === 409) {
            setPreparedReceipt(null);
            setReceiptInvalidated(true);
            setPrepareNotice(null);
          }
          setActionError(res.message || "关口提交失败");
          if (res.statusCode === 403 || res.statusCode === 404 || res.statusCode === 409) {
            preserveErrorFromGateKeyRef.current = requestGateKey;
            try {
              await onRefreshRuns();
            } catch {
              // Keep the backend error visible if refresh also fails.
            }
          }
        } else if (interventionGate && choice === "re-review" && res.statusCode === 202) {
          setPrepareNotice(res.message || "定向测试已通过（202），请再次确认直接复审。");
          await onRefreshRuns();
        } else {
          setPendingGateChoice(null);
          setGateReason("");
          setReReviewReason("");
          setPreparedReceipt(null);
          setReceiptInvalidated(false);
          setPrepareNotice(null);
          onNotice?.(res.message);
          await onRefreshRuns();
        }
      } catch (err) {
        if (!isStillCurrentGate(requestRunId, requestGateId)) return;
        setActionError(err instanceof Error ? err.message : String(err));
        const status =
          err && typeof err === "object" && "status" in err
            ? Number((err as { status?: unknown }).status)
            : undefined;
        if (interventionGate && choice === "re-review" && status === 409) {
          setPreparedReceipt(null);
          setReceiptInvalidated(true);
          setPrepareNotice(null);
        }
        if (status === 403 || status === 404 || status === 409) {
          preserveErrorFromGateKeyRef.current = requestGateKey;
          try {
            await onRefreshRuns();
          } catch {
            // Keep the backend error visible if refresh also fails.
          }
        }
      } finally {
        if (isStillCurrentGate(requestRunId, requestGateId)) {
          submittingGateRef.current = false;
          setBusyAction(null);
        }
      }
    },
    [run, hasPassedInterventionReceipt, isStillCurrentGate, onNotice, onRefreshRuns],
  );

  const handlePauseRun = useCallback(async () => {
    const requestRunId = run.runId;
    setBusyAction("pause");
    setActionError(null);
    setConfirmingStop(false);
    try {
      const res = await api.pauseWorkflowRun(requestRunId, "paused_by_user");
      if (!isStillCurrentRun(requestRunId)) return;
      if (!res.ok) {
        setActionError(res.message || "暂停工作流失败");
      } else {
        onNotice?.(res.message || `已暂停工作流 ${requestRunId}`);
        await onRefreshRuns();
      }
    } catch (err) {
      if (!isStillCurrentRun(requestRunId)) return;
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isStillCurrentRun(requestRunId)) {
        setBusyAction(null);
      }
    }
  }, [run.runId, isStillCurrentRun, onNotice, onRefreshRuns]);

  const handleStopRun = useCallback(async () => {
    const requestRunId = run.runId;
    setBusyAction("stop");
    setActionError(null);
    try {
      const res = await api.stopWorkflowRun(requestRunId, "由主人在工作流面板手动停止");
      if (res.rooms) onRoomsUpdated?.(res.rooms);
      if (!isStillCurrentRun(requestRunId)) return;
      setConfirmingStop(false);
      onNotice?.(res.message);
      await onRefreshRuns();
    } catch (err) {
      if (!isStillCurrentRun(requestRunId)) return;
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isStillCurrentRun(requestRunId)) {
        setBusyAction(null);
      }
    }
  }, [run.runId, isStillCurrentRun, onRoomsUpdated, onNotice, onRefreshRuns]);

  const handleResumeRun = useCallback(async () => {
    const requestRunId = run.runId;
    setBusyAction("resume");
    setActionError(null);
    setConfirmingStop(false);
    try {
      const res = await api.resumeWorkflowRun(requestRunId);
      if (!isStillCurrentRun(requestRunId)) return;
      onNotice?.(res.message);
      await onRefreshRuns();
    } catch (err) {
      if (!isStillCurrentRun(requestRunId)) return;
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isStillCurrentRun(requestRunId)) {
        setBusyAction(null);
      }
    }
  }, [run.runId, isStillCurrentRun, onNotice, onRefreshRuns]);

  const handleFinalize = useCallback(
    async (
      action: WorkflowFinalizeAction,
      opts?: {
        instruction?: string;
        confirmation?: PendingCleanupConfirm;
        policy?: WorkflowDeliveryPolicy;
        mergeInstruction?: string;
        mergedCommits?: string[];
        targetBranch?: string;
        summary?: string;
      },
    ) => {
      const requestRunId = run.runId;
      const isCleanup = action === "cleanup_worktrees";
      if (isCleanup && (!cleanupAllowed || (opts?.confirmation &&
          !canSubmitForcedCleanup(requestRunId, cleanupConfirm, opts.confirmation)))) return;
      if (!isCleanup && submittingFinalizeRef.current) return;

      let payload: WorkflowFinalizePayload;
      switch (action) {
        case "mark_done":
          payload = { action: "mark_done" };
          break;
        case "request_changes":
          payload = { action: "request_changes", instruction: (opts?.instruction || "").trim() };
          break;
        case "cleanup_worktrees":
          payload = {
            action: "cleanup_worktrees",
            force: Boolean(opts?.confirmation),
            ...(opts?.confirmation ? { confirmationId: opts.confirmation.confirmationId } : {}),
          };
          break;
        case "approve_and_merge": {
          const checkedNote = validateDeliveryTextInput(
            opts?.mergeInstruction || "",
            "合入附言",
            MAX_DELIVERY_TEXT_LENGTH,
          );
          if (!checkedNote.ok) {
            setActionError(checkedNote.error);
            return;
          }
          payload = {
            action: "approve_and_merge",
            policy: opts?.policy || "auto_p2_then_merge",
            ...(checkedNote.value ? { mergeInstruction: checkedNote.value } : {}),
          };
          break;
        }
        case "retry_merge": {
          const checkedNote = validateDeliveryTextInput(
            opts?.mergeInstruction || "",
            "重试合入指示",
            MAX_DELIVERY_TEXT_LENGTH,
          );
          if (!checkedNote.ok) {
            setActionError(checkedNote.error);
            return;
          }
          payload = {
            action: "retry_merge",
            ...(checkedNote.value ? { mergeInstruction: checkedNote.value } : {}),
          };
          break;
        }
        case "mark_merged": {
          const checkedBranch = validateDeliveryTextInput(
            opts?.targetBranch || "",
            "目标分支",
            MAX_DELIVERY_BRANCH_LENGTH,
          );
          if (!checkedBranch.ok) {
            setManualInputError(checkedBranch.error);
            return;
          }
          const checkedSummary = validateDeliveryTextInput(
            opts?.summary || "",
            "合入说明",
            MAX_DELIVERY_TEXT_LENGTH,
          );
          if (!checkedSummary.ok) {
            setManualInputError(checkedSummary.error);
            return;
          }
          payload = {
            action: "mark_merged",
            ...(opts?.mergedCommits && opts.mergedCommits.length > 0
              ? { mergedCommits: opts.mergedCommits }
              : {}),
            ...(checkedBranch.value ? { targetBranch: checkedBranch.value } : {}),
            ...(checkedSummary.value ? { summary: checkedSummary.value } : {}),
          };
          break;
        }
        case "mark_discarded":
          payload = { action: "mark_discarded" };
          break;
      }

      const request = isCleanup ? cleanupRequest.begin() : null;
      if (isCleanup && !request) return;
      if (!isCleanup) submittingFinalizeRef.current = true;
      const isCurrent = () => isStillCurrentRun(requestRunId) &&
        (!request || cleanupRequest.isCurrent(request));
      const refreshWorktrees = () => {
        setWorktreeRevision((rev) => rev + 1);
        onWorktreesMutated?.(requestRunId);
      };
      if (isCleanup) setCleanupConfirm(null);
      setBusyAction(`finalize:${action}`);
      setActionError(null);
      setManualInputError(null);

      try {
        const res = await api.finalizeWorkflowRun(
          requestRunId,
          payload,
          request ? { signal: cleanupRequestSignal(request) } : undefined,
        );
        if (!isCurrent()) return;
        if (res.rooms) onRoomsUpdated?.(res.rooms);
        if (!res.ok) {
          setActionError(formatDeliveryActionErrorMessage(res, true));
          if (shouldRefreshOnDeliveryError(res.statusCode, extractErrorCode(res))) {
            await onRefreshRuns();
          }
          return;
        }
        setCleanupConfirm(null);
        setShowRequestChanges(false);
        setRequestChangesText("");
        if (action === "approve_and_merge") {
          setShowMergeOptions(false);
          setMergeInstruction("");
          setConfirmingDiscard(false);
          setShowManualMarkMerged(false);
        } else if (action === "retry_merge") {
          setShowRetryInput(false);
          setRetryInstruction("");
        } else if (action === "mark_merged") {
          setShowManualMarkMerged(false);
          setManualCommitsRaw("");
          setManualTargetBranch("");
          setManualSummary("");
          setManualInputError(null);
        } else if (action === "mark_discarded") {
          setConfirmingDiscard(false);
        }
        onNotice?.(res.message);
        if (isCleanup) refreshWorktrees();
        await onRefreshRuns();
      } catch (err) {
        if (!isCurrent()) return;
        const errRooms = extractErrorRooms(err);
        if (errRooms) onRoomsUpdated?.(errRooms);
        const httpStatus = extractErrorHttpStatus(err);
        const errCode = extractErrorCode(err);
        const confirmation = isCleanup ? extractCleanupConfirmation(err) : null;
        if (confirmation) {
          setCleanupConfirm({ runId: requestRunId, ...confirmation });
        } else if (isCleanup) {
          setActionError(formatWorktreeErrorMessage(err, true));
          refreshWorktrees();
          await onRefreshRuns();
        } else {
          setActionError(formatDeliveryActionErrorMessage(err, true));
          if (shouldRefreshOnDeliveryError(httpStatus, errCode)) {
            await onRefreshRuns();
          }
        }
      } finally {
        if (!isCleanup) submittingFinalizeRef.current = false;
        if ((!request || cleanupRequest.finish(request)) && isStillCurrentRun(requestRunId)) {
          setBusyAction(null);
        }
      }
    },
    [
      run.runId, cleanupAllowed, cleanupConfirm, cleanupRequest, isStillCurrentRun,
      onRoomsUpdated, onNotice, onWorktreesMutated, onRefreshRuns,
    ],
  );

  const handleWorktreeSnapshotChange = useCallback(
    (snapshot: RunWorktreesResponse | null, probeFailed: boolean) => {
      setWorktreeSnapshot(snapshot);
      setWorktreeProbeFailed(probeFailed);
    },
    [],
  );

  const handleSubmitManualMarkMerged = useCallback(() => {
    const parsed = parseManualMergedCommitsInput(manualCommitsRaw);
    if (!parsed.ok) {
      setManualInputError(parsed.error);
      return;
    }
    const checkedBranch = validateDeliveryTextInput(
      manualTargetBranch,
      "目标分支",
      MAX_DELIVERY_BRANCH_LENGTH,
    );
    if (!checkedBranch.ok) {
      setManualInputError(checkedBranch.error);
      return;
    }
    const checkedSummary = validateDeliveryTextInput(
      manualSummary,
      "合入说明",
      MAX_DELIVERY_TEXT_LENGTH,
    );
    if (!checkedSummary.ok) {
      setManualInputError(checkedSummary.error);
      return;
    }
    setManualInputError(null);
    void handleFinalize("mark_merged", {
      mergedCommits: parsed.commits,
      targetBranch: checkedBranch.value || undefined,
      summary: checkedSummary.value || undefined,
    });
  }, [handleFinalize, manualCommitsRaw, manualSummary, manualTargetBranch]);

  const { latestReview, p0Count, p1Count, p2Count } = getLatestReviewCounts(run);

  const worktreeEntries: Array<{ role: "backend" | "frontend"; label: string; info: NonNullable<WorkflowRunState["worktrees"]["backend"]> }> = [];
  if (run.worktrees.backend) {
    worktreeEntries.push({ role: "backend", label: "后端", info: run.worktrees.backend });
  }
  if (run.worktrees.frontend) {
    worktreeEntries.push({ role: "frontend", label: "前端", info: run.worktrees.frontend });
  }

  const renderDeliveryContextSummary = () => (
    <div className="space-y-2">
      {/* Worktree paths & branches */}
      <div
        data-testid="delivery-worktree-summary"
        className="space-y-1 rounded-lg border border-slate-200/90 bg-white/90 p-2 text-[11px] text-slate-700"
      >
        <div className="flex items-center gap-1.5 font-medium text-slate-800">
          <GitBranch className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
          <span>隔离 worktree 路径与分支</span>
        </div>
        {worktreeEntries.length === 0 ? (
          <div className="text-[10.5px] text-slate-500">
            本次运行无独立 worktree 记录（或未启用 worktree 隔离）。
          </div>
        ) : (
          <div className="space-y-1">
            {worktreeEntries.map(({ role, label, info }) => (
              <div
                key={role}
                data-testid={`delivery-worktree-${role}`}
                className="flex flex-wrap items-center justify-between gap-1.5 rounded border border-slate-100 bg-slate-50/80 px-2 py-1 text-[10.5px]"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded bg-slate-200/80 px-1 py-0.2 font-medium text-slate-700">
                      {label}
                    </span>
                    <span
                      className={`rounded px-1 py-0.2 text-[10px] font-medium ${
                        info.status === "active"
                          ? "bg-amber-100 text-amber-800"
                          : info.status === "cleaned"
                            ? "bg-emerald-100 text-emerald-700"
                            : "bg-slate-100 text-slate-600"
                      }`}
                    >
                      {info.status}
                    </span>
                    {info.branch && (
                      <span className="truncate font-mono text-[10px] text-slate-600">
                        {info.branch}
                      </span>
                    )}
                  </div>
                  {info.path && (
                    <div className="break-all font-mono text-[10px] text-slate-500">
                      {info.path}
                    </div>
                  )}
                </div>
                {info.path && (
                  <button
                    type="button"
                    onClick={() => copyText(info.path, `${label} worktree 路径`)}
                    className="inline-flex shrink-0 items-center gap-0.5 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] text-slate-600 hover:bg-slate-50"
                  >
                    <Copy className="h-2.5 w-2.5" aria-hidden="true" />
                    复制路径
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Overlapping files warning */}
      {run.finalReview.overlappingFiles.length > 0 && (
        <div
          data-testid="delivery-overlapping-files"
          className="rounded-lg border border-red-200 bg-red-50 p-2 text-[11px] text-red-800"
        >
          <div className="font-semibold">
            前后端存在 {run.finalReview.overlappingFiles.length} 个重叠文件：
          </div>
          <div className="mt-1 break-all font-mono text-[10px]">
            {run.finalReview.overlappingFiles.join(", ")}
          </div>
        </div>
      )}

      {/* Latest-round P2 findings list */}
      {latestP2Findings.length > 0 ? (
        <div
          data-testid="delivery-p2-findings"
          className="space-y-1.5 rounded-lg border border-slate-200/90 bg-white/90 p-2 text-[11px] text-slate-700"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-slate-800">
              最新一轮遗留 P2 清单（{latestP2Findings.length} 项）
            </span>
            <span className="text-[10px] text-slate-500">
              授权后由 Bot 自主评估低风险修补或延后
            </span>
          </div>
          <div className="max-h-36 space-y-1.5 overflow-y-auto">
            {latestP2Findings.map((finding, idx) => (
              <div
                key={`p2-${idx}-${finding.location}`}
                className="rounded border border-slate-100 bg-slate-50/80 px-2 py-1 text-[10.5px]"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="rounded bg-slate-200 px-1 py-0.2 font-mono text-[10px] font-semibold text-slate-700">
                    P2/{finding.owner}
                  </span>
                  <span className="break-all font-mono text-[10px] text-slate-500">
                    {finding.location}
                  </span>
                </div>
                <div className="mt-0.5 text-slate-700">{finding.problem}</div>
                {finding.suggestion && (
                  <div className="mt-0.5 text-[10px] text-slate-500">
                    建议：{finding.suggestion}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      ) : (
        run.reviews.length > 0 && (
          <div
            data-testid="delivery-p2-empty"
            className="rounded-lg border border-slate-200/80 bg-white/80 px-2.5 py-1.5 text-[10.5px] text-slate-500"
          >
            最新一轮审阅无遗留 P2 问题。
          </div>
        )
      )}
    </div>
  );

  const renderMergedCleanableHint = () => {
    if (effectiveDeliveryStatus !== "unmerged" || !allExistingWorktreesMergedCleanable) {
      return null;
    }
    return (
      <div
        data-testid="delivery-merged-cleanable-hint"
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50/80 px-2.5 py-2 text-[11px] text-emerald-900"
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" aria-hidden="true" />
          <span>
            Git 体检显示现有 worktree 改动均已在目标分支中（merged_cleanable），请人工核对后可一键标记已手动合入。
          </span>
        </div>
        <button
          type="button"
          disabled={busyAction !== null || isDeliveryMerging}
          onClick={() => {
            setShowManualMarkMerged(true);
            setConfirmingDiscard(false);
          }}
          className="shrink-0 rounded border border-emerald-300 bg-white px-2 py-0.5 text-[10.5px] font-medium text-emerald-800 hover:bg-emerald-50 disabled:opacity-50"
        >
          去标记已合入
        </button>
      </div>
    );
  };

  const renderMergeOptionsPanel = () => (
    <div className="space-y-1.5 rounded-lg border border-slate-200/90 bg-white/90 p-2">
      <button
        type="button"
        data-testid="toggle-merge-options"
        aria-expanded={showMergeOptions}
        onClick={() => setShowMergeOptions((v) => !v)}
        className="flex w-full items-center justify-between text-[11px] font-medium text-slate-700 hover:text-slate-900"
      >
        <span>
          补充合入嘱咐与 P2 策略（可选
          {mergePolicy === "merge_only" ? " · 仅合入不修 P2" : ""}
          {mergeInstruction.trim() ? " · 已填附言" : ""}）
        </span>
        {showMergeOptions ? (
          <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
        )}
      </button>
      {showMergeOptions && (
        <div className="space-y-2 pt-1">
          <div className="space-y-1">
            <label
              htmlFor={`merge-policy-${run.runId}`}
              className="block text-[10.5px] font-medium text-slate-700"
            >
              遗留 P2 处置策略：
            </label>
            <select
              id={`merge-policy-${run.runId}`}
              data-testid="merge-policy-select"
              value={mergePolicy}
              disabled={busyAction !== null || isDeliveryMerging}
              onChange={(e) => setMergePolicy(e.target.value as WorkflowDeliveryPolicy)}
              className="w-full rounded border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-800 outline-none focus:border-emerald-400"
            >
              <option value="auto_p2_then_merge">
                Bot 自主评估低风险 P2 修补并验证后本地合入（推荐）
              </option>
              <option value="merge_only">不修补 P2，直接合入当前过审改动</option>
            </select>
          </div>
          <div className="space-y-1">
            <label
              htmlFor={`merge-instruction-${run.runId}`}
              className="block text-[10.5px] font-medium text-slate-700"
            >
              补充合入嘱咐（可选）：
            </label>
            <textarea
              id={`merge-instruction-${run.runId}`}
              data-testid="merge-instruction-input"
              rows={2}
              maxLength={MAX_DELIVERY_TEXT_LENGTH}
              value={mergeInstruction}
              disabled={busyAction !== null || isDeliveryMerging}
              onChange={(e) => setMergeInstruction(e.target.value)}
              placeholder="例如：第 2 条 P2 延后处理，其余验证通过后本地提交..."
              className="w-full rounded border border-slate-200 px-2 py-1 text-xs outline-none focus:border-emerald-400"
            />
          </div>
        </div>
      )}
    </div>
  );

  const renderManualMarkMergedForm = () => {
    if (!showManualMarkMerged) return null;
    return (
      <div
        data-testid="manual-mark-merged-form"
        className="space-y-2 rounded-lg border border-emerald-200 bg-white p-2.5 text-[11px]"
      >
        <div className="font-semibold text-slate-800">人工标记已合入</div>
        <div className="space-y-1">
          <label
            htmlFor={`manual-commits-${run.runId}`}
            className="block text-[10.5px] text-slate-700"
          >
            提交哈希（可选，逗号或空格分隔；留空将标记为未提供哈希）：
          </label>
          <input
            id={`manual-commits-${run.runId}`}
            data-testid="manual-commits-input"
            type="text"
            value={manualCommitsRaw}
            disabled={busyAction !== null}
            onChange={(e) => {
              setManualCommitsRaw(e.target.value);
              setManualInputError(null);
            }}
            placeholder="例如：55d91d4, c347194（可留空）"
            className="w-full rounded border border-slate-200 px-2 py-1 font-mono text-xs outline-none focus:border-emerald-400"
          />
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="space-y-1">
            <label
              htmlFor={`manual-branch-${run.runId}`}
              className="block text-[10.5px] text-slate-700"
            >
              目标分支（可选，留空不虚构分支）：
            </label>
            <input
              id={`manual-branch-${run.runId}`}
              data-testid="manual-branch-input"
              type="text"
              maxLength={MAX_DELIVERY_BRANCH_LENGTH}
              value={manualTargetBranch}
              disabled={busyAction !== null}
              onChange={(e) => {
                setManualTargetBranch(e.target.value);
                setManualInputError(null);
              }}
              placeholder="例如：main（可留空）"
              className="w-full rounded border border-slate-200 px-2 py-1 font-mono text-xs outline-none focus:border-emerald-400"
            />
          </div>
          <div className="space-y-1">
            <label
              htmlFor={`manual-summary-${run.runId}`}
              className="block text-[10.5px] text-slate-700"
            >
              合入说明（可选）：
            </label>
            <input
              id={`manual-summary-${run.runId}`}
              data-testid="manual-summary-input"
              type="text"
              maxLength={MAX_DELIVERY_TEXT_LENGTH}
              value={manualSummary}
              disabled={busyAction !== null}
              onChange={(e) => {
                setManualSummary(e.target.value);
                setManualInputError(null);
              }}
              placeholder="例如：已在本地终端合入并验证"
              className="w-full rounded border border-slate-200 px-2 py-1 text-xs outline-none focus:border-emerald-400"
            />
          </div>
        </div>
        {manualInputError && (
          <div
            role="alert"
            data-testid="manual-mark-merged-error"
            className="rounded border border-rose-200 bg-rose-50 px-2 py-1 text-[10.5px] text-rose-700"
          >
            {manualInputError}
          </div>
        )}
        <div className="flex justify-end gap-1.5">
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => {
              setShowManualMarkMerged(false);
              setManualInputError(null);
            }}
            className="rounded border border-slate-200 px-2 py-0.5 text-[11px] text-slate-600 hover:bg-slate-50"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="btn-confirm-manual-merged"
            disabled={busyAction !== null || isDeliveryMerging}
            onClick={handleSubmitManualMarkMerged}
            className="inline-flex items-center gap-1 rounded bg-emerald-600 px-2.5 py-0.5 text-[11px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
          >
            {busyAction === "finalize:mark_merged" && <Loader2 className="h-3 w-3 animate-spin" />}
            确认标记已合入
          </button>
        </div>
      </div>
    );
  };

  const renderDiscardConfirmation = () => {
    if (!confirmingDiscard) return null;
    return (
      <div
        data-testid="delivery-discard-confirm"
        className="space-y-1.5 rounded-lg border border-slate-300 bg-slate-50 p-2.5 text-[11px] text-slate-700"
      >
        <div className="font-medium text-slate-800">
          确认标记为「已归档不合入」？
        </div>
        <div className="text-[10.5px] text-slate-600">
          将结束总审并明确标记为不再合入，不会自动删除本地 worktree（如需清理请另行点击清理按钮）。
        </div>
        <div className="flex justify-end gap-1.5">
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => setConfirmingDiscard(false)}
            className="rounded border border-slate-200 bg-white px-2 py-0.5 text-[11px] text-slate-600 hover:bg-slate-100"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="btn-confirm-discard"
            disabled={busyAction !== null || isDeliveryMerging}
            onClick={() => void handleFinalize("mark_discarded")}
            className="inline-flex items-center gap-1 rounded bg-slate-700 px-2.5 py-0.5 text-[11px] font-medium text-white hover:bg-slate-800 disabled:opacity-50"
          >
            {busyAction === "finalize:mark_discarded" && (
              <Loader2 className="h-3 w-3 animate-spin" />
            )}
            确认放弃合入
          </button>
        </div>
      </div>
    );
  };

  const renderRetryMergeForm = () => {
    if (!showRetryInput) return null;
    return (
      <div
        data-testid="retry-merge-form"
        className="space-y-1.5 rounded-lg border border-sky-200 bg-white p-2.5 text-[11px]"
      >
        <label
          htmlFor={`retry-merge-instruction-${run.runId}`}
          className="block font-medium text-slate-800"
        >
          补充重试合入指示（可选）：
        </label>
        <textarea
          id={`retry-merge-instruction-${run.runId}`}
          data-testid="retry-merge-input"
          rows={2}
          maxLength={MAX_DELIVERY_TEXT_LENGTH}
          value={retryInstruction}
          disabled={busyAction !== null}
          onChange={(e) => setRetryInstruction(e.target.value)}
          placeholder="例如：已手动解决冲突，请直接复验并本地提交..."
          className="w-full rounded border border-slate-200 px-2 py-1 text-xs outline-none focus:border-sky-400"
        />
        <div className="flex justify-end gap-1.5">
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => setShowRetryInput(false)}
            className="rounded border border-slate-200 px-2 py-0.5 text-[11px] text-slate-600 hover:bg-slate-50"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="btn-confirm-retry-merge"
            disabled={busyAction !== null || !canRetryMerge}
            onClick={() =>
              void handleFinalize("retry_merge", {
                mergeInstruction: retryInstruction,
              })
            }
            className="inline-flex items-center gap-1 rounded bg-sky-600 px-2.5 py-0.5 text-[11px] font-medium text-white hover:bg-sky-700 disabled:opacity-50"
          >
            {busyAction === "finalize:retry_merge" && <Loader2 className="h-3 w-3 animate-spin" />}
            确认重新唤醒 Bot 合入
          </button>
        </div>
      </div>
    );
  };

  const renderStageCard = (stageId: WorkflowStageId) => {
    const st = run.stages[stageId];
    const meta = STAGE_META[stageId];
    const vis = stageStatusVisual(st.status, st.queueReason);
    const live = liveStageByKey[`${run.runId}:${stageId}`];
    const subRoomId = st.activeSubRoomId;
    const hasSubRoom = Boolean(subRoomId);
    const isViewingThisStage = Boolean(activeRoomId && subRoomId && activeRoomId === subRoomId);
    const attemptsExpanded = Boolean(expandedStageAttempts[stageId]);
    const latestAttempt = st.attempts[st.attempts.length - 1] || null;
    const attemptDurationMs =
      latestAttempt && latestAttempt.startedAt && latestAttempt.completedAt
        ? Math.max(0, Date.parse(latestAttempt.completedAt) - Date.parse(latestAttempt.startedAt))
        : undefined;
    const activeModelLabel = latestAttempt
      ? `${latestAttempt.mode}/${latestAttempt.model || "default"}${latestAttempt.effort ? ` (${latestAttempt.effort})` : ""}`
      : null;
    const stageSkills = run.resolvedSkills?.[stageId];
    const reqSkills = stageSkills?.required || [];
    const availSkills = stageSkills?.available || [];

    return (
      <div
        key={stageId}
        className={`rounded-xl border p-3 transition-colors ${
          isViewingThisStage
            ? "border-emerald-400 bg-emerald-50/40"
            : "border-slate-200 bg-white hover:border-slate-300"
        }`}
      >
        <div className="flex items-start justify-between gap-2">
          <button
            type="button"
            disabled={!hasSubRoom}
            onClick={() => subRoomId && onOpenStageSubRoom(subRoomId)}
            className={`group flex flex-1 items-start gap-2 text-left ${
              hasSubRoom ? "cursor-pointer" : "cursor-default"
            }`}
          >
            <div className="mt-0.5 shrink-0">{vis.icon}</div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="text-[13px] font-semibold text-slate-800">{meta.label}</span>
                <span className={`rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${vis.badgeClass}`}>
                  {vis.label}
                </span>
                {hasSubRoom && (
                  <ExternalLink className="h-3 w-3 text-slate-400 opacity-0 transition-opacity group-hover:opacity-100" />
                )}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500">{meta.shortDesc}</div>
            </div>
          </button>
          <span className="shrink-0 text-[10px] tabular-nums text-slate-400">
            {formatDurationMs(attemptDurationMs)}
          </span>
        </div>

        {(activeModelLabel ||
          st.queueReason ||
          live?.activeStepTitle ||
          reqSkills.length > 0 ||
          availSkills.length > 0) && (
          <div className="mt-2 space-y-1 text-[11px]">
            {activeModelLabel && (
              <div className="truncate font-mono text-[10px] text-slate-500">
                模型：{activeModelLabel}
              </div>
            )}
            {(reqSkills.length > 0 || availSkills.length > 0) && (
              <div className="flex flex-wrap items-center gap-1 text-[10px]">
                {reqSkills.map((sk) => (
                  <span
                    key={`req-${sk.name}`}
                    className="rounded bg-indigo-50 px-1.5 py-0.5 font-mono text-indigo-700"
                    title={`必读技能：${sk.path}`}
                  >
                    必读:{sk.name}
                  </span>
                ))}
                {availSkills.map((sk) => (
                  <span
                    key={`avail-${sk.name}`}
                    className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-slate-600"
                    title={`可选技能：${sk.path}`}
                  >
                    可选:{sk.name}
                  </span>
                ))}
              </div>
            )}
            {st.queueReason && (
              <div className="rounded-md bg-amber-50 px-2 py-1 text-[10px] text-amber-800">
                {st.queueReason}
              </div>
            )}
            {st.status === "running" && !st.queueReason && live?.activeStepTitle && (
              <div className="truncate rounded-md bg-sky-50 px-2 py-1 text-[10px] text-sky-700">
                {live.activeStepTitle}
              </div>
            )}
          </div>
        )}

        {latestAttempt?.error && st.status === "failed" && (
          <div className="mt-2 rounded-md bg-red-50 px-2 py-1 text-[10px] text-red-700">
            {latestAttempt.error}
          </div>
        )}

        {st.attempts.length > 1 && (
          <div className="mt-2 border-t border-slate-100 pt-1.5">
            <button
              type="button"
              onClick={() =>
                setExpandedStageAttempts((prev) => ({ ...prev, [stageId]: !prev[stageId] }))
              }
              className="flex items-center gap-1 text-[10px] font-medium text-slate-500 hover:text-slate-700"
            >
              {attemptsExpanded ? (
                <ChevronDown className="h-3 w-3" />
              ) : (
                <ChevronRight className="h-3 w-3" />
              )}
              共 {st.attempts.length} 次尝试（含接替子房）
            </button>
            {attemptsExpanded && (
              <div className="mt-1 space-y-1">
                {st.attempts.map((att) => (
                  <button
                    key={`${stageId}-att-${att.attempt}`}
                    type="button"
                    onClick={() => onOpenStageSubRoom(att.subRoomId)}
                    className="flex w-full items-center justify-between rounded bg-slate-50 px-2 py-1 text-left text-[10px] text-slate-600 hover:bg-slate-100"
                  >
                    <span className="truncate">
                      #{att.attempt} · {att.mode}/{att.model || "default"} ({att.outcome})
                    </span>
                    <ExternalLink className="h-2.5 w-2.5 shrink-0 text-slate-400" />
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-3">
      {actionError && (
        <div
          role="alert"
          className="flex items-start justify-between gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
        >
          <span className="min-w-0 flex-1 break-words">{actionError}</span>
          <button
            type="button"
            aria-label="关闭错误提示"
            onClick={() => setActionError(null)}
            className="shrink-0 rounded p-0.5 text-red-500 hover:bg-red-100 hover:text-red-700"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Run Overview Header (full in right pane, compact worktree/meta strip in overview stage) */}
      {showOverviewHeader ? (
        <div className="space-y-2 rounded-xl border border-slate-200 bg-white p-3">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <WorkflowDisplayTitle
                run={run}
                size="detail"
                expanded
                onNotice={onNotice}
                badges={
                  <>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${runStatusBadge(run.status, run.activeGate).className}`}
                    >
                      {runStatusBadge(run.status, run.activeGate).label}
                    </span>
                    <span
                      data-testid="detail-header-delivery-badge"
                      data-delivery-status={effectiveDeliveryStatus}
                      title={deliveryBadge.title}
                      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${deliveryBadge.className}`}
                    >
                      {deliveryBadge.icon}
                      <span>{deliveryBadge.label}</span>
                    </span>
                    {isWaitingHostVerification && !isConvergenceFuse && (
                      <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-medium text-indigo-700">
                        待宿主验证
                      </span>
                    )}
                    {isWaitingBotIntervention && botInterventionQuota && !isConvergenceFuse && (
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                          botInterventionQuota.humanTakeover
                            ? "border-rose-200 bg-rose-50 text-rose-700"
                            : "border-sky-200 bg-sky-50 text-sky-700"
                        }`}
                      >
                        {formatBotInterventionBadgeLabel(botInterventionQuota, true)}
                      </span>
                    )}
                    <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] text-slate-600">
                      {run.profileName}
                    </span>
                    <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] text-slate-600">
                      第 {run.currentRound}/{run.options.maxRounds} 轮
                    </span>
                    <span
                      data-testid="workflow-fuse-progress"
                      className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] text-slate-600"
                    >
                      {formatConvergenceFuseProgress(convergenceFuse, true)}
                    </span>
                  </>
                }
              />
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {run.status === "running" && (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handlePauseRun()}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  {busyAction === "pause" ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Pause className="h-3 w-3" />
                  )}
                  暂停
                </button>
              )}
              {run.status === "paused" && (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleResumeRun()}
                  className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  {busyAction === "resume" ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Play className="h-3 w-3" />
                  )}
                  恢复
                </button>
              )}
              {ACTIVE_WORKFLOW_STATUSES.has(run.status) &&
                run.status !== "awaiting_final_review" &&
                (confirmingStop ? (
                  <div className="inline-flex items-center gap-1 rounded-lg border border-rose-300 bg-rose-50 px-1.5 py-0.5">
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => void handleStopRun()}
                      className="inline-flex items-center gap-1 rounded bg-rose-600 px-2 py-0.5 text-[10.5px] font-medium text-white hover:bg-rose-700 disabled:opacity-50"
                    >
                      {busyAction === "stop" && <Loader2 className="h-2.5 w-2.5 animate-spin" />}
                      确认停止
                    </button>
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => setConfirmingStop(false)}
                      className="rounded px-1.5 py-0.5 text-[10.5px] text-slate-600 hover:bg-white"
                    >
                      取消
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => setConfirmingStop(true)}
                    className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                  >
                    <Square className="h-3 w-3" />
                    停止
                  </button>
                ))}
            </div>
          </div>

          {/* Latest review severity pills */}
          <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px]">
            <span className="rounded bg-red-50 px-1.5 py-0.5 font-mono text-[10px] text-red-700">
              P0: {p0Count}
            </span>
            <span className="rounded bg-amber-50 px-1.5 py-0.5 font-mono text-[10px] text-amber-800">
              P1: {p1Count}
            </span>
            <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-600">
              P2: {p2Count}
            </span>
          </div>

          <WorktreeStatusCard
            run={run}
            worktreeRevision={worktreeRevision + worktreeRefreshSeq}
            busyCleanup={busyAction !== null || isDeliveryMerging}
            onCopy={copyText}
            onRequestCleanup={
              isDeliveryMerging ? undefined : () => void handleFinalize("cleanup_worktrees")
            }
            onSnapshotChange={handleWorktreeSnapshotChange}
          />

          {run.status === "paused" && run.pauseReason && (
            <div className="rounded-lg bg-slate-100 px-2.5 py-1.5 text-[11px] text-slate-600">
              暂停原因：{run.pauseReason}
            </div>
          )}

          {run.options.worktreeDegradedReason && (
            <div className="rounded-lg bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-800">
              已降级主工作区串行：{run.options.worktreeDegradedReason}
            </div>
          )}
        </div>
      ) : (
        (run.worktrees.backend ||
          run.worktrees.frontend ||
          run.options.worktreeDegradedReason ||
          (run.status === "paused" && run.pauseReason) ||
          run.projectRoot) && (
          <div className="space-y-2 rounded-xl border border-slate-200/80 bg-slate-50/80 px-3 py-2 text-[11px]">
            {(run.projectRoot || (run.status === "paused" && run.pauseReason)) && (
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                {run.projectRoot && (
                  <button
                    type="button"
                    onClick={() => copyText(run.projectRoot, "项目路径")}
                    className="inline-flex max-w-[320px] items-center gap-1 rounded bg-white px-2 py-0.5 font-mono text-[10px] text-slate-600 ring-1 ring-slate-200/80 hover:bg-slate-100"
                    title={run.projectRoot}
                  >
                    <span className="truncate">{run.projectRoot}</span>
                    <Copy className="h-2.5 w-2.5 shrink-0 text-slate-400" />
                  </button>
                )}
                {run.status === "paused" && run.pauseReason && (
                  <span className="rounded bg-slate-200/70 px-2 py-0.5 text-[10px] text-slate-700">
                    暂停原因：{run.pauseReason}
                  </span>
                )}
              </div>
            )}
            <WorktreeStatusCard
              run={run}
              worktreeRevision={worktreeRevision + worktreeRefreshSeq}
              busyCleanup={busyAction !== null || isDeliveryMerging}
              onCopy={copyText}
              onRequestCleanup={
                isDeliveryMerging ? undefined : () => void handleFinalize("cleanup_worktrees")
              }
              onSnapshotChange={handleWorktreeSnapshotChange}
            />
            {run.options.worktreeDegradedReason && (
              <div className="w-full rounded-lg bg-amber-50 px-2.5 py-1 text-[10.5px] text-amber-800">
                已降级主工作区串行：{run.options.worktreeDegradedReason}
              </div>
            )}
          </div>
        )
      )}

      {/* Active Gate Card */}
      {run.activeGate && (
        <div
          ref={gateCardRef}
          className={`space-y-2.5 rounded-xl border-2 p-3 ${
            isConvergenceFuse
              ? "border-slate-300 bg-slate-50/80"
              : isHostVerification && !hostQuota?.humanTakeover
                ? "border-indigo-300 bg-indigo-50/50"
                : isCalmAutoGate
                  ? "border-sky-300 bg-sky-50/50"
                  : "border-rose-300 bg-rose-50/60"
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <ShieldAlert
                className={`h-4 w-4 ${
                  isConvergenceFuse
                    ? "text-slate-600"
                    : isHostVerification && !hostQuota?.humanTakeover
                      ? "text-indigo-600"
                      : isCalmAutoGate
                        ? "text-sky-600"
                        : "text-rose-600"
                }`}
              />
              <span
                className={`text-xs font-semibold ${
                  isConvergenceFuse
                    ? "text-slate-900"
                    : isHostVerification && !hostQuota?.humanTakeover
                      ? "text-indigo-950"
                      : isCalmAutoGate
                        ? "text-sky-950"
                        : "text-rose-900"
                }`}
              >
                {isHostVerification
                  ? `宿主机验证关口：${run.activeGate.gateId}`
                  : isBotIntervention
                    ? `项目 bot 诊断干预关口：${run.activeGate.gateId}`
                    : `当前关口：${run.activeGate.gateId}`}
              </span>
            </div>
            <span
              data-testid="active-gate-status-badge"
              className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                isConvergenceFuse
                  ? "bg-slate-200 text-slate-800"
                  : isHostVerification
                    ? hostQuota?.humanTakeover
                      ? "bg-rose-600 text-white"
                      : "bg-indigo-100 text-indigo-800"
                    : isBotIntervention && botInterventionQuota
                      ? botInterventionQuota.humanTakeover
                        ? "bg-rose-600 text-white"
                        : "bg-sky-100 text-sky-800"
                      : run.activeGate.humanOnly
                        ? "bg-rose-600 text-white"
                        : "bg-sky-100 text-sky-800"
              }`}
            >
              {isConvergenceFuse
                ? "防烧光收口审查中"
                : isHostVerification
                  ? hostQuota?.humanTakeover
                    ? "已由主人接管"
                    : "项目 bot 可自主复审"
                  : isBotIntervention && botInterventionQuota
                    ? formatBotInterventionBadgeLabel(botInterventionQuota, true)
                    : run.activeGate.humanOnly
                      ? "待主人处理"
                      : "项目 Bot 自主把关"}
            </span>
          </div>

          {convergenceFuse.triggered && (
            <div
              data-testid="convergence-fuse-banner"
              className="space-y-1 rounded-lg border border-slate-300 bg-white/95 px-2.5 py-2 text-[11px] text-slate-800"
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="font-semibold text-slate-900">
                  防烧光收口审查中（{formatConvergenceFuseReason(convergenceFuse.reason, true)}）
                </span>
                <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-700">
                  {formatConvergenceFuseProgress(convergenceFuse, true)}
                </span>
              </div>
              <div className="text-[10.5px] text-slate-600">
                项目 Bot 动作已收窄为 summarize / stop / escalate（不计入主人待办红点，主人可随时直接接管）。
              </div>
              {convergenceFuse.fuseSoftRetries > 0 && (
                <div className="text-[10.5px] text-amber-800">
                  已触发 {convergenceFuse.fuseSoftRetries} 次非法续修 409 自纠拦截（连续 2 次将兜底停止并保留现场）。
                </div>
              )}
            </div>
          )}

          {showPinnedRootCause && (
            <div
              data-testid="bot-intervention-root-cause"
              className="space-y-1.5 rounded-lg border border-rose-200 bg-white/95 p-2.5 text-xs text-rose-950"
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="font-semibold text-rose-800">
                  项目 bot 根因诊断摘要（已升级主人）
                </span>
                {isBotIntervention && botInterventionQuota && (
                  <span className="rounded bg-rose-100 px-1.5 py-0.5 font-mono text-[10px] font-medium text-rose-700">
                    已用干预额度 {botInterventionQuota.used}/{botInterventionQuota.max}
                  </span>
                )}
              </div>
              {pinnedRootCauseText && (
                <div className="max-h-40 overflow-y-auto whitespace-pre-wrap text-[11.5px] leading-relaxed text-slate-800">
                  {pinnedRootCauseText}
                </div>
              )}
              {run.activeGate.authority?.escalationReasons &&
                run.activeGate.authority.escalationReasons.length > 0 && (
                  <div className="text-[10.5px] text-rose-700">
                    升级依据：{run.activeGate.authority.escalationReasons.join("；")}
                  </div>
                )}
            </div>
          )}

          {isHostVerification && (
            <div
              className={`rounded-lg border px-2.5 py-2 text-xs font-medium ${
                hostQuota?.humanTakeover
                  ? "border-rose-200 bg-white/95 text-rose-900"
                  : "border-indigo-200 bg-white/95 text-indigo-900"
              }`}
            >
              {HOST_VERIFICATION_READY_HINT_ZH}
            </div>
          )}

          <div
            className={`text-xs ${
              isConvergenceFuse
                ? "text-slate-800"
                : isHostVerification && !hostQuota?.humanTakeover
                  ? "text-indigo-950"
                  : isCalmAutoGate
                    ? "text-sky-950"
                    : "text-rose-900"
            }`}
          >
            {run.activeGate.reason}
          </div>

          {/* Phase 2, Host Verification & Bot Intervention Governance Panel */}
          {(isHostVerification ||
            isBotIntervention ||
            run.activeGate.evolution ||
            run.activeGate.authority) && (
            <div
              className={`space-y-1 rounded-lg border bg-white/90 p-2 text-[11px] text-slate-700 ${
                isConvergenceFuse
                  ? "border-slate-200"
                  : isHostVerification && !hostQuota?.humanTakeover
                    ? "border-indigo-200"
                    : isCalmAutoGate
                      ? "border-sky-200"
                      : "border-rose-200"
              }`}
            >
              {isHostVerification && hostQuota && (
                <div className="space-y-1 text-[10.5px] text-slate-700">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-slate-800">
                      项目 bot 自主复审：已用 {hostQuota.used}/{hostQuota.max} 次（剩余{" "}
                      {hostQuota.remaining} 次）
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                        hostQuota.humanTakeover
                          ? "bg-rose-100 text-rose-700"
                          : "bg-indigo-50 text-indigo-700"
                      }`}
                    >
                      {hostQuota.humanTakeover
                        ? run.options.gateMode === "human"
                          ? "已由主人接管（human 模式）"
                          : "已由主人接管"
                        : hostQuota.exhausted
                          ? "已达宿主复审软上限，项目 Bot 可自主收口"
                          : "bot 可在补齐宿主机证据后自主复审"}
                    </span>
                  </div>
                  {run.activeGate.authority?.escalationReasons &&
                    run.activeGate.authority.escalationReasons.length > 0 && (
                      <div className="text-[10px] text-rose-700">
                        接管原因：{run.activeGate.authority.escalationReasons.join("；")}
                      </div>
                    )}
                </div>
              )}
              {isBotIntervention && botInterventionQuota && (
                <div className="space-y-1 text-[10.5px] text-slate-700">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-slate-800">
                      {botInterventionQuota.humanTakeover
                        ? `项目 bot 自主干预：已用 ${botInterventionQuota.used}/${botInterventionQuota.max} 次`
                        : `项目 bot 自主干预：第 ${botInterventionQuota.current}/${botInterventionQuota.max} 次（已用 ${botInterventionQuota.used}/${botInterventionQuota.max}，剩余 ${botInterventionQuota.remaining} 次）`}
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                        botInterventionQuota.humanTakeover
                          ? "bg-rose-100 text-rose-700"
                          : isConvergenceFuse
                            ? "bg-slate-200 text-slate-700"
                            : "bg-sky-50 text-sky-700"
                      }`}
                    >
                      {botInterventionQuota.humanTakeover
                        ? interventionTriggers.includes("security_overreach")
                          ? "安全越权已拦截，待主人处理"
                          : "已升级主人接管"
                        : isConvergenceFuse
                          ? "防烧光收口审查中（不计入主人待办红点，可随时接管）"
                          : "静默诊断中（不计入主人待办红点，可随时接管）"}
                    </span>
                  </div>
                  {interventionTriggers.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1 text-[10px]">
                      <span className="text-slate-500">触发条件：</span>
                      {interventionTriggers.map((trig) => (
                        <span
                          key={trig}
                          className={`rounded px-1.5 py-0.2 font-medium ${
                            trig === "security_overreach"
                              ? "bg-rose-100 text-rose-700"
                              : "bg-sky-100 text-sky-800"
                          }`}
                        >
                          {formatBotInterventionTriggerLabel(trig, true)}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {run.activeGate.evolution && (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-slate-800">
                    演化趋势：{run.activeGate.evolution.trend}
                  </span>
                  <span className="font-mono text-[10px] text-slate-500">
                    各轮阻断 [{run.activeGate.evolution.blockingCountsByRound.join(" → ")}]
                  </span>
                  {run.activeGate.evolution.consecutiveRegressionRounds > 0 && (
                    <span className="rounded bg-red-100 px-1.5 py-0.5 text-[10px] text-red-700">
                      连续回归 {run.activeGate.evolution.consecutiveRegressionRounds} 轮
                    </span>
                  )}
                </div>
              )}
              {!isHostVerification && !isBotIntervention && run.activeGate.authority && (
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-slate-600">
                  <span>
                    裁决权：
                    {run.activeGate.humanOnly
                      ? "待主人处理（人类硬边界）"
                      : isConvergenceFuse
                        ? "防烧光收口审查中（项目 Bot）"
                        : "项目 Bot 自主把关"}
                  </span>
                  <span>· {formatConvergenceFuseProgress(convergenceFuse, true)}</span>
                  {!run.activeGate.humanOnly &&
                    Array.isArray(run.activeGate.authority.allowedBotChoices) &&
                    run.activeGate.authority.allowedBotChoices.length > 0 && (
                      <span className="font-mono text-slate-500">
                        · Bot 允许：[{run.activeGate.authority.allowedBotChoices.join(", ")}]
                      </span>
                    )}
                </div>
              )}
              {run.activeGate.rejectedBotAnswers &&
                run.activeGate.rejectedBotAnswers.length > 0 && (
                  <div
                    className={`rounded px-2 py-1 text-[10px] ${
                      run.activeGate.humanOnly
                        ? "bg-rose-50 text-rose-800"
                        : "bg-amber-50 text-amber-900"
                    }`}
                  >
                    {run.activeGate.humanOnly
                      ? `已拦截 ${run.activeGate.rejectedBotAnswers.length} 次越权自主作答并转为待主人处理`
                      : `已记录 ${run.activeGate.rejectedBotAnswers.length} 次 Bot 越权或保险丝拒答（当前仍由项目 Bot 自主收口）`}
                  </div>
                )}
            </div>
          )}

          {latestReview && latestReview.findings.length > 0 && (
            <div className="max-h-40 space-y-1.5 overflow-y-auto rounded-lg bg-white/90 p-2">
              {latestReview.findings.map((f, idx) => (
                <div key={idx} className="text-[11px] text-slate-700">
                  <span
                    className={`mr-1.5 inline-block rounded px-1 py-0.2 font-mono text-[10px] font-semibold ${
                      f.severity === "P0"
                        ? "bg-red-100 text-red-700"
                        : f.severity === "P1"
                          ? "bg-amber-100 text-amber-800"
                          : "bg-slate-100 text-slate-600"
                    }`}
                  >
                    {f.severity}/{f.owner}
                  </span>
                  {isEnvironmentBlockerFinding(f) && (
                    <span className="mr-1.5 inline-block rounded bg-indigo-100 px-1 py-0.2 text-[10px] font-medium text-indigo-800">
                      环境阻塞
                    </span>
                  )}
                  <span className="font-mono text-[10px] text-slate-500">{f.location}</span>
                  <div className="mt-0.5 text-slate-700">{f.problem}</div>
                </div>
              ))}
            </div>
          )}

          {effectiveAllowedChoices.includes("switch-model") &&
            run.activeGate.switchCandidates &&
            run.activeGate.switchCandidates.length > 0 && (
              <div className="space-y-1 rounded-lg border border-indigo-200 bg-white/90 p-2">
                <div className="text-[11px] font-medium text-indigo-800">
                  选择接替模型继续（复用原工作区）：
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {run.activeGate.switchCandidates.map((cand) => (
                    <button
                      key={`${cand.mode}:${cand.model}`}
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => void handleGateSubmit("switch-model", undefined, cand)}
                      className="rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
                    >
                      切到 {cand.mode}/{cand.model}
                    </button>
                  ))}
                </div>
              </div>
            )}

          <div className="flex flex-wrap gap-1.5">
            {canReReview && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => {
                  setPendingGateChoice("re-review");
                  if (reReviewTextareaRef.current) {
                    reReviewTextareaRef.current.focus();
                  } else {
                    pendingFocusReReviewRef.current = true;
                  }
                }}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {busyAction === "gate:re-review" && <Loader2 className="h-3 w-3 animate-spin" />}
                直接复审
              </button>
            )}
            {effectiveAllowedChoices.includes("summarize") && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => {
                  if (isBotIntervention) {
                    setPendingGateChoice("summarize");
                  } else {
                    void handleGateSubmit("summarize");
                  }
                }}
                className="rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                进入最终总结
              </button>
            )}
            {!isHostVerification && effectiveAllowedChoices.includes("fix-all") && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => {
                  if (isBotIntervention) {
                    setPendingGateChoice("fix-all");
                  } else {
                    void handleGateSubmit("fix-all");
                  }
                }}
                className="rounded-lg border border-sky-300 bg-white px-2.5 py-1 text-[11px] font-medium text-sky-700 hover:bg-sky-50 disabled:opacity-50"
              >
                按全部问题再修一轮
              </button>
            )}
            {effectiveAllowedChoices.includes("retry") && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleGateSubmit("retry")}
                className="rounded-lg bg-sky-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-sky-700 disabled:opacity-50"
              >
                续跑重试
              </button>
            )}
            {effectiveAllowedChoices.includes("continue") && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleGateSubmit("continue")}
                className="rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                继续等待长任务
              </button>
            )}
            {effectiveAllowedChoices.includes("provide-input") && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => setPendingGateChoice("provide-input")}
                className="rounded-lg border border-amber-300 bg-white px-2 py-1 text-[11px] font-medium text-amber-800 hover:bg-amber-50 disabled:opacity-50"
              >
                补充输入
              </button>
            )}
            {effectiveAllowedChoices.includes("instruct-backend") && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => setPendingGateChoice("instruct-backend")}
                className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-[11px] text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                指示后端
              </button>
            )}
            {effectiveAllowedChoices.includes("instruct-frontend") && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => setPendingGateChoice("instruct-frontend")}
                className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-[11px] text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                指示前端
              </button>
            )}
            {effectiveAllowedChoices.includes("instruct-contract") && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => setPendingGateChoice("instruct-contract")}
                className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-[11px] text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                修订契约
              </button>
            )}
            {effectiveAllowedChoices.includes("stop") && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleGateSubmit("stop")}
                className="rounded-lg border border-rose-300 bg-white px-2 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50"
              >
                停止并保留现场
              </button>
            )}
          </div>

          {pendingGateChoice === "re-review" && canReReview && (
            <div className="space-y-2 rounded-lg border border-indigo-200 bg-white p-2.5">
              <label
                htmlFor={`host-evidence-${run.runId}-${run.activeGate.gateId}`}
                className="block text-[11px] font-medium text-slate-800"
              >
                {isBotIntervention
                  ? "根因诊断与直接复审说明（必填）："
                  : isHostVerification
                    ? "宿主机验证回执路径与摘要（直接复审必填）："
                    : "变更核对与直接复审说明（必填）："}
              </label>
              <textarea
                id={`host-evidence-${run.runId}-${run.activeGate.gateId}`}
                ref={reReviewTextareaRef}
                rows={3}
                value={reReviewReason}
                onChange={(e) => {
                  preserveErrorFromGateKeyRef.current = null;
                  setReReviewReason(e.target.value);
                }}
                placeholder={
                  isBotIntervention
                    ? "写明已定位的根因、本次受控修改的意图与验收要点，将注入下一轮独立审阅..."
                    : isHostVerification
                      ? "填写宿主机已完成验证的回执路径、关键输出摘要与验收结论，将自动注入下一轮独立审阅..."
                      : "写明工作区最新变更或复审重点，将直接进入新一轮只读独立审阅..."
                }
                className="w-full rounded border border-slate-200 px-2 py-1.5 text-xs outline-none focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400/30"
              />

              {isBotIntervention && (
                <div className="space-y-2">
                  {hasPassedInterventionReceipt && activeGateVerification ? (
                    <div
                      data-testid="bot-intervention-verification-receipt"
                      className="space-y-1.5 rounded-lg border border-emerald-200 bg-emerald-50/70 p-2 text-[11px] text-emerald-950"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <span className="font-semibold text-emerald-800">
                          已取得当前关口定向验证回执（gate: {run.activeGate.gateId}）
                        </span>
                        <span className="rounded bg-emerald-100 px-1.5 py-0.5 font-mono text-[10px] font-medium text-emerald-800">
                          passed · {activeGateVerification.files.length} 文件 /{" "}
                          {activeGateVerification.checks.reduce(
                            (sum, item) => sum + item.testsPassed,
                            0,
                          )}{" "}
                          项测试通过
                        </span>
                      </div>
                      {prepareNotice && (
                        <div className="text-[10.5px] text-emerald-800">{prepareNotice}</div>
                      )}
                      <div className="space-y-0.5 rounded bg-white/85 px-2 py-1 font-mono text-[10px] text-slate-700">
                        {activeGateVerification.files.map((file, idx) => (
                          <div key={`${file.role}:${file.path}:${idx}`} className="break-all">
                            [{file.role}] {file.path} ({file.sha256.slice(0, 10)})
                          </div>
                        ))}
                        {activeGateVerification.checks.map((check, idx) => (
                          <div key={`${check.role}:check:${idx}`} className="break-all text-emerald-800">
                            测试 [{check.role}] {check.testFiles.join(", ")} · 通过{" "}
                            {check.testsPassed} 项
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : isInterventionVerificationRunning ? (
                    <div
                      data-testid="bot-intervention-verification-running"
                      className="flex items-center gap-1.5 rounded-lg border border-sky-200 bg-sky-50/70 px-2.5 py-1.5 text-[11px] text-sky-900"
                    >
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-600" />
                      <span>当前关口的定向测试正在执行中，请等待验证完成后再确认提交。</span>
                    </div>
                  ) : (
                    <div
                      data-testid="bot-intervention-prepare-form"
                      className="space-y-2 rounded-lg border border-slate-200 bg-slate-50/70 p-2"
                    >
                      {receiptInvalidated && (
                        <div
                          data-testid="bot-intervention-receipt-invalidated"
                          className="rounded border border-rose-200 bg-rose-50 px-2 py-1 text-[10.5px] text-rose-800"
                        >
                          当前关口回执已失效或工作区内容已变更，禁止直接提交复审。请核对最新状态或改选定向返修。
                        </div>
                      )}
                      {activeGateVerification?.status === "failed" && (
                        <div className="rounded border border-amber-200 bg-amber-50 px-2 py-1 text-[10.5px] text-amber-900">
                          上一次定向测试未通过，受控替换已自动回滚。可调整替换内容与测试文件后重试，或改选定向返修。
                        </div>
                      )}
                      {activeInterventionRoles.length === 0 ? (
                        <div className="rounded border border-amber-200 bg-amber-50 px-2 py-1.5 text-[11px] text-amber-900">
                          当前运行不存在活跃的隔离工作树，无法执行受控替换与定向测试。请选择「指示后端 / 指示前端 / 按全部问题再修一轮」等定向返修动作。
                        </div>
                      ) : !receiptInvalidated ? (
                        <>
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <span className="text-[11px] font-medium text-slate-800">
                              第一步：准备受控工作树替换与定向测试（返回 202 生成回执）
                            </span>
                            <button
                              type="button"
                              disabled={busyAction !== null || interventionEdits.length >= 8}
                              onClick={() =>
                                setInterventionEdits((prev) =>
                                  prev.length >= 8
                                    ? prev
                                    : [...prev, createEmptyInterventionEdit(defaultInterventionRole)],
                                )
                              }
                              className="rounded border border-slate-300 bg-white px-2 py-0.5 text-[10px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                            >
                              + 添加替换项（{interventionEdits.length}/8）
                            </button>
                          </div>

                          <div className="space-y-2">
                            {interventionEdits.map((edit, idx) => (
                              <div
                                key={idx}
                                className="space-y-1.5 rounded border border-slate-200 bg-white p-2"
                              >
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <select
                                    aria-label={`替换端 #${idx + 1}`}
                                    value={edit.role}
                                    disabled={busyAction !== null}
                                    onChange={(e) => {
                                      const nextRole = e.target.value as WorkflowInterventionRole;
                                      setInterventionEdits((prev) =>
                                        prev.map((item, itemIdx) =>
                                          itemIdx === idx ? { ...item, role: nextRole } : item,
                                        ),
                                      );
                                    }}
                                    className="rounded border border-slate-200 bg-white px-1.5 py-1 text-[11px] text-slate-800 outline-none focus:border-indigo-400"
                                  >
                                    {activeInterventionRoles.includes("backend") && (
                                      <option value="backend">backend</option>
                                    )}
                                    {activeInterventionRoles.includes("frontend") && (
                                      <option value="frontend">frontend</option>
                                    )}
                                  </select>
                                  <input
                                    type="text"
                                    aria-label={`替换文件路径 #${idx + 1}`}
                                    disabled={busyAction !== null}
                                    value={edit.file}
                                    onChange={(e) => {
                                      const file = e.target.value;
                                      setInterventionEdits((prev) =>
                                        prev.map((item, itemIdx) =>
                                          itemIdx === idx ? { ...item, file } : item,
                                        ),
                                      );
                                    }}
                                    placeholder="仓库相对路径，如 packages/web-chat/src/api.ts"
                                    className="min-w-0 flex-1 rounded border border-slate-200 px-2 py-1 font-mono text-[11px] outline-none focus:border-indigo-400"
                                  />
                                  {interventionEdits.length > 1 && (
                                    <button
                                      type="button"
                                      disabled={busyAction !== null}
                                      onClick={() =>
                                        setInterventionEdits((prev) =>
                                          prev.filter((_, itemIdx) => itemIdx !== idx),
                                        )
                                      }
                                      className="rounded border border-slate-200 px-1.5 py-0.5 text-[10px] text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                                    >
                                      移除
                                    </button>
                                  )}
                                </div>
                                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                                  <textarea
                                    aria-label={`原文本 #${idx + 1}`}
                                    rows={2}
                                    disabled={busyAction !== null}
                                    value={edit.before}
                                    onChange={(e) => {
                                      const before = e.target.value;
                                      setInterventionEdits((prev) =>
                                        prev.map((item, itemIdx) =>
                                          itemIdx === idx ? { ...item, before } : item,
                                        ),
                                      );
                                    }}
                                    placeholder="原文本（精确唯一匹配）"
                                    className="w-full rounded border border-slate-200 px-2 py-1 font-mono text-[11px] outline-none focus:border-indigo-400"
                                  />
                                  <textarea
                                    aria-label={`替换后文本 #${idx + 1}`}
                                    rows={2}
                                    disabled={busyAction !== null}
                                    value={edit.after}
                                    onChange={(e) => {
                                      const after = e.target.value;
                                      setInterventionEdits((prev) =>
                                        prev.map((item, itemIdx) =>
                                          itemIdx === idx ? { ...item, after } : item,
                                        ),
                                      );
                                    }}
                                    placeholder="替换后文本"
                                    className="w-full rounded border border-slate-200 px-2 py-1 font-mono text-[11px] outline-none focus:border-indigo-400"
                                  />
                                </div>
                              </div>
                            ))}
                          </div>

                          <div className="space-y-1.5">
                            {touchedInterventionRoles.map((role) => (
                              <div key={role} className="space-y-1">
                                <label
                                  htmlFor={`intervention-tests-${role}-${run.runId}-${activeGateId ?? ""}`}
                                  className="block text-[10.5px] font-medium text-slate-700"
                                >
                                  {role === "backend" ? "后端" : "前端"}定向测试文件（1–8 个仓库内
                                  .test/.spec 文件，每行或逗号分隔）：
                                </label>
                                <textarea
                                  id={`intervention-tests-${role}-${run.runId}-${activeGateId ?? ""}`}
                                  aria-label={
                                    role === "backend" ? "后端定向测试文件" : "前端定向测试文件"
                                  }
                                  rows={2}
                                  disabled={busyAction !== null}
                                  value={interventionTestsRaw[role]}
                                  onChange={(e) => {
                                    const value = e.target.value;
                                    setInterventionTestsRaw((prev) => ({ ...prev, [role]: value }));
                                  }}
                                  placeholder={
                                    role === "backend"
                                      ? "packages/server/src/workflow-runner.test.ts"
                                      : "packages/web-chat/src/utils/workflow-overview-model.test.ts"
                                  }
                                  className="w-full rounded border border-slate-200 bg-white px-2 py-1 font-mono text-[11px] outline-none focus:border-indigo-400"
                                />
                              </div>
                            ))}
                          </div>

                          <div className="flex justify-end">
                            <button
                              type="button"
                              disabled={!reReviewReason.trim() || busyAction !== null}
                              onClick={() => void handlePrepareInterventionReReview()}
                              className="inline-flex items-center gap-1 rounded bg-sky-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-sky-700 disabled:opacity-50"
                            >
                              {busyAction === "gate:re-review-prepare" && (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              )}
                              {busyAction === "gate:re-review-prepare"
                                ? "执行受控替换与测试中..."
                                : "应用替换并运行定向测试"}
                            </button>
                          </div>
                        </>
                      ) : null}
                    </div>
                  )}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[10px] text-slate-500">
                  {isBotIntervention
                    ? hasPassedInterventionReceipt
                      ? "已核对当前关口有效回执，点击确认将跳过开发返修进入独立审阅。"
                      : "两步协议：须先通过受控替换与定向测试（202）拿到当前关口回执，才能确认直接复审（200）。"
                    : "将跳过开发返修，直接进入新一轮只读独立审阅。"}
                </span>
                <div className="flex items-center gap-1.5">
                  {!isHostVerification && (
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => {
                        setPendingGateChoice(null);
                        setReReviewReason("");
                        setPrepareNotice(null);
                      }}
                      className="rounded border border-slate-200 px-2 py-0.5 text-[11px] text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                    >
                      取消
                    </button>
                  )}
                  {reReviewReason.length > 0 && (
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => setReReviewReason("")}
                      className="rounded border border-slate-200 px-2 py-0.5 text-[11px] text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                    >
                      清空
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={
                      !reReviewReason.trim() ||
                      busyAction !== null ||
                      (isBotIntervention && !hasPassedInterventionReceipt)
                    }
                    onClick={() => void handleGateSubmit("re-review", reReviewReason)}
                    className="inline-flex items-center gap-1 rounded bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
                  >
                    {busyAction === "gate:re-review" && (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    )}
                    {busyAction === "gate:re-review" ? "提交复审中..." : "确认直接复审"}
                  </button>
                </div>
              </div>
            </div>
          )}

          {pendingGateChoice && pendingGateChoice !== "re-review" && (
            <div className="space-y-1.5 rounded-lg border border-slate-200 bg-white p-2">
              <label
                htmlFor={`gate-instruction-${run.runId}-${run.activeGate.gateId}`}
                className="block text-[11px] font-medium text-slate-700"
              >
                {isBotIntervention
                  ? pendingGateChoice === "summarize"
                    ? "填写干预收口与进入最终总结理由（必填）："
                    : `填写 ${pendingGateChoice} 根因与修复指示（必填）：`
                  : `填写 ${pendingGateChoice} 具体指示：`}
              </label>
              <textarea
                id={`gate-instruction-${run.runId}-${run.activeGate.gateId}`}
                rows={2}
                value={gateReason}
                onChange={(e) => {
                  preserveErrorFromGateKeyRef.current = null;
                  setGateReason(e.target.value);
                }}
                placeholder={
                  isBotIntervention
                    ? pendingGateChoice === "summarize"
                      ? "写明核心验收核对情况、剩余项处置意见与进入最终总结的理由..."
                      : "写明已确认的根因与需要对应端落实的具体修改要求..."
                    : "写明需要修改的具体位置与要求..."
                }
                className="w-full rounded border border-slate-200 px-2 py-1 text-xs outline-none focus:border-emerald-400"
              />
              <div className="flex justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setPendingGateChoice(autoOpenReReview ? "re-review" : null);
                    setGateReason("");
                  }}
                  className="rounded border border-slate-200 px-2 py-0.5 text-[11px] text-slate-600"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={!gateReason.trim() || busyAction !== null}
                  onClick={() => void handleGateSubmit(pendingGateChoice, gateReason)}
                  className="rounded bg-emerald-600 px-2.5 py-0.5 text-[11px] font-medium text-white disabled:opacity-50"
                >
                  {pendingGateChoice === "summarize" ? "确认进入总结" : "确认派发"}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Bot Intervention Trajectory Accordion */}
      {(isBotIntervention || botInterventions.length > 0) && (
        <div
          data-testid="bot-intervention-history"
          className="rounded-xl border border-slate-200 bg-white p-3"
        >
          <button
            type="button"
            aria-expanded={showBotInterventions}
            onClick={() => setShowBotInterventions((v) => !v)}
            className="flex w-full items-center justify-between text-xs font-semibold text-slate-700"
          >
            <span>项目 bot 干预记录 ({botInterventions.length})</span>
            {showBotInterventions ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
          </button>
          {showBotInterventions && (
            <div className="mt-2 space-y-2">
              {botInterventions.length === 0 ? (
                <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50 px-2.5 py-2 text-[11px] text-slate-500">
                  当前正由项目 bot 排查根因，尚无已落盘的历史干预轨迹。
                </div>
              ) : (
                botInterventions.map((rec, idx) => (
                  <div
                    key={`${rec.gateId}-${rec.openedAt}-${idx}`}
                    className="space-y-1.5 rounded-lg border border-slate-100 bg-slate-50 p-2 text-[11px]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <span className="font-semibold text-slate-700">
                        第 {rec.round} 轮 · {rec.gateId}
                      </span>
                      <div className="flex flex-wrap items-center gap-1 text-[10px]">
                        {rec.choice && (
                          <span className="rounded bg-indigo-50 px-1.5 py-0.2 font-mono font-medium text-indigo-700">
                            {rec.choice}
                          </span>
                        )}
                        {rec.decidedBy && (
                          <span className="rounded bg-slate-200/80 px-1.5 py-0.2 text-slate-600">
                            {rec.decidedBy === "human" ? "主人接管" : "项目 bot"}
                          </span>
                        )}
                        {rec.escalatedToHuman && (
                          <span className="rounded bg-rose-100 px-1.5 py-0.2 font-medium text-rose-700">
                            已升级主人
                          </span>
                        )}
                      </div>
                    </div>
                    {rec.triggers.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1 text-[10px]">
                        {rec.triggers.map((trig) => (
                          <span
                            key={trig}
                            className="rounded bg-sky-100/80 px-1.5 py-0.2 text-sky-800"
                          >
                            {formatBotInterventionTriggerLabel(trig, true)}
                          </span>
                        ))}
                      </div>
                    )}
                    {rec.diagnosis && (
                      <div className="whitespace-pre-wrap text-slate-700">
                        <span className="font-medium text-slate-800">诊断：</span>
                        {rec.diagnosis}
                      </div>
                    )}
                    {rec.reason && rec.reason !== rec.diagnosis && (
                      <div className="whitespace-pre-wrap text-slate-600">
                        <span className="font-medium text-slate-700">处置说明：</span>
                        {rec.reason}
                      </div>
                    )}
                    {rec.changedFiles &&
                      (rec.changedFiles.backend.length > 0 ||
                        rec.changedFiles.frontend.length > 0) && (
                        <div className="space-y-0.5 rounded bg-white/80 px-2 py-1 font-mono text-[10px] text-slate-600">
                          {rec.changedFiles.backend.length > 0 && (
                            <div className="break-all">
                              后端改动：{rec.changedFiles.backend.join(", ")}
                            </div>
                          )}
                          {rec.changedFiles.frontend.length > 0 && (
                            <div className="break-all">
                              前端改动：{rec.changedFiles.frontend.join(", ")}
                            </div>
                          )}
                        </div>
                      )}
                    {rec.verification && (
                      <div className="rounded bg-white/80 px-2 py-1 font-mono text-[10px] text-slate-600">
                        验证回执：{rec.verification.status} · {rec.verification.files.length} 个文件
                        {rec.verification.checks.length > 0 &&
                          ` · 通过 ${rec.verification.checks.reduce((sum, item) => sum + item.testsPassed, 0)} 项测试`}
                      </div>
                    )}
                    {rec.reviewResult && (
                      <div className="rounded border border-slate-200/80 bg-white px-2 py-1 text-[10.5px] text-slate-700">
                        <span className="font-medium">
                          复审第 {rec.reviewResult.round} 轮 · {rec.reviewResult.verdict}（阻断{" "}
                          {rec.reviewResult.blockingCount}）
                        </span>
                        {rec.reviewResult.summary && (
                          <span className="text-slate-600"> · {rec.reviewResult.summary}</span>
                        )}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      )}

      {/* Pre-Commit Final Review Card */}
      {run.status === "awaiting_final_review" && (
        <div
          ref={finalReviewCardRef}
          className="space-y-2.5 rounded-xl border-2 border-amber-300 bg-amber-50/70 p-3"
        >
          <div className="flex items-center gap-1.5">
            <AlertTriangle className="h-4 w-4 text-amber-600" />
            <span className="text-xs font-semibold text-amber-900">
              已停在提交前总审（未自动 merge / commit）
            </span>
          </div>

          {botSignoff && (
            <div
              data-testid="final-review-bot-signoff"
              className="space-y-1.5 rounded-lg border border-emerald-200 bg-white/95 p-2.5 text-[11px] text-slate-800"
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="font-semibold text-emerald-800">
                  项目 Bot 自主把关审查结论
                </span>
                <span className="rounded bg-emerald-50 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700">
                  第 {botSignoff.round} 轮{botSignoff.gateId ? ` · ${botSignoff.gateId}` : ""}
                </span>
              </div>
              <div className="max-h-36 overflow-y-auto whitespace-pre-wrap leading-relaxed text-slate-700">
                {botSignoff.summary}
              </div>
              <div className="text-[10px] text-slate-500">
                仅作中间把关审查意见；最终是否合入或提交仍须主人亲自拍板。
              </div>
            </div>
          )}

          {renderDeliveryContextSummary()}

          {run.finalReview.summaryExcerpt && (
            <div className="max-h-36 overflow-y-auto whitespace-pre-wrap rounded-lg bg-white/90 p-2 text-[11px] text-slate-700">
              {run.finalReview.summaryExcerpt}
            </div>
          )}

          {botInterventions.length > 0 && (
            <div className="rounded-lg border border-sky-200 bg-sky-50/70 px-2.5 py-1.5 text-[11px] text-sky-900">
              本次运行包含 {botInterventions.length} 次项目 bot 干预记录，可在上方「项目 bot 干预记录」展开复核完整轨迹。
            </div>
          )}

          {run.retrospective && (
            <div className="space-y-1 rounded-lg border border-amber-200 bg-white/90 p-2 text-[11px] text-slate-700">
              <div className="font-medium text-slate-800">
                结项只读复盘：
                {run.retrospective.status === "written"
                  ? `已提取 ${run.retrospective.extractedCount} 条教训草稿`
                  : run.retrospective.status === "no_signal"
                    ? "无新增高信噪比教训"
                    : run.retrospective.status === "degraded"
                      ? "已降级放行（不影响交付）"
                      : "已跳过"}
              </div>
              {run.retrospective.writtenPaths.length > 0 && (
                <div className="break-all font-mono text-[10px] text-slate-500">
                  {run.retrospective.writtenPaths.join(" | ")}
                </div>
              )}
              {run.retrospective.warning && (
                <div className="text-[10px] text-amber-700">{run.retrospective.warning}</div>
              )}
            </div>
          )}

          {renderMergedCleanableHint()}
          {renderMergeOptionsPanel()}

          <div className="space-y-1.5">
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                data-testid="btn-approve-and-merge"
                disabled={busyAction !== null || isDeliveryMerging}
                aria-busy={busyAction === "finalize:approve_and_merge"}
                onClick={() =>
                  void handleFinalize("approve_and_merge", {
                    policy: mergePolicy,
                    mergeInstruction,
                  })
                }
                className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-[11.5px] font-semibold text-white shadow-xs hover:bg-emerald-700 disabled:opacity-50"
              >
                {busyAction === "finalize:approve_and_merge" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <GitMerge className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                批准并交由 Bot 合入
              </button>
              <button
                type="button"
                disabled={busyAction !== null || isDeliveryMerging}
                onClick={() => {
                  setShowRequestChanges((v) => !v);
                  setShowManualMarkMerged(false);
                  setConfirmingDiscard(false);
                }}
                className="rounded-lg border border-sky-300 bg-white px-2.5 py-1 text-[11px] font-medium text-sky-700 hover:bg-sky-50 disabled:opacity-50"
              >
                追加返修指示
              </button>
              <button
                type="button"
                data-testid="btn-open-manual-merged"
                disabled={busyAction !== null || isDeliveryMerging}
                onClick={() => {
                  setShowManualMarkMerged((v) => !v);
                  setShowRequestChanges(false);
                  setConfirmingDiscard(false);
                }}
                className="rounded-lg border border-emerald-300 bg-white px-2.5 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-50 disabled:opacity-50"
              >
                标记已手动合入
              </button>
              <button
                type="button"
                data-testid="btn-mark-done-only"
                disabled={busyAction !== null || isDeliveryMerging}
                onClick={() => void handleFinalize("mark_done")}
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                仅归档（暂不合入）
              </button>
              <button
                type="button"
                data-testid="btn-open-discard"
                disabled={busyAction !== null || isDeliveryMerging}
                onClick={() => {
                  setConfirmingDiscard((v) => !v);
                  setShowManualMarkMerged(false);
                  setShowRequestChanges(false);
                }}
                className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] text-slate-600 hover:bg-slate-50 disabled:opacity-50"
              >
                放弃合入
              </button>
              <button
                type="button"
                disabled={busyAction !== null || isDeliveryMerging}
                onClick={() => void handleFinalize("cleanup_worktrees")}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                <Trash2 className="h-3 w-3" aria-hidden="true" />
                清理 worktree（全部角色）
              </button>
            </div>
            <div
              data-testid="approve-merge-permission-hint"
              className="text-[10.5px] text-slate-600"
            >
              授权项目 Bot 自主评估遗留 P2、验证后本地提交并清理本次 worktree（绝不自动 git push / tag / release）。
            </div>
          </div>

          {showRequestChanges && (
            <div className="space-y-1.5 rounded-lg border border-slate-200 bg-white p-2">
              <textarea
                rows={2}
                value={requestChangesText}
                onChange={(e) => setRequestChangesText(e.target.value)}
                placeholder="写明需要追加返修的具体要求..."
                className="w-full rounded border border-slate-200 px-2 py-1 text-xs outline-none focus:border-emerald-400"
              />
              <div className="flex justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => setShowRequestChanges(false)}
                  className="rounded border border-slate-200 px-2 py-0.5 text-[11px] text-slate-600"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={!requestChangesText.trim() || busyAction !== null}
                  onClick={() =>
                    void handleFinalize("request_changes", {
                      instruction: requestChangesText.trim(),
                    })
                  }
                  className="rounded bg-sky-600 px-2.5 py-0.5 text-[11px] font-medium text-white disabled:opacity-50"
                >
                  发起返修
                </button>
              </div>
            </div>
          )}

          {renderManualMarkMergedForm()}
          {renderDiscardConfirmation()}
        </div>
      )}

      {/* Delivery Status Panel for completed or explicit-delivery runs */}
      {run.status !== "awaiting_final_review" && (run.status === "done" || delivery !== null) && (
        <div ref={finalReviewCardRef}>
          {effectiveDeliveryStatus === "unmerged" && (
            <div
              data-testid="delivery-unmerged-card"
              className="space-y-2.5 rounded-xl border-2 border-amber-300 bg-amber-50/70 p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <GitMerge className="h-4 w-4 text-amber-600" aria-hidden="true" />
                  <span className="text-xs font-semibold text-amber-900">
                    待合入主分支
                  </span>
                </div>
                <span className="rounded-full border border-amber-300 bg-white px-2 py-0.5 text-[10px] font-medium text-amber-800">
                  {resolvedDelivery.isDerivedLegacy ? "历史记录 · 无交付回执" : "流水线已完成 · 未合入"}
                </span>
              </div>

              {resolvedDelivery.isDerivedLegacy && (
                <div
                  data-testid="delivery-legacy-warning"
                  className="rounded-lg border border-amber-200 bg-white/90 px-2.5 py-1.5 text-[11px] text-amber-900"
                >
                  历史记录缺少交付回执：代码可能已手工合入或仍停留在 worktree，请人工核对目标分支状态后再决定交由 Bot 合入或标记已手动合入（系统不会自动重复合入）。
                </div>
              )}

              {renderMergedCleanableHint()}
              {renderDeliveryContextSummary()}
              {renderMergeOptionsPanel()}

              <div className="space-y-1.5">
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    data-testid="btn-approve-and-merge"
                    disabled={busyAction !== null || isDeliveryMerging}
                    aria-busy={busyAction === "finalize:approve_and_merge"}
                    onClick={() =>
                      void handleFinalize("approve_and_merge", {
                        policy: mergePolicy,
                        mergeInstruction,
                      })
                    }
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                  >
                    {busyAction === "finalize:approve_and_merge" ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <GitMerge className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    交由 Bot 合入
                  </button>
                  <button
                    type="button"
                    data-testid="btn-open-manual-merged"
                    disabled={busyAction !== null || isDeliveryMerging}
                    onClick={() => {
                      setShowManualMarkMerged((v) => !v);
                      setConfirmingDiscard(false);
                    }}
                    className="rounded-lg border border-emerald-300 bg-white px-2.5 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-50 disabled:opacity-50"
                  >
                    标记已手动合入
                  </button>
                  <button
                    type="button"
                    data-testid="btn-open-discard"
                    disabled={busyAction !== null || isDeliveryMerging}
                    onClick={() => {
                      setConfirmingDiscard((v) => !v);
                      setShowManualMarkMerged(false);
                    }}
                    className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                  >
                    放弃合入
                  </button>
                  {cleanupAllowed && (
                    <button
                      type="button"
                      disabled={busyAction !== null || isDeliveryMerging}
                      onClick={() => void handleFinalize("cleanup_worktrees")}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      <Trash2 className="h-3 w-3" aria-hidden="true" />
                      清理 worktree
                    </button>
                  )}
                </div>
                <div
                  data-testid="approve-merge-permission-hint"
                  className="text-[10.5px] text-slate-600"
                >
                  授权项目 Bot 自主评估遗留 P2、验证后本地提交并清理本次 worktree（绝不自动 git push）。
                </div>
              </div>

              {renderManualMarkMergedForm()}
              {renderDiscardConfirmation()}
            </div>
          )}

          {effectiveDeliveryStatus === "merging" && (
            <div
              data-testid="delivery-merging-card"
              className="space-y-2.5 rounded-xl border-2 border-sky-300 bg-sky-50/70 p-3 text-xs text-sky-950"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Loader2 className="h-4 w-4 animate-spin text-sky-600" aria-hidden="true" />
                  <span className="font-semibold text-sky-900">项目 Bot 合入中</span>
                </div>
                <span className="rounded-full border border-sky-200 bg-white px-2 py-0.5 text-[10px] font-medium text-sky-700">
                  {delivery?.policy === "merge_only" ? "仅合入模式" : "自主评估 P2 并合入"}
                </span>
              </div>

              <div className="space-y-1 rounded-lg border border-sky-200/80 bg-white/90 p-2 text-[11px] text-slate-700">
                <div>
                  授权时间：{formatDeliveryLocalTime(delivery?.approvedAt, true)}
                  {delivery?.mergeStartedAt
                    ? ` · 开始于 ${formatDeliveryLocalTime(delivery.mergeStartedAt, true)}`
                    : ""}
                  {delivery?.targetBranch ? ` · 目标分支 ${delivery.targetBranch}` : ""}
                </div>
                {delivery?.mergeInstruction && (
                  <div className="whitespace-pre-wrap text-slate-800">
                    <span className="font-medium">合入附言：</span>
                    {delivery.mergeInstruction}
                  </div>
                )}
                <div className="text-[10.5px] text-sky-800">
                  合入期间已锁定重复授权与 worktree 清理，等待项目母房 Bot 回写交付结果。
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {onOpenProjectRoom && (
                  <button
                    type="button"
                    data-testid="btn-open-project-room-merging"
                    onClick={() => onOpenProjectRoom(run.projectRoomId)}
                    className="inline-flex items-center gap-1 rounded-lg border border-sky-300 bg-white px-2.5 py-1 text-[11px] font-medium text-sky-800 hover:bg-sky-50"
                  >
                    <ExternalLink className="h-3 w-3" aria-hidden="true" />
                    查看母房进度
                  </button>
                )}
                <button
                  type="button"
                  data-testid="btn-retry-merge"
                  disabled={busyAction !== null || !canRetryMerge}
                  onClick={() => setShowRetryInput((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-lg bg-sky-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-sky-700 disabled:opacity-50"
                >
                  <RotateCcw className="h-3 w-3" aria-hidden="true" />
                  重新唤醒 Bot 合入
                </button>
                {!canRetryMerge && (
                  <span
                    data-testid="retry-merge-cooldown-hint"
                    className="text-[10.5px] text-slate-600"
                  >
                    静默满 5 分钟且母房空闲后可重试
                    {mergeIdleElapsedMs !== null
                      ? `（还需约 ${Math.max(1, Math.ceil((WORKFLOW_MERGE_RETRY_IDLE_MS - mergeIdleElapsedMs) / 60_000))} 分钟）`
                      : ""}
                  </span>
                )}
              </div>

              {renderRetryMergeForm()}
            </div>
          )}

          {effectiveDeliveryStatus === "merge_blocked" && (
            <div
              data-testid="delivery-blocked-card"
              className="space-y-2.5 rounded-xl border-2 border-rose-300 bg-rose-50/70 p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <AlertTriangle className="h-4 w-4 text-rose-600" aria-hidden="true" />
                  <span className="text-xs font-semibold text-rose-900">合入受阻</span>
                </div>
                {delivery?.updatedAt && (
                  <span className="text-[10px] text-rose-700">
                    更新于 {formatDeliveryLocalTime(delivery.updatedAt, true)}
                  </span>
                )}
              </div>

              <div
                data-testid="delivery-blocked-reason"
                className="whitespace-pre-wrap rounded-lg border border-rose-200 bg-white/95 p-2.5 text-[11.5px] text-rose-900"
              >
                {delivery?.blockedReason || "项目 Bot 在合入或验证过程中受阻，未提供详细原因。"}
              </div>

              {delivery?.gitEvidence &&
                (delivery.gitEvidence.truncated === true ||
                  delivery.gitEvidence.complete === false) && (
                  <div
                    data-testid="delivery-evidence-incomplete-hint"
                    className="rounded-lg border border-amber-200 bg-amber-50/90 px-2.5 py-1.5 text-[10.5px] text-amber-900"
                  >
                    {delivery.gitEvidence.truncated
                      ? `Git 证据达到自动采集上限${typeof delivery.gitEvidence.fileCount === "number" ? `（涉及 ${delivery.gitEvidence.fileCount} 个文件）` : ""}，无法自动核验完整合入；请先核对本地目标分支，确认后使用「标记已手动合入」登记。`
                      : "过审工作树的 Git 证据不完整，无法自动核验完整合入；请先核对本地目标分支，确认后使用「标记已手动合入」登记。"}
                  </div>
                )}

              {delivery?.verificationSummary && (
                <div className="whitespace-pre-wrap rounded-lg border border-slate-200 bg-white/90 p-2 font-mono text-[10.5px] text-slate-700">
                  {delivery.verificationSummary}
                </div>
              )}

              {(delivery?.approvedBy === "human" || delivery?.mergeInstruction) && (
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg border border-slate-200/80 bg-white/90 px-2.5 py-1.5 text-[10.5px] text-slate-600">
                  <span>
                    授权策略：{delivery?.policy === "merge_only" ? "仅合入模式" : "自主评估 P2 并合入"}
                  </span>
                  {delivery?.targetBranch && (
                    <span className="font-mono text-slate-700">· 目标分支 {delivery.targetBranch}</span>
                  )}
                  {delivery?.mergeInstruction && (
                    <span className="whitespace-pre-wrap text-slate-700">
                      · 附言：{delivery.mergeInstruction}
                    </span>
                  )}
                </div>
              )}

              {delivery?.p2Handled && delivery.p2Handled.length > 0 && (
                <div
                  data-testid="delivery-p2-handled-list"
                  className="space-y-1.5 rounded-lg border border-slate-200/80 bg-white/90 p-2"
                >
                  <div className="text-[10.5px] font-semibold text-slate-700">
                    已记录 P2 处置（{delivery.p2Handled.length} 项）
                  </div>
                  <div className="space-y-1">
                    {delivery.p2Handled.map((item, idx) => {
                      const p2Badge = formatDeliveryP2ActionBadge(item.action, true);
                      return (
                        <div
                          key={`blocked-p2-handled-${idx}`}
                          className="flex flex-wrap items-start gap-1.5 rounded border border-slate-100 bg-slate-50/80 px-2 py-1 text-[10.5px]"
                        >
                          <span
                            className={`shrink-0 rounded border px-1.5 py-0.2 text-[10px] font-medium ${p2Badge.className}`}
                          >
                            {p2Badge.label}
                          </span>
                          <div className="min-w-0 flex-1 text-slate-700">
                            <div>{item.findingSummary}</div>
                            {item.note && (
                              <div className="mt-0.5 text-[10px] text-slate-500">
                                备注：{item.note}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {renderDeliveryContextSummary()}

              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  data-testid="btn-retry-merge"
                  disabled={busyAction !== null || !canRetryMerge}
                  onClick={() => {
                    setShowRetryInput((v) => !v);
                    setShowManualMarkMerged(false);
                    setConfirmingDiscard(false);
                  }}
                  className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
                >
                  <RotateCcw className="h-3 w-3" aria-hidden="true" />
                  重试 Bot 合入
                </button>
                <button
                  type="button"
                  data-testid="btn-open-manual-merged"
                  disabled={busyAction !== null}
                  onClick={() => {
                    setShowManualMarkMerged((v) => !v);
                    setShowRetryInput(false);
                    setConfirmingDiscard(false);
                  }}
                  className="rounded-lg border border-emerald-300 bg-white px-2.5 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-50 disabled:opacity-50"
                >
                  标记已手动合入
                </button>
                <button
                  type="button"
                  data-testid="btn-open-discard"
                  disabled={busyAction !== null}
                  onClick={() => {
                    setConfirmingDiscard((v) => !v);
                    setShowRetryInput(false);
                    setShowManualMarkMerged(false);
                  }}
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                >
                  放弃合入
                </button>
                {cleanupAllowed && (
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handleFinalize("cleanup_worktrees")}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                  >
                    <Trash2 className="h-3 w-3" aria-hidden="true" />
                    清理 worktree
                  </button>
                )}
              </div>

              {renderRetryMergeForm()}
              {renderManualMarkMergedForm()}
              {renderDiscardConfirmation()}
            </div>
          )}

          {effectiveDeliveryStatus === "merged" && delivery && (
            <div
              data-testid="delivery-merged-card"
              className="space-y-2.5 rounded-xl border border-emerald-300 bg-emerald-50/60 p-3 text-[11px] text-slate-800"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <CheckCircle2 className="h-4 w-4 text-emerald-600" aria-hidden="true" />
                  <span className="text-xs font-semibold text-emerald-900">
                    已合入交付回执
                  </span>
                  {delivery.targetBranch && (
                    <span className="rounded bg-white px-1.5 py-0.5 font-mono text-[10px] font-medium text-emerald-800">
                      {delivery.targetBranch}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-emerald-800">
                  <span>
                    {delivery.updatedBy === "project-bot" ? "项目 Bot 回写" : "人工标记"}
                  </span>
                  {delivery.mergedAt && (
                    <span>· {formatDeliveryLocalTime(delivery.mergedAt, true)}</span>
                  )}
                </div>
              </div>

              {/* Merged commit pills or manual no-hash receipt */}
              {delivery.mergedCommits.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[10.5px] font-medium text-slate-600">合入提交：</span>
                  {delivery.mergedCommits.map((commit) => (
                    <button
                      key={commit}
                      type="button"
                      data-testid="delivery-commit-pill"
                      onClick={() => copyText(commit, "提交哈希")}
                      title={`点击复制完整提交哈希：${commit}`}
                      className="inline-flex items-center gap-1 rounded-md border border-emerald-200 bg-white px-2 py-0.5 font-mono text-[10.5px] font-medium text-emerald-800 hover:bg-emerald-100/70"
                    >
                      <span>{shortCommitHash(commit)}</span>
                      <Copy className="h-2.5 w-2.5" aria-hidden="true" />
                    </button>
                  ))}
                </div>
              ) : (
                <div
                  data-testid="delivery-manual-no-hash"
                  className="rounded-lg border border-emerald-200/80 bg-white/90 px-2.5 py-1.5 text-[11px] text-slate-700"
                >
                  人工标记已合入，未提供提交哈希
                </div>
              )}

              {delivery.summary && (
                <div className="whitespace-pre-wrap rounded-lg border border-emerald-100 bg-white/90 p-2 text-[11px] text-slate-700">
                  {delivery.summary}
                </div>
              )}

              {(delivery.approvedBy === "human" || delivery.mergeInstruction) && (
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg border border-emerald-100 bg-white/80 px-2.5 py-1 text-[10.5px] text-slate-600">
                  <span>
                    授权策略：{delivery.policy === "merge_only" ? "仅合入模式" : "自主评估 P2 并合入"}
                  </span>
                  {delivery.mergeInstruction && (
                    <span className="whitespace-pre-wrap text-slate-700">
                      · 附言：{delivery.mergeInstruction}
                    </span>
                  )}
                </div>
              )}

              {delivery.verificationSummary && (
                <div
                  data-testid="delivery-verification-summary"
                  className="space-y-0.5 rounded-lg border border-slate-200/80 bg-white/90 p-2"
                >
                  <div className="text-[10.5px] font-semibold text-slate-700">验证摘要</div>
                  <div className="whitespace-pre-wrap font-mono text-[10.5px] text-slate-600">
                    {delivery.verificationSummary}
                  </div>
                </div>
              )}

              {delivery.p2Handled.length > 0 && (
                <div
                  data-testid="delivery-p2-handled-list"
                  className="space-y-1.5 rounded-lg border border-slate-200/80 bg-white/90 p-2"
                >
                  <div className="text-[10.5px] font-semibold text-slate-700">
                    遗留 P2 处置明细（{delivery.p2Handled.length} 项）
                  </div>
                  <div className="space-y-1">
                    {delivery.p2Handled.map((item, idx) => {
                      const p2Badge = formatDeliveryP2ActionBadge(item.action, true);
                      return (
                        <div
                          key={`p2-handled-${idx}`}
                          className="flex flex-wrap items-start gap-1.5 rounded border border-slate-100 bg-slate-50/80 px-2 py-1 text-[10.5px]"
                        >
                          <span
                            className={`shrink-0 rounded border px-1.5 py-0.2 text-[10px] font-medium ${p2Badge.className}`}
                          >
                            {p2Badge.label}
                          </span>
                          <div className="min-w-0 flex-1 text-slate-700">
                            <div>{item.findingSummary}</div>
                            {item.note && (
                              <div className="mt-0.5 text-[10px] text-slate-500">
                                备注：{item.note}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {effectiveDeliveryStatus === "discarded" && (
            <div
              data-testid="delivery-discarded-card"
              className="space-y-1.5 rounded-xl border border-slate-200 bg-slate-50/80 p-3 text-[11px] text-slate-600"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-slate-700">已归档不合入</span>
                {delivery?.updatedAt && (
                  <span className="text-[10px] text-slate-500">
                    {formatDeliveryLocalTime(delivery.updatedAt, true)}
                  </span>
                )}
              </div>
              {delivery?.summary && (
                <div className="whitespace-pre-wrap text-slate-700">{delivery.summary}</div>
              )}
              <div className="text-[10.5px] text-slate-500">
                已明确放弃合入，未自动删除本地 worktree（如需清理请使用下方清理按钮）。
              </div>
            </div>
          )}
        </div>
      )}

      {/* Read-only Bot Signoff Card on completed runs when present */}
      {run.status === "done" && botSignoff && (
        <div
          data-testid="final-review-bot-signoff"
          className="space-y-1.5 rounded-xl border border-emerald-200 bg-emerald-50/40 p-3 text-[11px] text-slate-800"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="font-semibold text-emerald-800">
              项目 Bot 自主把关审查结论
            </span>
            <span className="rounded bg-white px-1.5 py-0.5 font-mono text-[10px] text-emerald-700">
              第 {botSignoff.round} 轮{botSignoff.gateId ? ` · ${botSignoff.gateId}` : ""}
            </span>
          </div>
          <div className="max-h-36 overflow-y-auto whitespace-pre-wrap leading-relaxed text-slate-700">
            {botSignoff.summary}
          </div>
        </div>
      )}

      {/* Cleanup worktree button for terminal runs (done/stopped/failed) */}
      {(run.status === "done" || run.status === "stopped" || run.status === "failed") &&
        (run.worktrees.backend?.status === "active" ||
          run.worktrees.frontend?.status === "active") && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs">
            <span className="text-slate-600">
              {isDeliveryMerging
                ? "项目 Bot 合入进行中，已临时锁定 worktree 清理以防冲突"
                : "当前 run 仍保留独立 worktree 现场（清理将移除全部活跃角色的 worktree）"}
            </span>
            <button
              type="button"
              disabled={busyAction !== null || isDeliveryMerging}
              onClick={() => void handleFinalize("cleanup_worktrees")}
              className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50"
            >
              <Trash2 className="h-3 w-3" aria-hidden="true" />
              清理 worktree 现场（全部角色）
            </button>
          </div>
        )}

      {/* Cleanup force confirmation */}
      {cleanupAllowed && cleanupConfirm && cleanupConfirm.runId === run.runId && (
        <div className="space-y-2 rounded-xl border border-red-300 bg-red-50 p-3 text-xs text-red-800">
          <div className="font-semibold">清理前安全告警（将移除全部活跃角色 worktree，以下为未提交/未合并内容）：</div>
          <ul className="list-disc space-y-0.5 pl-4 text-[11px]">
            {cleanupConfirm.warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setCleanupConfirm(null)}
              className="rounded border border-slate-300 bg-white px-2.5 py-1 text-[11px] text-slate-700"
            >
              取消
            </button>
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() =>
                void handleFinalize("cleanup_worktrees", {
                  confirmation: cleanupConfirm,
                })
              }
              className="rounded bg-red-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-red-700"
            >
              我已确认，强制清理 worktree（全部角色）
            </button>
          </div>
        </div>
      )}

      {/* 5-Stage Pipeline Diagram */}
      <div className="space-y-2">
        <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
          5 阶段流水线（点击节点钻取阶段子房）
        </div>
        {renderStageCard("research")}
        <div className="grid grid-cols-2 gap-2 max-sm:grid-cols-1">
          {renderStageCard("backend")}
          {renderStageCard("frontend")}
        </div>
        {renderStageCard("review")}
        {renderStageCard("summary")}
      </div>

      {/* Phase 2: Managed Long Tasks Card */}
      {run.longTasks && run.longTasks.length > 0 && (
        <div className="space-y-2 rounded-xl border border-slate-200 bg-white p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-slate-700">
              受管长任务 ({run.longTasks.length})
            </span>
            <button
              type="button"
              disabled={busyAction !== null}
              aria-busy={busyAction === "probe_longtasks"}
              onClick={async () => {
                const requestRunId = run.runId;
                setBusyAction("probe_longtasks");
                try {
                  await api.probeWorkflowLongTasks(requestRunId);
                  if (!isStillCurrentRun(requestRunId)) return;
                  await onRefreshRuns();
                } catch (err) {
                  if (!isStillCurrentRun(requestRunId)) return;
                  onNotice?.(err instanceof Error ? err.message : "探活失败");
                } finally {
                  if (isStillCurrentRun(requestRunId)) {
                    setBusyAction(null);
                  }
                }
              }}
              className="inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-50 px-2 py-0.5 text-[10px] text-slate-600 hover:bg-slate-100 disabled:opacity-50"
            >
              <RefreshCw
                className={`h-2.5 w-2.5 ${busyAction === "probe_longtasks" ? "animate-spin" : ""}`}
              />
              立即探活
            </button>
          </div>
          <div className="space-y-1.5">
            {run.longTasks.map((lt) => {
              const isolationBadge = longTaskIsolationBadge(lt);
              return (
                <div
                  key={lt.taskId}
                  className="space-y-1 rounded-lg border border-slate-100 bg-slate-50 p-2 text-[11px]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className="min-w-0 truncate font-mono text-[10px] font-semibold text-slate-700"
                      title={`${lt.taskId} (${lt.stage})`}
                    >
                      {lt.taskId} ({lt.stage})
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <span
                        data-testid={`longtask-isolation-${lt.taskId}`}
                        title={isolationBadge.title}
                        className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${isolationBadge.className}`}
                      >
                        {isolationBadge.label}
                      </span>
                      <span
                        className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                          lt.status === "running"
                            ? "bg-sky-100 text-sky-700"
                            : lt.status === "done"
                              ? "bg-emerald-100 text-emerald-700"
                              : lt.status === "stopped"
                                ? "bg-slate-200 text-slate-700"
                                : "bg-red-100 text-red-700"
                        }`}
                      >
                        {lt.status}
                        {typeof lt.exitCode === "number" ? ` (exit=${lt.exitCode})` : ""}
                      </span>
                    </div>
                  </div>
                  <div className="truncate font-mono text-[10px] text-slate-500">
                    {lt.launchMode === "systemd-user" && lt.unitName
                      ? `systemd: ${lt.unitName}`
                      : `detached pid=${lt.pid ?? "?"}`}
                    {lt.processLostCount ? ` · 失联探针 ${lt.processLostCount}` : ""}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Review History Accordion */}
      {run.reviews.length > 0 && (
        <div className="rounded-xl border border-slate-200 bg-white p-3">
          <button
            type="button"
            onClick={() => setShowReviewHistory((v) => !v)}
            className="flex w-full items-center justify-between text-xs font-semibold text-slate-700"
          >
            <span>审阅轮次记录 ({run.reviews.length})</span>
            {showReviewHistory ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
          </button>
          {showReviewHistory && (
            <div className="mt-2 space-y-2">
              {run.reviews.map((rev) => (
                <div
                  key={`rev-${rev.round}`}
                  className="space-y-1 rounded-lg border border-slate-100 bg-slate-50 p-2 text-[11px]"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-slate-700">
                      第 {rev.round} 轮 · {rev.verdict}
                    </span>
                    <span className="text-[10px] text-slate-500">
                      阻断 {rev.blockingCount} / 建议 {rev.noteCount}
                    </span>
                  </div>
                  <div className="text-slate-600">{rev.summary}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
