export type SandboxMode = "read-only" | "workspace-write" | "full-access";

export type ApprovalPolicy = "on-request" | "auto-safe" | "never";

export type PermissionAction = "allow" | "ask" | "deny";

export type ToolCapability =
  | "read"
  | "edit"
  | "bash"
  | "web"
  | "mcp"
  | "external_directory"
  | "orchestrate";

export type PermissionProfilePreset = "readonly" | "workspace" | "full-auto";

export type ManagerDispatchMode = "allow" | "ask";

export type CreatedEmployeePresetPolicy = "inherit" | PermissionProfilePreset;

/** Matches any room currently at the user tier. Valid only as a fixed-route source. */
export const FIXED_ROUTE_ANY_USER = "*:user";

export interface FixedRouteRule {
  fromRoomId: string;
  toRoomId: string;
}

export interface CreatedEmployeeDefaultLlm {
  mode: string;
  model: string;
  effort?: string;
}

export interface WorkspaceGovernanceConfig {
  /** Daily auto-approved dispatch budget per manager (0 = disabled; exceeding triggers one-shot daily unlock card). */
  dispatchDailyBudget: number;
  /** Default orchestrate mode when promoting a partner to manager ("allow" = auto within budget, "ask" = confirm each). */
  defaultManagerMode: ManagerDispatchMode;
  /** Default permission preset for new employees created by a manager via tedcub_workspace.create. */
  createdEmployeeDefaultPreset: CreatedEmployeePresetPolicy;
  /** Initial model for new Bot rooms. Null follows the global selection. */
  createdEmployeeDefaultLlm?: CreatedEmployeeDefaultLlm | null;
  /** One-way whitelist for wakes into manager rooms (validated as a strict DAG). */
  fixedRoutes?: FixedRouteRule[];
}

export interface CommandRule {
  pattern: string;
  action: PermissionAction;
  note?: string;
}

export interface HarnessAuthPolicy {
  version: number;
  preset: PermissionProfilePreset;
  sandboxMode: SandboxMode;
  approvalPolicy: ApprovalPolicy;
  allowedDirectories: string[];
  capabilities: Record<ToolCapability, PermissionAction>;
  commandRules: CommandRule[];
  deniedPaths: string[];
  governance?: WorkspaceGovernanceConfig;
  updatedAt: string;
}

export type HarnessAuthPolicyPatch = Omit<Partial<HarnessAuthPolicy>, "governance"> & {
  governance?: Partial<WorkspaceGovernanceConfig>;
};

export type PermissionSource = "harness-pi" | "agy-acp" | "mcp" | "external-agent";

export interface PermissionOptionMeta {
  optionId: string;
  name?: string;
  kind?: string;
}

export interface PermissionCheckInput {
  roomId?: string;
  source: PermissionSource;
  toolName: string;
  capability?: ToolCapability;
  title: string;
  detail?: string;
  command?: string;
  targetPaths?: string[];
  rawOptions?: PermissionOptionMeta[];
}

export interface PendingApprovalRequest {
  requestId: string;
  roomId?: string;
  source: PermissionSource;
  toolName: string;
  capability: ToolCapability;
  title: string;
  detail?: string;
  command?: string;
  targetPaths?: string[];
  reason: string;
  createdAt: string;
  /** When false, allow_session / allow_always are demoted to allow_once and nothing is persisted. */
  rememberable?: boolean;
}

export type ApprovalDecision = "allow_once" | "allow_session" | "allow_always" | "deny";

export interface AuthorizationResult {
  allowed: boolean;
  decision:
    | "allow_policy"
    | "allow_session_grant"
    | "allow_once"
    | "allow_session"
    | "allow_always"
    | "deny_policy"
    | "deny_user"
    | "deny_timeout"
    | "deny_aborted";
  reason: string;
  capability: ToolCapability;
  requestId?: string;
  /** True when denied specifically by a SOP trails `[x]` guardrail (eligible for single-item skip & auto-continue). */
  sopGuardBlocked?: boolean;
  /** True when deferred by host compute traffic-light gate (eligible for auto-continue / timer wakeup). */
  resourceDeferred?: boolean;
  /** Host compute slot kind associated with `resourceDeferred`. */
  resourceKind?: "heavy" | "scan";
}

export interface AuthAuditEntry {
  id: string;
  timestamp: string;
  roomId?: string;
  source: PermissionSource;
  toolName: string;
  capability: ToolCapability;
  title: string;
  detail?: string;
  allowed: boolean;
  decision: AuthorizationResult["decision"];
  reason: string;
}
