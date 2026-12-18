/**
 * Universal Black-Box Turn Progress & Loop Guard (`TurnProgressMonitor`)
 *
 * Provider-agnostic runtime sentinel that answers three operational questions in real time:
 * 1. Is the turn stuck in a repeated-error loop (same tool + normalized error failing N times in a row)?
 * 2. Is the turn spinning in a no-progress polling loop (e.g. `wait`/`tabs_context` or stagnant `javascript_eval` repeating with identical outcomes and zero writes/actions)?
 * 3. Is a long-running turn still making genuine forward progress near `maxTimeoutMs` (deserving a bounded grace extension instead of abrupt termination)?
 */

export type LoopBreakerKind = "repeated_error_loop" | "polling_spin_loop";

export type ToolFaultLayer =
  | "agent_protocol"
  | "harness_runtime"
  | "host_capability"
  | "external_target";

export interface ToolFaultAttribution {
  layer: ToolFaultLayer;
  label: string;
  suggestion: string;
  requiresAndonHalt: boolean;
}

export interface LoopBreakerTripped {
  kind: LoopBreakerKind;
  reason: string;
  signature: string;
  count: number;
  faultLayer?: ToolFaultLayer;
  faultLabel?: string;
  suggestion?: string;
  requiresAndonHalt?: boolean;
}

const FAULT_LAYER_LABELS: Record<ToolFaultLayer, string> = {
  agent_protocol: "代理协议与参数层（工具名/Schema/传参错误）",
  harness_runtime: "运行时桥接与状态层（租约/快照过期/桥接超时）",
  host_capability: "宿主机权限与资源层（系统权限/本地命令/算力门禁）",
  external_target: "外部目标与网络环境层（站点风控/CAPTCHA/4xx/5xx/断网）",
};

const EXTERNAL_TARGET_ERR_RE =
  /\b(?:401|403|404|429|500|502|503|504|52\d)\b|captcha|turnstile|recaptcha|hcaptcha|cloudflare|anti-?bot|rate[\s_-]?limit|too many requests|econnrefused|econnreset|etimedout|enotfound|ehostunreach|socket hang up|fetch failed|tls|ssl|upstream|service unavailable|bad gateway|network error|反爬|验证码|限流|人机验证/i;

const AGENT_PROTOCOL_ERR_RE =
  /unknown tool|invalid (?:argument|arguments|param|parameter|schema|json|regex)|missing required|expected (?:string|number|boolean|object|array)|target (?:content )?not found|must exactly match|not a valid|unrecognized option|unknown flag|参数错误|缺少必填|格式无效/i;

const HOST_CAPABILITY_ERR_RE =
  /permission denied|operation not permitted|eacces|eperm|tcc|accessibility|screen recording|command not found|enoent|no such file or directory|disk full|enospc|resource gate|slot busy|host busy|权限不足|无辅助功能权限|磁盘空间/i;

const HARNESS_RUNTIME_ERR_RE =
  /stale (?:observation|snapshot|element_token|ref)|lease busy|bridge timeout|mcp.*(?:closed|disconnected|timeout)|connected authorized browsers:|no active tab|session expired|transport error|daemon.*(?:crashed|exited)|快照过期|租约占用|插件未连接/i;

const STRUCTURED_FAULT_PREFIX_RE =
  /^\[(agent_protocol|browser_permission|bridge_runtime|target_page)\]\s/i;

/**
 * 4-Layer Tool Fault Attribution (adapted from embodied governance into desktop/web agent runtime).
 * Cleanly separates agent argument bugs from runtime bridge issues, host permissions, and external outages.
 * Directly honors structured `[layer]` tags emitted by AgentLimb and compatible MCP limbs.
 */
