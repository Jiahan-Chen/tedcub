import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FIXED_ROUTE_ANY_USER } from "./types.js";
import type {
  CommandRule,
  CreatedEmployeeDefaultLlm,
  CreatedEmployeePresetPolicy,
  FixedRouteRule,
  HarnessAuthPolicy,
  ManagerDispatchMode,
  PermissionAction,
  PermissionCheckInput,
  PermissionProfilePreset,
  ToolCapability,
  WorkspaceGovernanceConfig,
} from "./types.js";

export { FIXED_ROUTE_ANY_USER } from "./types.js";

export const DEFAULT_WORKSPACE_GOVERNANCE = {
  dispatchDailyBudget: 30,
  defaultManagerMode: "allow",
  createdEmployeeDefaultPreset: "inherit",
  createdEmployeeDefaultLlm: { mode: "openai-compatible", model: "xiaomi/mimo-v2.6-pro" },
  fixedRoutes: [],
} satisfies WorkspaceGovernanceConfig;

export function validateFixedRoutesDag(
  raw: unknown,
): { ok: true; routes: FixedRouteRule[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, routes: [] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: "fixedRoutes 必须是数组。" };
  }

  const normalized: FixedRouteRule[] = [];
  const seenEdges = new Set<string>();
  const adj = new Map<string, string[]>();

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: `fixedRoutes[${i}] 必须是包含 fromRoomId 和 toRoomId 的对象。` };
    }
    const rec = item as Record<string, unknown>;
    const fromRoomId = typeof rec.fromRoomId === "string" ? rec.fromRoomId.trim() : "";
    const toRoomId = typeof rec.toRoomId === "string" ? rec.toRoomId.trim() : "";
    if (!fromRoomId || !toRoomId) {
      return { ok: false, error: `fixedRoutes[${i}] 的 fromRoomId 与 toRoomId 不能为空。` };
    }
    if (toRoomId === FIXED_ROUTE_ANY_USER) {
      return { ok: false, error: `fixedRoutes[${i}].toRoomId 不允许使用 ${FIXED_ROUTE_ANY_USER}；该通配值仅可作为 fromRoomId。` };
    }
    if (fromRoomId === toRoomId) {
      return { ok: false, error: `fixedRoutes 不允许自环（${fromRoomId} -> ${toRoomId}）。` };
    }
    const edgeKey = `${fromRoomId}\u0000${toRoomId}`;
    if (seenEdges.has(edgeKey)) {
      continue;
    }
    seenEdges.add(edgeKey);
    normalized.push({ fromRoomId, toRoomId });
    const list = adj.get(fromRoomId);
    if (list) {
      list.push(toRoomId);
    } else {
      adj.set(fromRoomId, [toRoomId]);
    }
  }

  // 3-color DFS cycle detection across all nodes (rejects 2-cycles and arbitrary-length cycles).
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];

  const dfs = (node: string): string[] | null => {
    state.set(node, 1);
    stack.push(node);
    const neighbors = adj.get(node) || [];
    for (const next of neighbors) {
      const nextState = state.get(next) ?? 0;
      if (nextState === 1) {
        const idx = stack.indexOf(next);
        return [...stack.slice(idx >= 0 ? idx : 0), next];
      }
      if (nextState === 0) {
        const cycle = dfs(next);
        if (cycle) return cycle;
      }
    }
    stack.pop();
    state.set(node, 2);
    return null;
  };

  for (const node of adj.keys()) {
    if ((state.get(node) ?? 0) === 0) {
      const cycle = dfs(node);
      if (cycle) {
        return {
          ok: false,
          error: `fixedRoutes 必须是有向无环图（DAG），检测到环路：${cycle.join(" -> ")}。`,
        };
      }
    }
  }

  return { ok: true, routes: normalized };
}

export function normalizeFixedRoutes(raw: unknown): FixedRouteRule[] {
  const checked = validateFixedRoutesDag(raw);
  if (!checked.ok) {
    throw new Error(checked.error);
  }
  return checked.routes;
}

function normalizeCreatedEmployeeDefaultLlm(raw: unknown): CreatedEmployeeDefaultLlm | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const { mode, model, effort } = raw as Record<string, unknown>;
  if (typeof mode !== "string" || !mode.trim() || typeof model !== "string" || !model.trim()) return undefined;
  if (effort !== undefined && typeof effort !== "string") return undefined;
  return {
    mode: mode.trim(),
    model: model.trim(),
    ...(effort?.trim() ? { effort: effort.trim() } : {}),
  };
}

