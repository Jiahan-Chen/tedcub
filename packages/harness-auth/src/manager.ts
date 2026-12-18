import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  createPresetPolicy,
  evaluatePolicy,
  normalizeDirPath,
  normalizeWorkspaceGovernance,
  validateFixedRoutesDag,
} from "./policy.js";
import type {
  ApprovalDecision,
  AuthAuditEntry,
  AuthorizationResult,
  HarnessAuthPolicy,
  HarnessAuthPolicyPatch,
  PendingApprovalRequest,
  PermissionCheckInput,
  PermissionProfilePreset,
  ToolCapability,
} from "./types.js";

export interface RoomAuthResolution {
  policy: HarnessAuthPolicy;
  sessionGrants?: Iterable<string>;
}

export type RoomAuthResolver = (roomId: string) => RoomAuthResolution | null | undefined;

export type RoomAuthGrantHandler = (params: {
  roomId: string;
  decision: "allow_session" | "allow_always";
  grantKey: string;
  capability: ToolCapability;
  targetPaths: string[];
}) => void;

interface PendingEntry {
  request: PendingApprovalRequest;
  grantKey: string;
  targetPaths: string[];
  resolve: (decision: ApprovalDecision | "timeout" | "aborted") => void;
  timer: NodeJS.Timeout;
  cleanupAbort?: () => void;
}

export type AuthEvent =
  | { type: "permission_request"; request: PendingApprovalRequest }
  | {
      type: "permission_resolved";
      requestId: string;
      roomId?: string;
      allowed: boolean;
      decision: AuthorizationResult["decision"];
      reason: string;
    };

export type AuthEventListener = (ev: AuthEvent) => void;

export interface HarnessAuthManagerOptions {
  dataDir: string;
  defaultAllowedDirectories?: string[];
  /** Runtime read-only directories (e.g. bundled skills) auto-allowed for read without persisting into writable allowedDirectories. */
  readOnlyAllowedDirectories?: string[];
  approvalTimeoutMs?: number;
  /** Optional per-room effective policy & persisted grant resolver (Layer 2A/2C hook). */
  resolveRoomAuth?: RoomAuthResolver;
  /** Optional persistence hook when user clicks allow_session / allow_always inside a specific room. */
  onRoomAuthGrant?: RoomAuthGrantHandler;
}

export class PolicyPersistenceError extends Error {
  constructor(cause: unknown) {
    super("Could not save permissions policy", { cause });
    this.name = "PolicyPersistenceError";
  }
}

/**
 * Cross-platform Harness Authorization Manager (Layer 2B).
 * Combines Codex-style sandbox/approval modes with OpenCode-style capability rules
 * and an async interactive ApprovalGate shared by BOTH our own Pi Harness tools
 * AND external CLI/IDE runner plugins (like `agy acp`).
 */
export class HarnessAuthManager {
  private readonly policyFilePath: string;
  private readonly approvalTimeoutMs: number;
  private readonly readOnlyAllowedDirectories: string[];
  private policy: HarnessAuthPolicy;
  private readonly sessionGrants = new Map<string, Set<string>>();
  private readonly pending = new Map<string, PendingEntry>();
  private readonly auditLog: AuthAuditEntry[] = [];
  private readonly listeners = new Set<AuthEventListener>();
  private resolveRoomAuth?: RoomAuthResolver;
  private onRoomAuthGrant?: RoomAuthGrantHandler;

  constructor(opts: HarnessAuthManagerOptions) {
    this.policyFilePath = path.join(opts.dataDir, "permissions.json");
    this.approvalTimeoutMs = opts.approvalTimeoutMs ?? 5 * 60 * 1000;
    this.readOnlyAllowedDirectories = Array.from(
      new Set((opts.readOnlyAllowedDirectories || []).map((d) => d.trim()).filter(Boolean)),
    );
    this.resolveRoomAuth = opts.resolveRoomAuth;
    this.onRoomAuthGrant = opts.onRoomAuthGrant;
    this.policy = this.loadOrInitPolicy(opts.defaultAllowedDirectories || []);
  }