export function classifyToolFaultLayer(toolName: string, errorText: string): ToolFaultAttribution {
  const err = `${errorText || ""}`.trim();
  const tool = `${toolName || ""}`.toLowerCase();

  const tagged = err.match(STRUCTURED_FAULT_PREFIX_RE);
  if (tagged?.[1]) {
    const tag = tagged[1].toLowerCase();
    if (tag === "agent_protocol") {
      return {
        layer: "agent_protocol",
        label: FAULT_LAYER_LABELS.agent_protocol,
        suggestion:
          "属于工具调用参数或 Schema 协议错误。请核对目标工具 Schema、重新读取目标文本后再修正传参，禁止原样重试。",
        requiresAndonHalt: false,
      };
    }
    if (tag === "browser_permission") {
      return {
        layer: "host_capability",
        label: FAULT_LAYER_LABELS.host_capability,
        suggestion:
          "属于浏览器/扩展权限或受限页面（Site access / file:// / chrome://）拦截。请引导用户开放权限或切换至可注入网页，勿重复空转。",
        requiresAndonHalt: true,
      };
    }
    if (tag === "bridge_runtime") {
      return {
        layer: "harness_runtime",
        label: FAULT_LAYER_LABELS.harness_runtime,
        suggestion:
          "属于运行时桥接/快照状态过期或租约冲突。请先刷新上下文（如重新获取 tabs_context / ping / get_window_state）后再操作。",
        requiresAndonHalt: false,
      };
    }
    if (tag === "target_page") {
      return {
        layer: "external_target",
        label: FAULT_LAYER_LABELS.external_target,
        suggestion:
          "外部目标/网站或网络环境受阻（含风控/CAPTCHA/页面异常）。请停线止损、检查页面状态或交由用户处理，勿盲目重试。",
        requiresAndonHalt: true,
      };
    }
  }

  if (EXTERNAL_TARGET_ERR_RE.test(err)) {
    return {
      layer: "external_target",
      label: FAULT_LAYER_LABELS.external_target,
      suggestion:
        "外部目标/网站或网络环境受阻（含风控/CAPTCHA/上游故障）。请立即停线止损，勿继续微调参数空转；跳过该目标、记录 `[!]`/`[~]` 痕量，或交由用户人工处理。",
      requiresAndonHalt: true,
    };
  }
  if (AGENT_PROTOCOL_ERR_RE.test(err)) {
    return {
      layer: "agent_protocol",
      label: FAULT_LAYER_LABELS.agent_protocol,
      suggestion:
        "属于工具调用参数或 Schema 协议错误。请核对目标工具 Schema、重新读取目标文本后再修正传参，禁止原样重试。",
      requiresAndonHalt: false,
    };
  }
  if (HOST_CAPABILITY_ERR_RE.test(err)) {
    return {
      layer: "host_capability",
      label: FAULT_LAYER_LABELS.host_capability,
      suggestion:
        "属于宿主机权限/本地命令或算力资源受限。请检查系统权限、命令路径或改用安全替代方案，勿重复碰撞权限墙。",
      requiresAndonHalt: true,
    };
  }
  if (HARNESS_RUNTIME_ERR_RE.test(err) || /agentlimb|cua-driver|mcp/.test(tool)) {
    return {
      layer: "harness_runtime",
      label: FAULT_LAYER_LABELS.harness_runtime,
      suggestion:
        "属于运行时桥接/快照状态过期或租约冲突。请先刷新上下文（如重新获取 tabs_context / get_window_state）后再操作。",
      requiresAndonHalt: false,
    };
  }
  return {
    layer: "harness_runtime",
    label: FAULT_LAYER_LABELS.harness_runtime,
    suggestion: "请核对报错上下文并调整执行策略，避免重复触发相同失败。",
    requiresAndonHalt: false,
  };
}

export interface TurnProgressMonitorOptions {
  /** Consecutive identical normalized tool errors before tripping. Default 5. */
  maxConsecutiveSameError?: number;
  /** Sliding window length for pure polling/wait spin detection. Default 18. */
  pollingSpinWindow?: number;
  /** Maximum bounded grace extensions when genuine progress is active near maxTimeoutMs. Default 2. */
  maxGraceExtensions?: number;
  /** Consider progress "fresh" if last real progress happened within this window (ms). Default 60s. */
  recentProgressWindowMs?: number;
}

/**
 * Strictly passive wait / status-probe / read-only inspection tools.
 * Note: `javascript_eval` is intentionally excluded because it is the primary DOM
 * mutation/interaction driver in multi-tab browser automation; stuck eval loops are
 * instead caught via output-stagnation / wait-pairing checks below.
 */
const PURE_POLLING_OR_WAIT_RE =
  /^(?:wait|sleep|ping|tabs_context|read_page|read_console_messages|read_network_requests|get_window_state|get_desktop_state|list_windows|list_apps|manage_task|get_recording_state|get_browser_state|get_session|list_sessions|check_permissions|health_report|get_cursor_position)$/i;

const PURE_TIME_WAIT_RE = /^(?:wait|sleep|manage_task)$/i;
const EVAL_OR_PROBE_RE = /^(?:javascript_eval)$/i;

