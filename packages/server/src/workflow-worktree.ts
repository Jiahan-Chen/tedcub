import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { WorkflowRunState, WorkflowWorktreeInfo } from "@chat-sop/sop-kernel";
import { sanitizeProjectSlug } from "./workflow-store.js";
import { contractChangedFiles, readWorkflowGit, safeWorktreePath, workflowPathAllowed } from "./workflow-contract.js";

import {
  canonicalProjectPath, cleanupConfirmationRequired, cleanupTargetChanged, forbiddenWorktreePath, GIT_DIFF_FLAGS,
  gitCommit, gitCount, gitMainRef, gitProbeFailed, gitStatus, gitWorktreeRegistrations, isPathInside,
  managedWorktreePath, probeWorktreeGit, verifyLinkedWorktree, verifyWorktreeTopLevel, WorktreeRequestError,
  worktreePathsOverlap, type GitWorktreeRegistration,
} from "./workflow-worktree-git.js";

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
  directory: { dev: number; ino: number } | null;
  identity: string;
  fingerprint: string;
  recheckForRemoval?: () => Promise<() => Promise<void>>;
}

interface CleanupTargetSnapshot {
  key: string;
  identity: string;
  fingerprint: string;
}

export class WorktreeCleanupConfirmations {
  private readonly pending = new Map<string, CleanupTargetSnapshot & { expiresAt: number }>();

  constructor(
    readonly getDeniedPaths: () => string[] = () => [],
    readonly canReclaimParent: (root: string, parent: string, registrations: GitWorktreeRegistration[]) => boolean =
      (_root, parent, registrations) => !registrations.some((record) => worktreePathsOverlap(parent, record.path)),
  ) {}

  authorize(target: CleanupTargetSnapshot, force: boolean, hasRisk: boolean, confirmationId?: string):
    { authorized: true } | { authorized: false; confirmationId: string } {
    const now = Date.now();
    for (const [id, record] of this.pending) {
      if (record.expiresAt <= now) this.pending.delete(id);
    }
    if (!force && !hasRisk) return { authorized: true };
    if (force && confirmationId) {
      const previous = this.pending.get(confirmationId);
      this.pending.delete(confirmationId);
      if (previous?.key === target.key) {
        if (previous.identity !== target.identity) throw cleanupTargetChanged();
        if (previous.fingerprint === target.fingerprint) return { authorized: true };
      }
    }
    const id = randomUUID();
    this.pending.set(id, { ...target, expiresAt: now + 5 * 60_000 });
    return { authorized: false, confirmationId: id };
  }
}

export function managedRoleParent(base: string, slug: string, target: string): string | undefined {
  const parent = path.dirname(target);
  if (["backend", "frontend"].includes(path.basename(target)) && path.basename(parent).startsWith("wf_") &&
      path.dirname(parent) === path.join(base, slug)) return parent;
}

