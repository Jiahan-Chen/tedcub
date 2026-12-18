import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { WorkflowRunState, WorkflowWorktreeInfo } from "@chat-sop/sop-kernel";
import { sanitizeProjectSlug } from "./workflow-store.js";
import { contractChangedFiles, readWorkflowGit, safeWorktreePath, workflowPathAllowed } from "./workflow-contract.js";

const execFileAsync = promisify(execFile);

export type WorktreeRole = "backend" | "frontend";

export interface GitCommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number;
}

async function runGit(args: string[], cwd?: string): Promise<GitCommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
    });
    return { ok: true, stdout: stdout.trimEnd(), stderr: stderr.trim(), code: 0 };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; code?: number; message?: string };
    return {
      ok: false,
      stdout: typeof e.stdout === "string" ? e.stdout.trim() : "",
      stderr: typeof e.stderr === "string" ? e.stderr.trim() : e.message || String(err),
      code: typeof e.code === "number" ? e.code : 1,
    };
  }
}

export function resolveDefaultWorktreeBaseDir(): string {
  return path.join(os.homedir(), ".tedcub", "worktrees");
}

export function buildWorktreeBranchName(runId: string, role: WorktreeRole): string {
  return `tedcub/wf-${runId}-${role}`;
}

export function buildWorktreePath(
  projectSlug: string,
  runId: string,
  role: WorktreeRole,
  baseDir?: string,
): string {
  const root = baseDir || resolveDefaultWorktreeBaseDir();
  return path.join(root, sanitizeProjectSlug(projectSlug), runId, role);
}

export async function probeGitRepository(
  projectRoot: string,
  baseRef = "HEAD",
): Promise<
  | { isGit: true; baseCommit: string }
  | { isGit: false; reason: string }
> {
  if (!fs.existsSync(projectRoot)) {
    return { isGit: false, reason: `目录不存在：${projectRoot}` };
  }
  const inside = await runGit(["-C", projectRoot, "rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout !== "true") {
    return { isGit: false, reason: "目标目录不是 Git 仓库，已降级为当前工作区串行模式" };
  }
  const verify = await runGit(["-C", projectRoot, "rev-parse", "--verify", baseRef]);
  if (!verify.ok || !verify.stdout) {
    return {
      isGit: false,
      reason: `Git 仓库尚无有效基准提交（${baseRef}），已降级为当前工作区串行模式`,
    };
  }
  return { isGit: true, baseCommit: verify.stdout };
}

export async function createStageWorktree(input: {
  projectRoot: string;
  projectSlug: string;
  runId: string;
  role: WorktreeRole;
  baseCommit: string;
  worktreeBaseDir?: string;
}): Promise<WorkflowWorktreeInfo> {
  const wtPath = buildWorktreePath(
    input.projectSlug,
    input.runId,
    input.role,
    input.worktreeBaseDir,
  );
  const branch = buildWorktreeBranchName(input.runId, input.role);
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });

  // Guard: never create a worktree inside the repository directory itself.
  const absProject = path.resolve(input.projectRoot);
  const absWt = path.resolve(wtPath);
  if (absWt === absProject || absWt.startsWith(`${absProject}${path.sep}`)) {
    throw new Error(`禁止在目标仓库目录内创建 worktree：${absWt}`);
  }

  const branchExists = await runGit([
    "-C",
    input.projectRoot,
    "show-ref",
    "--verify",
    `refs/heads/${branch}`,
  ]);

  const addArgs = branchExists.ok
    ? ["-C", input.projectRoot, "worktree", "add", absWt, branch]
    : ["-C", input.projectRoot, "worktree", "add", "-b", branch, absWt, input.baseCommit];

  const added = await runGit(addArgs);
  if (!added.ok) {
    throw new Error(
      `创建 ${input.role} worktree 失败：${added.stderr || added.stdout || "unknown git error"}`,
    );
  }

  return {
    path: absWt,
    branch,
    baseCommit: input.baseCommit,
    status: "active",
  };
}

/**
 * Lists all modified, added, deleted, or untracked file paths in a worktree relative to `baseCommit`.
 */