  setRoomAuthHooks(hooks: {
    resolveRoomAuth?: RoomAuthResolver;
    onRoomAuthGrant?: RoomAuthGrantHandler;
  }): void {
    this.resolveRoomAuth = hooks.resolveRoomAuth;
    this.onRoomAuthGrant = hooks.onRoomAuthGrant;
  }

  private loadOrInitPolicy(defaultAllowedDirs: string[]): HarnessAuthPolicy {
    try {
      if (fs.existsSync(this.policyFilePath)) {
        const raw = fs.readFileSync(this.policyFilePath, "utf-8");
        const parsed = JSON.parse(raw) as Partial<HarnessAuthPolicy>;
        const base = createPresetPolicy(parsed.preset || "readonly", defaultAllowedDirs);
        let safeGovernanceInput = parsed.governance;
        if (parsed.governance && parsed.governance.fixedRoutes !== undefined) {
          const checked = validateFixedRoutesDag(parsed.governance.fixedRoutes);
          if (!checked.ok) {
            console.warn(`[harness-auth] Ignoring invalid fixedRoutes in permissions.json: ${checked.error}`);
            safeGovernanceInput = { ...parsed.governance, fixedRoutes: [] };
          }
        }
        return {
          ...base,
          ...parsed,
          capabilities: {
            ...base.capabilities,
            ...(parsed.capabilities || {}),
          },
          allowedDirectories: Array.isArray(parsed.allowedDirectories)
            ? parsed.allowedDirectories
            : base.allowedDirectories,
          commandRules: Array.isArray(parsed.commandRules)
            ? parsed.commandRules
            : base.commandRules,
          deniedPaths: Array.isArray(parsed.deniedPaths)
            ? parsed.deniedPaths
            : base.deniedPaths,
          governance: normalizeWorkspaceGovernance(safeGovernanceInput),
        };
      }
    } catch {
      // Fall through to clean default policy
    }
    // Fresh installs always start in the safest read-only baseline; users opt-in to write/full-auto.
    const fresh = createPresetPolicy("readonly", defaultAllowedDirs);
    this.savePolicy(fresh);
    return fresh;
  }