export function normalizeWorkspaceGovernance(
  input?: Partial<WorkspaceGovernanceConfig> | null,
  fallback: WorkspaceGovernanceConfig = DEFAULT_WORKSPACE_GOVERNANCE,
): WorkspaceGovernanceConfig {
  const rawBudget = input?.dispatchDailyBudget;
  const dispatchDailyBudget =
    typeof rawBudget === "number" && Number.isFinite(rawBudget)
      ? Math.max(0, Math.min(10000, Math.floor(rawBudget)))
      : fallback.dispatchDailyBudget;
  const defaultManagerMode: ManagerDispatchMode =
    input?.defaultManagerMode === "ask" || input?.defaultManagerMode === "allow"
      ? input.defaultManagerMode
      : fallback.defaultManagerMode;
  const rawEmpPreset = input?.createdEmployeeDefaultPreset;
  const createdEmployeeDefaultPreset: CreatedEmployeePresetPolicy =
    rawEmpPreset === "inherit" ||
    rawEmpPreset === "readonly" ||
    rawEmpPreset === "workspace" ||
    rawEmpPreset === "full-auto"
      ? rawEmpPreset
      : fallback.createdEmployeeDefaultPreset;
  const fixedRoutes =
    input && Object.prototype.hasOwnProperty.call(input, "fixedRoutes") && input.fixedRoutes !== undefined
      ? normalizeFixedRoutes(input.fixedRoutes)
      : normalizeFixedRoutes(fallback.fixedRoutes ?? []);
  const model = normalizeCreatedEmployeeDefaultLlm(input?.createdEmployeeDefaultLlm);
  const fallbackModel = fallback.createdEmployeeDefaultLlm === undefined
    ? DEFAULT_WORKSPACE_GOVERNANCE.createdEmployeeDefaultLlm
    : fallback.createdEmployeeDefaultLlm;
  return {
    dispatchDailyBudget,
    defaultManagerMode,
    createdEmployeeDefaultPreset,
    createdEmployeeDefaultLlm: model === undefined ? (fallbackModel && { ...fallbackModel }) : model,
    fixedRoutes,
  };
}

export const DEFAULT_DENIED_PATHS = [
  "~/.ssh",
  "~/.gnupg",
  "~/.aws",
  "~/.kube",
  "**/.env",
  "**/.env.*",
  "**/*id_rsa*",
  "**/*.pem",
];

export const DEFAULT_SAFE_COMMAND_RULES: CommandRule[] = [
  { pattern: "rm -rf /*", action: "deny", note: "禁止根目录破坏性删除" },
  { pattern: "rm -rf ~*", action: "deny", note: "禁止主目录破坏性删除" },
  { pattern: "sudo *", action: "deny", note: "默认禁止提权执行" },
  { pattern: "mkfs*", action: "deny", note: "禁止磁盘格式化" },
  { pattern: "dd if=*", action: "deny", note: "禁止底层块写入" },
  { pattern: "git push --force*", action: "deny", note: "禁止强制覆盖远端历史" },
  { pattern: "ls*", action: "allow", note: "只读目录查看" },
  { pattern: "pwd*", action: "allow", note: "查看当前目录" },
  { pattern: "cat *", action: "allow", note: "只读文件内容查看" },
  { pattern: "head *", action: "allow", note: "只读文件头部查看" },
  { pattern: "tail *", action: "allow", note: "只读文件尾部查看" },
  { pattern: "wc *", action: "allow", note: "只读统计" },
  { pattern: "rg *", action: "allow", note: "只读文本检索" },
  { pattern: "grep *", action: "allow", note: "只读文本检索" },
  { pattern: "find *", action: "allow", note: "只读文件查找" },
  { pattern: "git status*", action: "allow", note: "只读 Git 状态" },
  { pattern: "git log*", action: "allow", note: "只读 Git 提交历史" },
  { pattern: "git diff*", action: "allow", note: "只读 Git 差异" },
];