export async function listWorktreeChangedFiles(
  worktreePath: string,
  baseCommit: string,
): Promise<string[]> {
  if (!worktreePath || !fs.existsSync(worktreePath)) return [];
  const files = new Set<string>();

  const diffRes = await runGit(["-C", worktreePath, "diff", "--name-only", baseCommit]);
  if (diffRes.ok && diffRes.stdout) {
    for (const line of diffRes.stdout.split(/\r?\n/)) {
      const f = line.trim();
      if (f) files.add(f);
    }
  }

  const statusRes = await runGit(["-C", worktreePath, "status", "--porcelain"]);
  if (statusRes.ok && statusRes.stdout) {
    for (const line of statusRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      // Porcelain v1 format: XY <path> or XY <old> -> <new>
      const rawPath = line.replace(/^[ MARCUD?!]{1,2}\s+/, "").trim();
      const arrowIdx = rawPath.lastIndexOf(" -> ");
      const cleaned = (arrowIdx >= 0 ? rawPath.slice(arrowIdx + 4) : rawPath).replace(/^"|"$/g, "");
      if (cleaned) files.add(cleaned);
    }
  }

  return Array.from(files).sort();
}

export async function scanOverlappingWorktreeFiles(
  backend: WorkflowWorktreeInfo | null,
  frontend: WorkflowWorktreeInfo | null,
): Promise<string[]> {
  if (!backend || !frontend) return [];
  if (backend.status !== "active" || frontend.status !== "active") return [];
  const [bFiles, fFiles] = await Promise.all([
    listWorktreeChangedFiles(backend.path, backend.baseCommit),
    listWorktreeChangedFiles(frontend.path, frontend.baseCommit),
  ]);
  const bSet = new Set(bFiles);
  return fFiles.filter((f) => bSet.has(f)).sort();
}

/** Compare workspace content without staging files or running Git diff drivers. */
export async function fingerprintWorktreeContents(directory: string): Promise<string | undefined> {
  const git = async (...args: string[]) => (await execFileAsync(
    "git",
    ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", directory, ...args],
    { timeout: 10_000, maxBuffer: 10 * 1024 * 1024 },
  )).stdout;

  try {
    const root = await fs.promises.realpath(directory);
    const gitRoot = (await git("rev-parse", "--show-toplevel")).trimEnd();
    if (await fs.promises.realpath(gitRoot) !== root) return undefined;
    const [head, diff, untracked] = await Promise.all([
      git("rev-parse", "HEAD^{tree}"),
      git("diff", "--full-index", "--binary", "--no-ext-diff", "--no-textconv", "HEAD", "--"),
      git("ls-files", "--others", "--exclude-standard", "-z"),
    ]);
    const hash = createHash("sha256").update(JSON.stringify([head, diff]));
    for (const name of untracked.split("\0").filter(Boolean).sort()) {
      const file = path.resolve(root, name);
      if (!file.startsWith(root + path.sep)) return undefined;
      // Git lists symlinks as files. Hash the link itself, never its target.
      const stat = await fs.promises.lstat(file);
      if (stat.isSymbolicLink()) {
        hash.update(JSON.stringify([name, "symlink", await fs.promises.readlink(file)]));
      } else if (stat.isFile() && await fs.promises.realpath(file) === file) {
        const fileHash = createHash("sha256");
        const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
        const handle = await fs.promises.open(file, flags);
        try {
          for await (const chunk of handle.createReadStream({ autoClose: false })) fileHash.update(chunk);
        } finally {
          await handle.close();
        }
        hash.update(JSON.stringify([name, stat.mode, fileHash.digest("hex")]));
      } else {
        return undefined;
      }
    }
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}

export async function buildWorktreeDiffDigest(
  worktree: WorkflowWorktreeInfo,
  maxChars = 12_000,
  allowed = workflowPathAllowed([worktree.path]),
): Promise<{ changedFiles: string[]; diffExcerpt: string }> {
  const changedFiles = (await contractChangedFiles(worktree.path, worktree.baseCommit)).filter((file) => {
    if (!allowed(file)) return false;
    try { safeWorktreePath(worktree.path, file); return true; } catch { return false; }
  });
  if (!changedFiles.length) return { changedFiles, diffExcerpt: "" };
  const diff = await readWorkflowGit(worktree.path, "diff", "--no-ext-diff", "--no-textconv", "--no-renames",
    worktree.baseCommit, "--", ...changedFiles);
  const parts = [diff];
  // Include untracked files briefly so review sees new files too
  const untracked = await readWorkflowGit(worktree.path, "ls-files", "--others", "--exclude-standard", "-z");
  const included = new Set(changedFiles);
  for (const rel of untracked.split("\0").filter((file) => included.has(file)).slice(0, 12)) {
    try {
      const file = safeWorktreePath(worktree.path, rel);
      if (!fs.lstatSync(file).isFile()) continue;
      const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const buffer = Buffer.alloc(2500);
        const length = fs.readSync(descriptor, buffer);
        parts.push(`--- /dev/null\n+++ b/${rel}\n${buffer.toString("utf8", 0, length)}`);
      } finally {
        fs.closeSync(descriptor);
      }
    } catch {
      parts.push(`(new file: ${rel})`);
    }
  }
  const combined = parts.join("\n\n").trim();
  const diffExcerpt =
    combined.length > maxChars
      ? `${combined.slice(0, maxChars)}\n... (diff 已截断，共 ${combined.length} 字符，请直接读取 worktree 文件核查)`
      : combined;
  return { changedFiles, diffExcerpt };
}