export function removeEmptyWorktreeDir(
  base: string, slug: string, root: string, target: string, identity: Pick<fs.Stats, "dev" | "ino">,
): boolean {
  try {
    const current = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!current?.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino ||
        !managedWorktreePath(base, slug, root, target) || fs.readdirSync(target).length) return false;
    fs.rmdirSync(target);
    return true;
  } catch (error) {
    if (["ENOENT", "ENOTEMPTY", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

async function captureArchiveSummary(
  root: string, worktree: WorkflowWorktreeInfo, getDeniedPaths: () => string[],
): Promise<NonNullable<WorkflowWorktreeInfo["archiveSummary"]>> {
  const hasBase = /^[a-f0-9]{40,64}$/.test(worktree.baseCommit);
  const [head, changes] = await Promise.allSettled([
    gitCommit(worktree.path, "HEAD"),
    (async () => {
      if (!hasBase) throw gitProbeFailed();
      const [tracked, untracked] = await Promise.all([
        probeWorktreeGit(worktree.path, "diff", ...GIT_DIFF_FLAGS, "--name-only", "-z", worktree.baseCommit, "--"),
        probeWorktreeGit(worktree.path, "ls-files", "--others", "--exclude-standard", "-z"),
      ]);
      const allowed = workflowPathAllowed([worktree.path, root], getDeniedPaths());
      return [...new Set((tracked + untracked).split("\0").filter(Boolean))].sort().filter((file) => {
        if (!allowed(file)) return false;
        try { safeWorktreePath(worktree.path, file); return true; } catch { return false; }
      });
    })(),
  ]);
  const summary: NonNullable<WorkflowWorktreeInfo["archiveSummary"]> = {};
  if (head.status === "fulfilled") {
    summary.headCommit = head.value;
    summary.aheadCount = hasBase ? await gitCount(worktree.path, `${worktree.baseCommit}..${head.value.hash}`).catch(() => null) : null;
  }
  if (changes.status === "fulfilled") {
    summary.changedFileCount = changes.value.length;
    summary.changedFilesSample = changes.value.slice(0, 30);
  }
  return summary;
}

function cleanupFileVersion(stat: fs.BigIntStats | null): string | null {
  return stat && [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function isMissingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function cleanupFileVersions(root: string, rootStat: fs.BigIntStats, status: string[]) {
  const hash = createHash("sha256");
  const deadline = performance.now() + 5_000;
  const versions = new Map([[root, cleanupFileVersion(rootStat)]]);
  const record = async (file: string, mayBeDeleted = false): Promise<void> => {
    if (performance.now() > deadline) throw cleanupTargetChanged();
    const stat = await fs.promises.lstat(file, { bigint: true }).catch((error: unknown) => {
      if (mayBeDeleted && isMissingPath(error)) return null;
      throw error;
    });
    const relative = path.relative(root, file);
    const version = cleanupFileVersion(stat);
    if (versions.has(file) && versions.get(file) !== version) throw cleanupTargetChanged();
    versions.set(file, version);
    hash.update(JSON.stringify([relative, version]));
    if (!stat) return;

    const parent = path.dirname(file);
    if (await fs.promises.realpath(parent) !== parent) throw cleanupTargetChanged();
    for (let dir = parent; !versions.has(dir); dir = path.dirname(dir)) {
      const directory = await fs.promises.lstat(dir, { bigint: true });
      if (!directory.isDirectory()) throw cleanupTargetChanged();
      versions.set(dir, cleanupFileVersion(directory));
    }
    // Ignored directories and dirty submodules may be reported as a single path.
    if (stat.isDirectory()) {
      if (await fs.promises.realpath(file) !== file) throw cleanupTargetChanged();
      for (const entry of (await fs.promises.readdir(file)).sort()) await record(path.join(file, entry));
    }
  };

  try {
    for (const entry of status) {
      const relative = entry.slice(3).replace(/\/$/, "");
      const file = path.resolve(root, relative);
      if (entry[2] !== " " || entry.includes("\uFFFD") || !isPathInside(root, file) ||
          path.relative(root, file).split(path.sep).join("/") !== relative) throw cleanupTargetChanged();
      await record(file, entry.slice(0, 2).includes("D"));
    }
  } catch {
    throw cleanupTargetChanged();
  }

  const BATCH_SIZE = 256;
  const assertUnchanged = async () => {
    // Batch lstat calls to avoid blocking the event loop on large worktrees.
    const deadline = performance.now() + 5_000;
    let batch: Array<[string, string | null]> = [];
    for (const entry of versions) {
      batch.push(entry);
      if (batch.length >= BATCH_SIZE) {
        await processBatch(batch, deadline);
        batch = [];
      }
    }
    if (batch.length > 0) await processBatch(batch, deadline);
  };
  async function processBatch(entries: Array<[string, string | null]>, deadline: number): Promise<void> {
    for (const [file, version] of entries) {
      if (performance.now() > deadline) throw cleanupTargetChanged();
      let current = null;
      try {
        current = cleanupFileVersion(fs.lstatSync(file, { bigint: true }));
      } catch (error) {
        if (!isMissingPath(error)) throw cleanupTargetChanged();
      }
      if (current !== version) throw cleanupTargetChanged();
    }
    // Yield to the event loop after each batch.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return { fingerprint: hash.digest("hex"), assertUnchanged };
}

export async function inspectWorktreeSafety(
  projectRoot: string,
  role: WorktreeRole,
  wt: WorkflowWorktreeInfo,
): Promise<WorktreeSafetyItem> {
  const root = canonicalProjectPath(projectRoot);
  await verifyWorktreeTopLevel(root);
  const registered = (await gitWorktreeRegistrations(root))
    .find((record) => record.path === wt.path && !record.bare && record.path !== root);
  const stat = fs.lstatSync(wt.path, { bigint: true, throwIfNoEntry: false });
  if (!stat && !registered) {
    const identity = JSON.stringify([role, wt.path, wt.branch, null]);
    return {
      role, path: wt.path, branch: wt.branch, exists: false, hasUncommittedChanges: false, unmergedCommits: 0,
      directory: null, identity, fingerprint: identity,
    };
  }
  if (!stat?.isDirectory() || !registered || fs.realpathSync(wt.path) !== wt.path ||
      (wt.branch && registered.branch !== wt.branch)) throw cleanupTargetChanged();
  if (!registered.head || registered.locked) throw gitProbeFailed();
  const main = await gitMainRef(root);
  if (!main) throw new WorktreeRequestError(500, "GIT_PROBE_FAILED", "无法确定仓库主干，已停止工作树安全检查。");
  await verifyLinkedWorktree(root, wt.path);
  const [status, mainHead] = await Promise.all([
    gitStatus(wt.path, true),
    gitCommit(root, main.ref),
  ]);
  const hasStagedChanges = status.some((entry) => ![" ", "?", "!"].includes(entry[0]));
  const readStaged = () => hasStagedChanges ? probeWorktreeGit(wt.path, "ls-files", "--stage", "-z") : "";
  const [unmergedCommits, staged] = await Promise.all([
    gitCount(root, `${mainHead.hash}..${registered.head}`),
    readStaged(),
  ]);
  status.sort();
  const files = await cleanupFileVersions(wt.path, stat, status);
  const directory = { dev: Number(stat.dev), ino: Number(stat.ino) };
  const identity = JSON.stringify([role, wt.path, directory, registered.branch]);
  const fingerprint = createHash("sha256").update(JSON.stringify([
    identity, registered.head, main.ref, mainHead.hash, status, files.fingerprint,
  ])).update(staged).digest("hex");
  const recheckForRemoval = async () => {
    try {
      // Git also reports new changes outside the directories visited by the scan.
      const [latestStatus, latestStaged, registrations, latestMain] = await Promise.all([
        gitStatus(wt.path, true), readStaged(), gitWorktreeRegistrations(root), gitCommit(root, main.ref),
      ]);
      const latest = registrations.find((record) => record.path === wt.path);
      if (!latest || latest.locked || latest.head !== registered.head || latest.branch !== registered.branch ||
          latestMain.hash !== mainHead.hash || latestStaged !== staged || latestStatus.length !== status.length ||
          latestStatus.sort().some((entry, index) => entry !== status[index])) throw cleanupTargetChanged();
    } catch {
      throw cleanupTargetChanged();
    }
    return files.assertUnchanged;
  };
  return { role, path: wt.path, branch: wt.branch, exists: true, hasUncommittedChanges: status.length > 0,
    unmergedCommits, directory, identity, fingerprint, recheckForRemoval };
}

export async function cleanupWorktreesForRun(
  run: WorkflowRunState,
  options: {
    worktreeBaseDir?: string;
    confirmations: WorktreeCleanupConfirmations;
    force?: boolean;
    confirmationId?: string;
  },
): Promise<{ removedRoles: WorktreeRole[]; failure?: WorktreeRequestError }> {
  const roles: WorktreeRole[] = ["backend", "frontend"];
  const root = canonicalProjectPath(run.projectRoot);
  const base = options.worktreeBaseDir ?? resolveDefaultWorktreeBaseDir();
  const removedRoles: WorktreeRole[] = [];
  const parents = new Map<string, fs.Stats>();

  const check = async (role: WorktreeRole, worktree: WorkflowWorktreeInfo) => {
    if (!managedWorktreePath(base, run.projectSlug, root, worktree.path, true)) throw forbiddenWorktreePath();
    return inspectWorktreeSafety(root, role, worktree);
  };
  const authorize = (safety: WorktreeSafetyItem[], force: boolean, confirmationId?: string) => {
    const warnings = safety.flatMap((item) => {
      const warnings: string[] = [];
      if (item.hasUncommittedChanges) warnings.push(`${item.role} worktree（${item.path}）存在未提交改动`);
      if (item.unmergedCommits > 0) warnings.push(`${item.role} 分支（${item.branch}）存在 ${item.unmergedCommits} 个尚未合入主干的提交`);
      return warnings;
    });
    const authorization = options.confirmations.authorize({
      key: JSON.stringify(["run", root, run.runId]),
      identity: JSON.stringify(safety.map((item) => item.identity)),
      fingerprint: JSON.stringify(safety.map((item) => item.fingerprint)),
    }, force, warnings.length > 0, confirmationId);
    if (!authorization.authorized) throw cleanupConfirmationRequired(authorization.confirmationId, warnings);
  };

  try {
    const active = roles.flatMap((role) => {
      const worktree = run.worktrees[role];
      return worktree?.status === "active" ? [{ role, worktree }] : [];
    });
    if (!active.length) return { removedRoles };
    const safety = await Promise.all(active.map(({ role, worktree }) => check(role, worktree)));
    if (options.force && safety.every((item) => !item.exists)) throw cleanupTargetChanged();
    authorize(safety, options.force === true, options.confirmationId);

    for (const [index, { role, worktree }] of active.entries()) {
      const previous = safety[index];
      const verify = (current: WorktreeSafetyItem) => {
        if (current.identity !== previous.identity) throw cleanupTargetChanged();
        if (current.fingerprint !== previous.fingerprint) authorize([current, ...safety.slice(index + 1)], true);
      };
      if (index > 0) verify(await check(role, worktree));
      const parent = managedRoleParent(base, run.projectSlug, worktree.path);
      const parentIdentity = parent ? fs.lstatSync(parent, { throwIfNoEntry: false }) : undefined;
      const archive = previous.exists ? await captureArchiveSummary(root, worktree, options.confirmations.getDeniedPaths) : undefined;
      const current = await check(role, worktree);
      verify(current);

      const assertUnchanged = await current.recheckForRemoval?.();
      const stat = fs.lstatSync(worktree.path, { throwIfNoEntry: false });
      if (current.directory) {
        if (!assertUnchanged || !stat || stat.dev !== current.directory.dev || stat.ino !== current.directory.ino ||
            !managedWorktreePath(base, run.projectSlug, root, worktree.path)) throw cleanupTargetChanged();
        await assertUnchanged();
        try {
          await probeWorktreeGit(root, "worktree", "remove", ...(current.hasUncommittedChanges ? ["--force"] : []), "--", worktree.path);
        } catch (error) {
          if (error instanceof WorktreeRequestError && error.status === 504) throw error;
          throw new WorktreeRequestError(500, "CLEANUP_FAILED", `无法移除 ${role} 工作树，请刷新并核对状态。`);
        }
        worktree.cleanedAt = new Date().toISOString();
        worktree.archiveSummary = { ...archive, mergedIntoMain: current.unmergedCommits === 0 };
      } else if (stat) {
        throw cleanupTargetChanged();
      }
      worktree.status = "cleaned";
      removedRoles.push(role);
      if (parent && parentIdentity?.isDirectory()) parents.set(parent, parentIdentity);
    }

    return { removedRoles };
  } catch (error) {
    return { removedRoles, failure: error instanceof WorktreeRequestError ? error : gitProbeFailed() };
  } finally {
    for (const [parent, identity] of parents) {
      try {
        if (fs.readdirSync(parent).length) continue;
        const registrations = await gitWorktreeRegistrations(root);
        if (!options.confirmations.canReclaimParent(root, parent, registrations)) continue;
        removeEmptyWorktreeDir(base, run.projectSlug, root, parent, identity);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          console.warn(`[WorkflowWorktree] Could not reclaim empty directory for ${run.runId}.`);
        }
      }
    }
  }
}