export function expandHomePath(p: string): string {
  const trimmed = p.trim();
  if (!trimmed) return trimmed;
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function normalizeDirPath(p: string): string {
  const expanded = expandHomePath(p);
  if (!expanded) return "";
  const resolved = path.resolve(expanded);
  try {
    return fs.realpathSync(resolved);
  } catch {
    // Target file may not exist yet (e.g. write_file); canonicalize nearest existing ancestor
    let cur = path.dirname(resolved);
    const tailParts: string[] = [path.basename(resolved)];
    while (cur && cur !== path.dirname(cur)) {
      try {
        const realAncestor = fs.realpathSync(cur);
        return path.join(realAncestor, ...tailParts.reverse());
      } catch {
        tailParts.push(path.basename(cur));
        cur = path.dirname(cur);
      }
    }
    return resolved;
  }
}

export function createPresetPolicy(
  preset: PermissionProfilePreset,
  allowedDirectories: string[] = [],
): HarnessAuthPolicy {
  const now = new Date().toISOString();
  const normalizedDirs = Array.from(
    new Set(allowedDirectories.map((d) => d.trim()).filter(Boolean)),
  );

  if (preset === "readonly") {
    return {
      version: 1,
      preset: "readonly",
      sandboxMode: "read-only",
      approvalPolicy: "on-request",
      allowedDirectories: normalizedDirs,
      capabilities: {
        read: "allow",
        edit: "deny",
        bash: "ask",
        web: "allow",
        mcp: "ask",
        external_directory: "ask",
        orchestrate: "deny",
      },
      commandRules: [...DEFAULT_SAFE_COMMAND_RULES],
      deniedPaths: [...DEFAULT_DENIED_PATHS],
      governance: normalizeWorkspaceGovernance(),
      updatedAt: now,
    };
  }

  if (preset === "full-auto") {
    return {
      version: 1,
      preset: "full-auto",
      sandboxMode: "full-access",
      approvalPolicy: "never",
      allowedDirectories: normalizedDirs,
      capabilities: {
        read: "allow",
        edit: "allow",
        bash: "allow",
        web: "allow",
        mcp: "allow",
        external_directory: "allow",
        orchestrate: "deny",
      },
      commandRules: DEFAULT_SAFE_COMMAND_RULES.filter((r) => r.action === "deny"),
      deniedPaths: [...DEFAULT_DENIED_PATHS],
      governance: normalizeWorkspaceGovernance(),
      updatedAt: now,
    };
  }

  // Default recommended: "workspace" (Codex workspace-write + OpenCode balanced rules)
  return {
    version: 1,
    preset: "workspace",
    sandboxMode: "workspace-write",
    approvalPolicy: "auto-safe",
    allowedDirectories: normalizedDirs,
    capabilities: {
      read: "allow",
      edit: "ask",
      bash: "ask",
      web: "allow",
      mcp: "ask",
      external_directory: "ask",
        orchestrate: "deny",
    },
    commandRules: [...DEFAULT_SAFE_COMMAND_RULES],
    deniedPaths: [...DEFAULT_DENIED_PATHS],
    governance: normalizeWorkspaceGovernance(),
    updatedAt: now,
  };
}

export function inferCapabilityFromTool(toolName: string, title = ""): ToolCapability {
  const lower = `${toolName} ${title}`.toLowerCase();
  if (
    /bash|shell|terminal|command|run_command|exec|终端|命令/.test(lower)
  ) {
    return "bash";
  }
  if (
    /write|edit|replace|delete|remove|patch|mkdir|move|rename|修改|写入|删除/.test(lower)
  ) {
    return "edit";
  }
  if (/mcp|call_mcp/.test(lower)) {
    return "mcp";
  }
  if (/web|http|fetch|search_web|url|browser|联网|网页/.test(lower)) {
    return "web";
  }
  if (
    /read|view|list|dir|find|grep|glob|search|读取|查看|检索|查询/.test(lower)
  ) {
    return "read";
  }
  return "bash";
}

const SYSTEM_ROOT_DIRS = new Set([
  "system",
  "library",
  "applications",
  "users",
  "home",
  "bin",
  "sbin",
  "usr",
  "etc",
  "var",
  "opt",
  "volumes",
  "cores",
  "private",
  "dev",
  "proc",
  "sys",
  "boot",
  "root",
  "tmp",
]);

function splitShellSegments(command: string): string[] {
  return command
    .split(/(?:&&|\|\||;|\||\n)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function tokenizeSimpleShellArgs(segment: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|(\S+)/g;
  for (const m of segment.matchAll(re)) {
    const token = m[1] ?? m[2] ?? m[3] ?? "";
    if (token) tokens.push(token);
  }
  return tokens;
}

function parseRecursiveRmTargets(segment: string): string[] {
  const tokens = tokenizeSimpleShellArgs(segment);
  let idx = 0;
  // Skip leading env assignments or sudo/command/env wrappers
  while (idx < tokens.length) {
    const t = tokens[idx];
    if (t === "sudo" || t === "command" || t === "env") {
      idx += 1;
      continue;
    }
    if (t.startsWith("-") && idx > 0) {
      idx += 1;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      idx += 1;
      continue;
    }
    break;
  }
  const cmdName = tokens[idx] ? path.basename(tokens[idx]) : "";
  if (cmdName !== "rm") return [];

  let hasRecursive = false;
  const targets: string[] = [];
  let endOfFlags = false;
  for (let i = idx + 1; i < tokens.length; i++) {
    const arg = tokens[i];
    if (!endOfFlags && arg === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && arg.startsWith("-") && arg.length > 1) {
      if (arg === "--recursive" || /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(arg)) {
        hasRecursive = true;
      }
      continue;
    }
    targets.push(arg);
  }
  return hasRecursive ? targets : [];
}

function isCatastrophicRootTarget(rawTarget: string): boolean {
  const trimmed = rawTarget.trim();
  if (trimmed === "/" || /^\/\*+$/.test(trimmed) || /^\/\.\*$/.test(trimmed)) {
    return true;
  }
  // Block wiping top-level system directories themselves (e.g. /System, /Users, /tmp, /tmp/*),
  // while permitting specific subdirectories like /tmp/tedcub_diff_check or ~/project/dist.
  const withoutTrailingWildcard = trimmed.replace(/\/\*+$/, "").replace(/\/+$/, "") || "/";
  const normalized = withoutTrailingWildcard.startsWith("/")
    ? path.posix.normalize(withoutTrailingWildcard).replace(/\/+$/, "") || "/"
    : withoutTrailingWildcard;
  if (normalized === "/") {
    return true;
  }
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length === 1 && SYSTEM_ROOT_DIRS.has(parts[0].toLowerCase())) {
    return true;
  }
  const homeNorm = os.homedir().replace(/\/+$/, "");
  if (homeNorm && normalized === homeNorm) {
    return true;
  }
  return false;
}

function isCatastrophicHomeTarget(rawTarget: string): boolean {
  const trimmed = rawTarget.trim().replace(/\/+$/, "");
  return (
    trimmed === "~" ||
    trimmed === "~/*" ||
    trimmed === "~.*" ||
    trimmed === "$HOME" ||
    trimmed === "$HOME/*" ||
    trimmed === "${HOME}" ||
    trimmed === "${HOME}/*"
  );
}

function wildcardToRegex(pattern: string): RegExp {
  const escaped = pattern
    .trim()
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\\\*/g, ".*")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

function matchesCommandRule(command: string, rulePattern: string): boolean {
  const trimmedPattern = rulePattern.trim().toLowerCase();
  if (trimmedPattern === "rm -rf /*" || trimmedPattern === "rm -rf /") {
    return splitShellSegments(command).some((seg) =>
      parseRecursiveRmTargets(seg).some(isCatastrophicRootTarget),
    );
  }
  if (trimmedPattern === "rm -rf ~*" || trimmedPattern === "rm -rf ~") {
    return splitShellSegments(command).some((seg) =>
      parseRecursiveRmTargets(seg).some(isCatastrophicHomeTarget),
    );
  }
  return wildcardToRegex(rulePattern).test(command);
}

const SAFE_ENV_TEMPLATE_BASENAME_RE =
  /^\.env(?:\.[a-z0-9_-]+)*\.(?:example|sample|template|dist|schema|defaults?)$/i;

export function createDeniedPathMatcher(deniedPaths: readonly string[]): (absolutePath: string) => string | undefined {
  const rules = deniedPaths.map((pattern) => {
    const trimmed = pattern.trim();
    if (!trimmed) return { pattern, matches: () => false };
    if (!trimmed.includes("*")) {
      const prefix = normalizeDirPath(trimmed);
      return { pattern, matches: (target: string) => target === prefix || target.startsWith(`${prefix}${path.sep}`) };
    }
    const expanded = expandHomePath(trimmed);
    const basenameMatch = expanded.startsWith("**/");
    const regex = wildcardToRegex(basenameMatch ? expanded.slice(3) : expanded);
    return {
      pattern,
      matches: (target: string) => {
        const basename = path.basename(target);
        if (trimmed === "**/.env.*" && SAFE_ENV_TEMPLATE_BASENAME_RE.test(basename)) return false;
        return regex.test(target) || (basenameMatch && regex.test(basename));
      },
    };
  });
  return (absolutePath) => rules.find(({ matches }) => matches(absolutePath))?.pattern;
}

export function extractPathsFromText(text?: string): string[] {
  if (!text) return [];
  const results = new Set<string>();
  const quoted = text.matchAll(/["']((?:\/|~\/)[^"']+)["']/g);
  for (const m of quoted) {
    if (m[1]) results.add(m[1]);
  }
  const bare = text.matchAll(/(?:^|\s)((?:\/|~\/)[^\s"'`|;&><]+)/g);
  for (const m of bare) {
    if (m[1]) results.add(m[1]);
  }
  return Array.from(results);
}

function isInsideAllowedDirectories(targetPath: string, allowedDirs: string[]): boolean {
  if (allowedDirs.length === 0) return false;
  const normTarget = normalizeDirPath(targetPath);
  return allowedDirs.some((dir) => {
    const normAllowed = normalizeDirPath(dir);
    if (!normAllowed) return false;
    return normTarget === normAllowed || normTarget.startsWith(`${normAllowed}${path.sep}`);
  });
}

function hasShellMutationOrChaining(command: string): boolean {
  return /(?:&&|\|\||;|\||>|>>|\$\(|`)/.test(command);
}

export interface PolicyEvaluation {
  action: PermissionAction;
  capability: ToolCapability;
  reason: string;
  grantKey: string;
  targetPaths: string[];
}

export function evaluatePolicy(
  policy: HarnessAuthPolicy,
  input: PermissionCheckInput,
  sessionGrants?: Set<string>,
  readOnlyAllowedDirectories?: string[],
): PolicyEvaluation {
  const capability = input.capability || inferCapabilityFromTool(input.toolName, input.title);
  const extracted = new Set<string>(input.targetPaths || []);
  for (const p of extractPathsFromText(input.command)) extracted.add(p);
  for (const p of extractPathsFromText(input.detail)) extracted.add(p);
  const targetPaths = Array.from(extracted);

  const normalizedCmd = (input.command || "").trim();
  const cmdHead = normalizedCmd.split(/\s+/)[0] || input.toolName;
  const grantKey =
    capability === "bash"
      ? `${input.source}:bash:${cmdHead.toLowerCase()}`
      : `${input.source}:${capability}:${input.toolName.toLowerCase()}`;

  // 0. Built-in Tedcub local memory & SOP bridge tools (`tedcub-memory`) are always auto-allowed
  const lowerToolRef = `${input.toolName} ${input.detail || ""} ${input.title || ""}`.toLowerCase();
  if (
    /^tedcub_/i.test(input.toolName) ||
    /^mcp__tedcub[-_]memory__/i.test(input.toolName) ||
    lowerToolRef.includes("tedcub-memory:") ||
    lowerToolRef.includes("tedcub_memory:")
  ) {
    return {
      action: "allow",
      capability: "mcp",
      reason: "Tedcub 内置本地记忆与 SOP 状态桥接工具自动放行",
      grantKey: `${input.source}:mcp:tedcub-memory`,
      targetPaths: [],
    };
  }

  // 1. Absolute sensitive path firewall (always checked first!)
  const deniedPath = createDeniedPathMatcher(policy.deniedPaths);
  for (const p of targetPaths) {
    const matchedDeny = deniedPath(normalizeDirPath(p));
    if (matchedDeny) {
      return {
        action: "deny",
        capability,
        reason: `路径命中敏感保护规则（${matchedDeny}）`,
        grantKey,
        targetPaths,
      };
    }
  }

  // 2. Hard-denied destructive shell commands (checked before session grants or presets!)
  if (capability === "bash" && normalizedCmd) {
    for (const rule of policy.commandRules) {
      if (rule.action === "deny" && matchesCommandRule(normalizedCmd, rule.pattern)) {
        return {
          action: "deny",
          capability,
          reason: rule.note || `命令命中安全黑名单（${rule.pattern}）`,
          grantKey,
          targetPaths,
        };
      }
    }
  }

  // 3. Explicit capability-level deny (always honored even before external-directory or session grants)
  if (policy.capabilities[capability] === "deny") {
    return {
      action: "deny",
      capability,
      reason:
        capability === "edit" && policy.preset === "readonly"
          ? "当前处于「只读观察」策略，已禁止写入或修改文件"
          : `策略已禁止「${capability}」类操作`,
      grantKey,
      targetPaths,
    };
  }

  // 4. Session-level grant (user already clicked "本会话同类放行")
  if (sessionGrants?.has(grantKey) || sessionGrants?.has(`capability:${capability}`)) {
    return {
      action: "allow",
      capability,
      reason: "命中本会话已授权放行规则",
      grantKey,
      targetPaths,
    };
  }

  // 6. Check external directory boundary when concrete paths are referenced
  const readOnlyDirs = capability === "read" ? readOnlyAllowedDirectories || [] : [];
  const allInsideReadOnlyDirs =
    readOnlyDirs.length > 0 &&
    targetPaths.length > 0 &&
    targetPaths.every((p) => isInsideAllowedDirectories(p, readOnlyDirs));
  const effectiveAllowedDirs =
    policy.allowedDirectories.length > 0
      ? [...policy.allowedDirectories, ...readOnlyDirs]
      : [];
  const hasOutsidePaths =
    !allInsideReadOnlyDirs &&
    targetPaths.length > 0 &&
    effectiveAllowedDirs.length > 0 &&
    targetPaths.some((p) => !isInsideAllowedDirectories(p, effectiveAllowedDirs));
  const allInsideAllowedDirs =
    allInsideReadOnlyDirs ||
    (targetPaths.length > 0 &&
      effectiveAllowedDirs.length > 0 &&
      targetPaths.every((p) => isInsideAllowedDirectories(p, effectiveAllowedDirs)));

  if (hasOutsidePaths) {
    const extAction = policy.capabilities.external_directory || "ask";
    if (extAction === "deny") {
      return {
        action: "deny",
        capability: "external_directory",
        reason: "目标路径不在已授权目录白名单内（external_directory = deny）",
        grantKey: `${input.source}:external_directory`,
        targetPaths,
      };
    }
    if (extAction === "ask") {
      return {
        action: "ask",
        capability: "external_directory",
        reason: "目标路径不在已授权目录白名单内，需要人工确认",
        grantKey,
        targetPaths,
      };
    }
  }

  // 7. Command rules (OpenCode Last-Match-Wins for non-chaining commands)
  if (capability === "bash" && normalizedCmd && policy.approvalPolicy === "auto-safe") {
    let matchedRule: CommandRule | null = null;
    for (const rule of policy.commandRules) {
      if (matchesCommandRule(normalizedCmd, rule.pattern)) {
        matchedRule = rule;
      }
    }
    if (matchedRule) {
      if (matchedRule.action === "allow") {
        if (!hasShellMutationOrChaining(normalizedCmd)) {
          // Safe read-only command: auto-allow if no external paths or inside allowed directories
          if (targetPaths.length === 0 || allInsideAllowedDirs || policy.allowedDirectories.length === 0) {
            return {
              action: "allow",
              capability,
              reason: matchedRule.note
                ? `命中安全命令白名单（${matchedRule.note}）`
                : `命中安全命令规则（${matchedRule.pattern}）`,
              grantKey,
              targetPaths,
            };
          }
        }
      } else {
        return {
          action: matchedRule.action,
          capability,
          reason: matchedRule.note || `命中命令策略（${matchedRule.pattern}）`,
          grantKey,
          targetPaths,
        };
      }
    }
  }

  // 7. Capability-level fallback rule (deny already handled at step 3)
  const capAction = policy.capabilities[capability] || "ask";
  if (capAction === "allow") {
    return {
      action: "allow",
      capability,
      reason: `策略允许「${capability}」类操作`,
      grantKey,
      targetPaths,
    };
  }

  return {
    action: "ask",
    capability,
    reason: `操作「${input.title}」需经您确认后执行`,
    grantKey,
    targetPaths,
  };
}