export interface WorktreeSafetyItem {
  role: WorktreeRole;
  path: string;
  branch: string;
  exists: boolean;
  hasUncommittedChanges: boolean;
  unmergedCommits: number;
}

export async function inspectWorktreeSafety(
  projectRoot: string,
  role: WorktreeRole,
  wt: WorkflowWorktreeInfo,
): Promise<WorktreeSafetyItem> {
  const exists = Boolean(wt.path && fs.existsSync(wt.path));
  let hasUncommittedChanges = false;
  let unmergedCommits = 0;

  if (exists) {
    const st = await runGit(["-C", wt.path, "status", "--porcelain"]);
    hasUncommittedChanges = Boolean(st.ok && st.stdout.trim().length > 0);
  }
  if (wt.branch && wt.baseCommit) {
    const countRes = await runGit([
      "-C",
      projectRoot,
      "rev-list",
      "--count",
      `${wt.baseCommit}..${wt.branch}`,
    ]);
    if (countRes.ok && /^\d+$/.test(countRes.stdout)) {
      unmergedCommits = Number(countRes.stdout);
    }
  }

  return {
    role,
    path: wt.path,
    branch: wt.branch,
    exists,
    hasUncommittedChanges,
    unmergedCommits,
  };
}

export async function cleanupWorktreesForRun(
  run: WorkflowRunState,
  options?: { force?: boolean },
): Promise<{
  ok: boolean;
  requiresConfirmation?: boolean;
  warnings: string[];
  removedRoles: WorktreeRole[];
  safety: WorktreeSafetyItem[];
}> {
  const roles: WorktreeRole[] = ["backend", "frontend"];
  const safety: WorktreeSafetyItem[] = [];
  const warnings: string[] = [];

  for (const role of roles) {
    const wt = run.worktrees[role];
    if (!wt || wt.status !== "active") continue;
    const item = await inspectWorktreeSafety(run.projectRoot, role, wt);
    safety.push(item);
    if (item.hasUncommittedChanges) {
      warnings.push(`${role} worktree（${item.path}）存在未提交改动`);
    }
    if (item.unmergedCommits > 0) {
      warnings.push(`${role} 分支（${item.branch}）存在 ${item.unmergedCommits} 个相对基准未合并提交`);
    }
  }

  if (warnings.length > 0 && !options?.force) {
    return {
      ok: false,
      requiresConfirmation: true,
      warnings,
      removedRoles: [],
      safety,
    };
  }

  const removedRoles: WorktreeRole[] = [];
  for (const role of roles) {
    const wt = run.worktrees[role];
    if (!wt || wt.status !== "active") continue;
    if (fs.existsSync(wt.path)) {
      const rmArgs = options?.force
        ? ["-C", run.projectRoot, "worktree", "remove", "--force", wt.path]
        : ["-C", run.projectRoot, "worktree", "remove", wt.path];
      const res = await runGit(rmArgs);
      if (!res.ok) {
        return {
          ok: false,
          warnings: [...warnings, `移除 ${role} worktree 失败：${res.stderr || res.stdout}`],
          removedRoles,
          safety,
        };
      }
    }
    wt.status = "cleaned";
    removedRoles.push(role);
  }

  await runGit(["-C", run.projectRoot, "worktree", "prune"]);
  return {
    ok: true,
    warnings,
    removedRoles,
    safety,
  };
}