const WRITE_OR_ADVANCE_TOOL_RE =
  /^(?:write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content|patch|save|run_command|bash|shell|execute|navigate|tab_new|tab_activate|tab_close|form_input|upload_file|computer|browser_batch|browser_navigate|browser_click|browser_type|browser_select|browser_dialog|browser_set_input_files|browser_download|browser_pointer|say|click|double_click|right_click|drag|type_text|press_key|hotkey|set_value|scroll|invoke_menu|launch_app|kill_app|bring_to_front|set_window_frame|run_steps|run_script|replay_trajectory|tedcub_schedule|tedcub_update_sop_state|tedcub_append_trail|tedcub_sop_backprop|tedcub_sop_update_run|tedcub_register_asset|sop_init_run|sop_update_run|sop_backprop|sop_trail|invoke_subagent|send_message|swarm|run_workflow|search_web)$/i;

const NON_TARGET_HARD_ERROR_RE =
  /unknown tool|invalid (?:argument|param|parameter|schema)|permission denied|connected authorized browsers:|missing required|unauthorized/i;

function normalizeSignature(raw: string, maxLen = 140): string {
  return raw
    .toLowerCase()
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds|kb|mb|bytes?)\b/g, "<num>")
    .replace(/\b0x[0-9a-f]+\b/g, "<hex>")
    .replace(/\b\d{2,}\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function normalizeToolKey(toolName: string, detail?: string): string {
  const cleanTool = toolName.trim().toLowerCase();
  if (cleanTool === "call_mcp_tool" && detail) {
    // Extract e.g. `agentlimb:javascript_eval` or `agentlimb:click`
    const m = detail.match(/([a-z0-9_-]+:[a-z0-9_.-]+)/i);
    if (m?.[1]) return m[1].toLowerCase();
  }
  return cleanTool;
}

function extractMcpSubtool(toolKey: string): string {
  const idx = toolKey.indexOf(":");
  return idx >= 0 ? toolKey.slice(idx + 1) : toolKey;
}

interface ToolWindowEntry {
  toolKey: string;
  subtool: string;
  isPureWait: boolean;
  isPollingLike: boolean;
  isEvalOrProbe: boolean;
  isAdvance: boolean;
  isError: boolean;
  detailSig: string;
  outcomeSig: string;
  hasOutcome: boolean;
}

export class TurnProgressMonitor {
  private readonly maxConsecutiveSameError: number;
  private readonly pollingSpinWindow: number;
  private readonly maxGraceExtensions: number;
  private readonly recentProgressWindowMs: number;

  private lastRealProgressAt: number;
  private graceExtensionsUsed = 0;
  private totalToolsObserved = 0;
  private effectiveToolsCount = 0;

  private lastToolErrorSig = "";
  private consecutiveSameToolErrorCount = 0;
  private lastTargetErrorSig = "";
  private consecutiveSameTargetErrorCount = 0;
  private readonly faultLayerCounts: Record<ToolFaultLayer, number> = {
    agent_protocol: 0,
    harness_runtime: 0,
    host_capability: 0,
    external_target: 0,
  };
  private lastFaultAttribution: ToolFaultAttribution | null = null;

  private readonly recentToolWindow: ToolWindowEntry[] = [];
  private tripped: LoopBreakerTripped | null = null;

  constructor(opts: TurnProgressMonitorOptions = {}, now = Date.now()) {
    this.maxConsecutiveSameError = Math.max(3, opts.maxConsecutiveSameError ?? 5);
    this.pollingSpinWindow = Math.max(8, opts.pollingSpinWindow ?? 18);
    this.maxGraceExtensions = Math.max(0, opts.maxGraceExtensions ?? 2);
    this.recentProgressWindowMs = Math.max(5_000, opts.recentProgressWindowMs ?? 60_000);
    this.lastRealProgressAt = now;
  }

  /** Record meaningful assistant output text (counts as genuine progress). */
  recordAssistantText(deltaLen: number, now = Date.now()): void {
    if (deltaLen > 0) {
      this.lastRealProgressAt = now;
    }
  }

  /**
   * Record a completed/failed tool step and evaluate loop-breaker invariants.
   * Returns a LoopBreakerTripped descriptor immediately if a runaway loop is detected.
   */
  recordToolResult(
    params: {
      toolName: string;
      detail?: string;
      outputPreview?: string;
      isError: boolean;
      /** True even when `isBenignToolProbeMiss` downgraded display state, if the raw tool actually failed. */
      rawError?: boolean;
    },
    now = Date.now(),
  ): LoopBreakerTripped | null {
    if (this.tripped) return this.tripped;

    this.totalToolsObserved += 1;
    const toolKey = normalizeToolKey(params.toolName, params.detail);
    const subtool = extractMcpSubtool(toolKey);
    const failed = Boolean(params.isError || params.rawError);
    const isPureWait = PURE_TIME_WAIT_RE.test(subtool);
    const isPollingLike = PURE_POLLING_OR_WAIT_RE.test(subtool);
    const isEvalOrProbe = isPollingLike || EVAL_OR_PROBE_RE.test(subtool);
    const isAdvance = !failed && WRITE_OR_ADVANCE_TOOL_RE.test(subtool);
    const detailSig = `${toolKey}|${(params.detail || "").slice(0, 80).toLowerCase()}`;
    const cleanOutcome = (params.outputPreview || "").trim();
    const outcomeSig = `${toolKey}::${normalizeSignature(cleanOutcome, 140)}`;

    if (failed) {
      const rawErrText = params.outputPreview || params.detail || "error";
      const attribution = classifyToolFaultLayer(toolKey, rawErrText);
      this.faultLayerCounts[attribution.layer] += 1;
      this.lastFaultAttribution = attribution;

      const errNorm = normalizeSignature(rawErrText, 140);
      const toolErrSig = `${toolKey}::${errNorm}`;
      const isHardNonTargetError = NON_TARGET_HARD_ERROR_RE.test(rawErrText);
      const targetErrSig = isHardNonTargetError ? toolErrSig : `${detailSig}::${errNorm}`;

      if (toolErrSig === this.lastToolErrorSig) {
        this.consecutiveSameToolErrorCount += 1;
      } else {
        this.lastToolErrorSig = toolErrSig;
        this.consecutiveSameToolErrorCount = 1;
      }

      if (targetErrSig === this.lastTargetErrorSig) {
        this.consecutiveSameTargetErrorCount += 1;
      } else {
        this.lastTargetErrorSig = targetErrSig;
        this.consecutiveSameTargetErrorCount = 1;
      }

      const crossTargetCap = this.maxConsecutiveSameError + 3;
      const hitSameTargetCap = this.consecutiveSameTargetErrorCount >= this.maxConsecutiveSameError;
      const hitCrossTargetCap = this.consecutiveSameToolErrorCount >= crossTargetCap;
      if (hitSameTargetCap || hitCrossTargetCap) {
        const tripCount = hitSameTargetCap
          ? this.consecutiveSameTargetErrorCount
          : this.consecutiveSameToolErrorCount;
        const sampleErr = (params.outputPreview || params.detail || "重复报错").slice(0, 120);
        this.tripped = {
          kind: "repeated_error_loop",
          signature: hitSameTargetCap ? targetErrSig : toolErrSig,
          count: tripCount,
          faultLayer: attribution.layer,
          faultLabel: attribution.label,
          suggestion: attribution.suggestion,
          requiresAndonHalt: attribution.requiresAndonHalt,
          reason: `检测到重复报错死循环 [${attribution.layer} · ${attribution.label}]：工具「${toolKey}」连续 ${tripCount} 次出现相同失败（${sampleErr}），已自动安灯熔断止损（已完成 ${this.effectiveToolsCount} 次有效操作）。建议：${attribution.suggestion}`,
        };
        return this.tripped;
      }
    } else {
      // Genuine non-wait success resets repeated-error streak
      if (subtool !== "wait" && subtool !== "sleep") {
        this.lastToolErrorSig = "";
        this.consecutiveSameToolErrorCount = 0;
        this.lastTargetErrorSig = "";
        this.consecutiveSameTargetErrorCount = 0;
      }
      if (!isPollingLike) {
        this.effectiveToolsCount += 1;
        this.lastRealProgressAt = now;
      }
    }

    this.recentToolWindow.push({
      toolKey,
      subtool,
      isPureWait,
      isPollingLike,
      isEvalOrProbe,
      isAdvance,
      isError: failed,
      detailSig,
      outcomeSig,
      hasOutcome: cleanOutcome.length > 0,
    });
    if (this.recentToolWindow.length > this.pollingSpinWindow) {
      this.recentToolWindow.shift();
    }

    // Detect no-progress polling spin loop: window is full, zero write/advance tools,
    // low tool diversity (<=3 unique tools), and either pure wait tools dominate or outputs/targets are stagnant.
    if (this.recentToolWindow.length >= this.pollingSpinWindow) {
      const hasAdvance = this.recentToolWindow.some((item) => item.isAdvance);
      if (!hasAdvance) {
        const uniqueTools = new Set(this.recentToolWindow.map((item) => item.toolKey));
        const spinCandidates = this.recentToolWindow.filter((item) => item.isEvalOrProbe);
        const evalOrProbeCount = spinCandidates.length;
        const threshold = Math.ceil(this.pollingSpinWindow * 0.85);

        if (uniqueTools.size <= 3 && evalOrProbeCount >= threshold) {
          const pollingCount = spinCandidates.filter((item) => item.isPollingLike).length;
          const pureWaitCount = spinCandidates.filter((item) => item.isPureWait).length;
          const uniqueOutcomes = new Set(spinCandidates.map((item) => item.outcomeSig));
          const uniqueDetails = new Set(spinCandidates.map((item) => item.detailSig));
          const nonEmptyOutcomeCount = spinCandidates.filter((item) => item.hasOutcome).length;

          const isHardWaitSpin = pureWaitCount >= Math.ceil(this.pollingSpinWindow * 0.35);
          const isStagnantPolling =
            pollingCount >= threshold &&
            (uniqueOutcomes.size <= Math.max(3, Math.floor(pollingCount * 0.35)) ||
              uniqueDetails.size <= 2);
          const isStagnantEvalLoop =
            (nonEmptyOutcomeCount >= Math.ceil(evalOrProbeCount * 0.5) || uniqueDetails.size <= 2) &&
            uniqueOutcomes.size <= Math.max(3, Math.floor(evalOrProbeCount * 0.25));

          if (isHardWaitSpin || isStagnantPolling || isStagnantEvalLoop) {
            const toolsLabel = Array.from(uniqueTools).join(" / ");
            this.tripped = {
              kind: "polling_spin_loop",
              signature: `spin:${toolsLabel}`,
              count: this.recentToolWindow.length,
              faultLayer: "harness_runtime",
              faultLabel: FAULT_LAYER_LABELS.harness_runtime,
              suggestion: "检测到无进展轮询空转，请改用后台 detached 执行 + tedcub_schedule(purpose=\"self_check\") 定时复查。",
              requiresAndonHalt: true,
              reason: `检测到无进展轮询死循环 [harness_runtime]：最近连续 ${this.recentToolWindow.length} 次工具调用仅在「${toolsLabel}」间反复空转且无实质写入/推进，已自动安灯熔断止损。若需等待长耗时后台任务，请改用后台执行 + tedcub_schedule(purpose="self_check") 定时复查。`,
            };
            return this.tripped;
          }
        }
      }
    }

    return null;
  }

  /**
   * Called when `maxTimeoutMs` expires: grants a bounded grace extension if genuine forward
   * progress occurred recently, preventing abrupt mid-wrapup termination of healthy long tasks.
   */
  tryGrantGraceExtension(now = Date.now()): { granted: boolean; used: number; max: number } {
    if (this.tripped) {
      return { granted: false, used: this.graceExtensionsUsed, max: this.maxGraceExtensions };
    }
    const freshProgress = now - this.lastRealProgressAt <= this.recentProgressWindowMs;
    if (freshProgress && this.graceExtensionsUsed < this.maxGraceExtensions) {
      this.graceExtensionsUsed += 1;
      return { granted: true, used: this.graceExtensionsUsed, max: this.maxGraceExtensions };
    }
    return { granted: false, used: this.graceExtensionsUsed, max: this.maxGraceExtensions };
  }

  getSnapshot(now = Date.now()) {
    return {
      tripped: this.tripped,
      totalToolsObserved: this.totalToolsObserved,
      effectiveToolsCount: this.effectiveToolsCount,
      consecutiveSameErrorCount: Math.max(
        this.consecutiveSameTargetErrorCount,
        this.consecutiveSameToolErrorCount,
      ),
      graceExtensionsUsed: this.graceExtensionsUsed,
      msSinceLastRealProgress: Math.max(0, now - this.lastRealProgressAt),
      faultLayerCounts: { ...this.faultLayerCounts },
      lastFaultAttribution: this.lastFaultAttribution,
    };
  }
}