  private savePolicy(next: HarnessAuthPolicy, requirePersistence = false): void {
    const temporaryPath = `${this.policyFilePath}.${crypto.randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.policyFilePath), { recursive: true });
      fs.writeFileSync(temporaryPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      fs.renameSync(temporaryPath, this.policyFilePath);
    } catch (err) {
      try {
        fs.rmSync(temporaryPath, { force: true });
      } catch {
        // Preserve the original write error.
      }
      if (requirePersistence) throw new PolicyPersistenceError(err);
    }
  }

  private emit(ev: AuthEvent): void {
    for (const fn of Array.from(this.listeners)) {
      try {
        fn(ev);
      } catch {
        // Ignore subscriber error
      }
    }
  }

  subscribe(listener: AuthEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getPolicy(): HarnessAuthPolicy {
    return structuredClone(this.policy);
  }

  getEffectivePolicy(roomId?: string): HarnessAuthPolicy {
    if (roomId && this.resolveRoomAuth) {
      const resolved = this.resolveRoomAuth(roomId);
      if (resolved?.policy) {
        return structuredClone(resolved.policy);
      }
    }
    return this.getPolicy();
  }

  applyPreset(preset: PermissionProfilePreset, options?: { requirePersistence?: boolean }): HarnessAuthPolicy {
    const next = createPresetPolicy(preset, this.policy.allowedDirectories);
    next.governance = normalizeWorkspaceGovernance(this.policy.governance);
    this.savePolicy(next, options?.requirePersistence);
    this.policy = next;
    return this.getPolicy();
  }

  updatePolicy(patch: HarnessAuthPolicyPatch, options?: { requirePersistence?: boolean }): HarnessAuthPolicy {
    const prevGovernance = normalizeWorkspaceGovernance(this.policy.governance);
    const base = patch.preset && patch.preset !== this.policy.preset
      ? createPresetPolicy(patch.preset, patch.allowedDirectories ?? this.policy.allowedDirectories)
      : this.policy;

    const next: HarnessAuthPolicy = {
      ...base,
      ...patch,
      capabilities: {
        ...base.capabilities,
        ...(patch.capabilities || {}),
      },
      allowedDirectories: Array.isArray(patch.allowedDirectories)
        ? Array.from(new Set(patch.allowedDirectories.map((d) => d.trim()).filter(Boolean)))
        : base.allowedDirectories,
      commandRules: Array.isArray(patch.commandRules) ? patch.commandRules : base.commandRules,
      deniedPaths: Array.isArray(patch.deniedPaths) ? patch.deniedPaths : base.deniedPaths,
      governance: normalizeWorkspaceGovernance(patch.governance, prevGovernance),
      updatedAt: new Date().toISOString(),
    };
    this.savePolicy(next, options?.requirePersistence);
    this.policy = next;
    return this.getPolicy();
  }

  addAllowedDirectory(dirPath: string): HarnessAuthPolicy {
    const trimmed = dirPath.trim();
    if (!trimmed) return this.getPolicy();
    const norm = normalizeDirPath(trimmed);
    const exists = this.policy.allowedDirectories.some((d) => normalizeDirPath(d) === norm);
    if (!exists) {
      this.policy = {
        ...this.policy,
        allowedDirectories: [...this.policy.allowedDirectories, trimmed],
        updatedAt: new Date().toISOString(),
      };
      this.savePolicy(this.policy);
    }
    return this.getPolicy();
  }

  removeAllowedDirectory(dirPath: string): HarnessAuthPolicy {
    const norm = normalizeDirPath(dirPath);
    this.policy = {
      ...this.policy,
      allowedDirectories: this.policy.allowedDirectories.filter(
        (d) => d !== dirPath && normalizeDirPath(d) !== norm,
      ),
      updatedAt: new Date().toISOString(),
    };
    this.savePolicy(this.policy);
    return this.getPolicy();
  }

  clearSessionGrants(roomId?: string): void {
    if (roomId) {
      this.sessionGrants.delete(roomId);
    } else {
      this.sessionGrants.clear();
    }
  }

  listPending(roomId?: string): PendingApprovalRequest[] {
    const all = Array.from(this.pending.values()).map((e) => e.request);
    return roomId ? all.filter((r) => !r.roomId || r.roomId === roomId) : all;
  }

  /**
   * Immediately cancels and rejects all pending interactive approval requests belonging to a room
   * (e.g. when the room is deleted, cleared, hidden, or terminated by the process whitelist reaper).
   */
  cancelPendingForRoom(
    roomId: string,
    options?: { clearSessionGrants?: boolean },
  ): number {
    let cancelled = 0;
    for (const [requestId, entry] of Array.from(this.pending.entries())) {
      if (entry.request.roomId !== roomId) continue;
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      this.pending.delete(requestId);
      entry.resolve("aborted");
      cancelled += 1;
    }
    if (options?.clearSessionGrants) {
      this.sessionGrants.delete(roomId);
    }
    return cancelled;
  }

  getAuditLog(limit = 30, roomId?: string): AuthAuditEntry[] {
    const filtered = roomId ? this.auditLog.filter((a) => a.roomId === roomId) : this.auditLog;
    return filtered.slice(-limit).reverse();
  }

  private recordAudit(
    input: PermissionCheckInput,
    result: AuthorizationResult,
  ): void {
    this.auditLog.push({
      id: `aud_${crypto.randomBytes(4).toString("hex")}`,
      timestamp: new Date().toISOString(),
      roomId: input.roomId,
      source: input.source,
      toolName: input.toolName,
      capability: result.capability,
      title: input.title,
      detail: input.command || input.detail,
      allowed: result.allowed,
      decision: result.decision,
      reason: result.reason,
    });
    if (this.auditLog.length > 200) {
      this.auditLog.splice(0, this.auditLog.length - 200);
    }
  }

  resolveRequest(requestId: string, decisionIn: ApprovalDecision): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    const decision: ApprovalDecision =
      entry.request.rememberable === false && decisionIn !== "deny" ? "allow_once" : decisionIn;
    clearTimeout(entry.timer);
    entry.cleanupAbort?.();
    this.pending.delete(requestId);

    const roomId = entry.request.roomId;
    const roomKey = roomId || "__global__";
    if (decision === "allow_session") {
      let set = this.sessionGrants.get(roomKey);
      if (!set) {
        set = new Set<string>();
        this.sessionGrants.set(roomKey, set);
      }
      set.add(entry.grantKey);
      if (roomId && this.onRoomAuthGrant) {
        this.onRoomAuthGrant({
          roomId,
          decision: "allow_session",
          grantKey: entry.grantKey,
          capability: entry.request.capability,
          targetPaths: entry.targetPaths,
        });
      }
    } else if (decision === "allow_always") {
      if (roomId && this.onRoomAuthGrant) {
        this.onRoomAuthGrant({
          roomId,
          decision: "allow_always",
          grantKey: entry.grantKey,
          capability: entry.request.capability,
          targetPaths: entry.targetPaths,
        });
      } else if (entry.request.capability === "external_directory" && entry.targetPaths.length > 0) {
        for (const tp of entry.targetPaths) {
          this.addAllowedDirectory(tp);
        }
      } else {
        this.updatePolicy({
          capabilities: {
            ...this.policy.capabilities,
            [entry.request.capability]: "allow",
          },
        });
      }
    }

    entry.resolve(decision);
    return true;
  }

  private awaitUserDecision(
    request: PendingApprovalRequest,
    grantKey: string,
    targetPaths: string[],
    options?: { signal?: AbortSignal; onPending?: (request: PendingApprovalRequest) => void },
  ): Promise<ApprovalDecision | "timeout" | "aborted"> {
    const requestId = request.requestId;
    return new Promise<ApprovalDecision | "timeout" | "aborted">((resolve) => {
      if (options?.signal?.aborted) {
        resolve("aborted");
        return;
      }

      const timer = setTimeout(() => {
        const existing = this.pending.get(requestId);
        if (existing) {
          existing.cleanupAbort?.();
          this.pending.delete(requestId);
          resolve("timeout");
        }
      }, this.approvalTimeoutMs);
      timer.unref();

      let cleanupAbort: (() => void) | undefined;
      if (options?.signal) {
        const onAbort = () => {
          const existing = this.pending.get(requestId);
          if (existing) {
            clearTimeout(existing.timer);
            this.pending.delete(requestId);
            resolve("aborted");
          }
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => options.signal?.removeEventListener("abort", onAbort);
      }

      this.pending.set(requestId, {
        request,
        grantKey,
        targetPaths,
        resolve,
        timer,
        cleanupAbort,
      });

      options?.onPending?.(request);
      this.emit({ type: "permission_request", request });
    });
  }

  /**
   * One-shot, non-rememberable human approval for cross-room orchestration (Layer 2B).
   * Resolves with the user's outcome; never persists any grant (see PendingApprovalRequest.rememberable).
   */
  async requestOneShotApproval(input: {
    roomId?: string;
    toolName: string;
    title: string;
    detail?: string;
    reason: string;
    capability?: ToolCapability;
    onPending?: (request: PendingApprovalRequest) => void;
  }): Promise<{ allowed: boolean; decision: "allow_once" | "deny_user" | "deny_timeout"; requestId: string }> {
    const requestId = `perm_${crypto.randomBytes(5).toString("hex")}`;
    const request: PendingApprovalRequest = {
      requestId,
      roomId: input.roomId,
      source: "mcp",
      toolName: input.toolName,
      capability: input.capability ?? "orchestrate",
      title: input.title,
      detail: input.detail,
      reason: input.reason,
      createdAt: new Date().toISOString(),
      rememberable: false,
    };
    const outcome = await this.awaitUserDecision(request, `mcp:${input.toolName}`, [], {
      onPending: input.onPending,
    });
    const allowed = outcome === "allow_once" || outcome === "allow_session" || outcome === "allow_always";
    this.emit({
      type: "permission_resolved",
      requestId,
      roomId: input.roomId,
      allowed,
      decision: allowed ? "allow_once" : outcome === "timeout" ? "deny_timeout" : "deny_user",
      reason: allowed ? "用户已批准本次执行" : outcome === "timeout" ? "等待用户确认超时，已自动拒绝" : "用户拒绝了本次操作",
    });
    return {
      allowed,
      decision: allowed ? "allow_once" : outcome === "timeout" ? "deny_timeout" : "deny_user",
      requestId,
    };
  }

  async authorize(
    input: PermissionCheckInput,
    options?: {
      signal?: AbortSignal;
      onPending?: (request: PendingApprovalRequest) => void;
    },
  ): Promise<AuthorizationResult> {
    const roomKey = input.roomId || "__global__";
    const roomResolved = input.roomId ? this.resolveRoomAuth?.(input.roomId) : undefined;
    const effectivePolicy = roomResolved?.policy ?? this.policy;
    const grants = new Set<string>(this.sessionGrants.get(roomKey) || []);
    if (roomResolved?.sessionGrants) {
      for (const g of roomResolved.sessionGrants) {
        grants.add(g);
      }
    }
    const evaluated = evaluatePolicy(
      effectivePolicy,
      input,
      grants,
      this.readOnlyAllowedDirectories,
    );

    if (evaluated.action === "allow") {
      const res: AuthorizationResult = {
        allowed: true,
        decision: grants?.has(evaluated.grantKey) ? "allow_session_grant" : "allow_policy",
        reason: evaluated.reason,
        capability: evaluated.capability,
      };
      this.recordAudit(input, res);
      return res;
    }

    if (evaluated.action === "deny") {
      const res: AuthorizationResult = {
        allowed: false,
        decision: "deny_policy",
        reason: evaluated.reason,
        capability: evaluated.capability,
      };
      this.recordAudit(input, res);
      return res;
    }

    // Action === "ask": pause and request interactive user approval
    const requestId = `perm_${crypto.randomBytes(5).toString("hex")}`;
    const request: PendingApprovalRequest = {
      requestId,
      roomId: input.roomId,
      source: input.source,
      toolName: input.toolName,
      capability: evaluated.capability,
      title: input.title,
      detail: input.detail,
      command: input.command,
      targetPaths: evaluated.targetPaths.length > 0 ? evaluated.targetPaths : undefined,
      reason: evaluated.reason,
      createdAt: new Date().toISOString(),
    };

    const userOutcome = await this.awaitUserDecision(
      request,
      evaluated.grantKey,
      evaluated.targetPaths,
      options,
    );

    let result: AuthorizationResult;
    if (userOutcome === "allow_once" || userOutcome === "allow_session" || userOutcome === "allow_always") {
      const reasonMap: Record<ApprovalDecision, string> = {
        allow_once: "用户已批准本次执行",
        allow_session: "用户已批准本会话同类操作放行",
        allow_always: "用户已设为持久放行策略",
        deny: "用户拒绝了本次操作",
      };
      result = {
        allowed: true,
        decision: userOutcome,
        reason: reasonMap[userOutcome],
        capability: evaluated.capability,
        requestId,
      };
    } else if (userOutcome === "timeout") {
      result = {
        allowed: false,
        decision: "deny_timeout",
        reason: "等待用户授权超时，已自动安全拒绝",
        capability: evaluated.capability,
        requestId,
      };
    } else if (userOutcome === "aborted") {
      result = {
        allowed: false,
        decision: "deny_aborted",
        reason: "对话已中止，取消授权请求",
        capability: evaluated.capability,
        requestId,
      };
    } else {
      result = {
        allowed: false,
        decision: "deny_user",
        reason: "用户拒绝了本次操作",
        capability: evaluated.capability,
        requestId,
      };
    }

    this.recordAudit(input, result);
    this.emit({
      type: "permission_resolved",
      requestId,
      roomId: input.roomId,
      allowed: result.allowed,
      decision: result.decision,
      reason: result.reason,
    });
    return result;
  }
}
