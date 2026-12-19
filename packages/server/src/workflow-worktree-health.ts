import fs from "node:fs";
import path from "node:path";
import { isUtf8 } from "node:buffer";
import type {
  ChangedFile, CommitInfo, RunWorktreesResponse, TrunkCommit, WorkflowRunState, WorkflowRunView,
  WorktreeCleanupResponse, WorktreeDiffResponse, WorktreeItem, WorktreeOrphan, WorktreeOverviewResponse,
  WorktreeProjectSnapshot, WorktreeRole,
} from "@chat-sop/sop-kernel";
import { repositoryRelativePath, safeWorktreePath, workflowPathAllowed } from "./workflow-contract.js";
import { createWorkflowProposalResolver, toWorkflowRunView } from "./workflow-proposal-resolver.js";
import {
  inspectWorktreeSafety, managedRoleParent, removeEmptyWorktreeDir, resolveDefaultWorktreeBaseDir,
  WorktreeCleanupConfirmations,
} from "./workflow-worktree.js";
import {
  boundedGitDiff, canonicalProjectPath, cleanupConfirmationRequired, cleanupTargetChanged,
  forbiddenWorktreePath, GIT_DIFF_FLAGS, gitCommit, gitCount,
  gitMainRef, gitProbeFailed, gitStatus, gitWorktreeRegistrations, invalidWorktreeArgument,
  isPathInside, managedWorktreePath, parseCommits, probeWorktreeGit, verifyLinkedWorktree, verifyWorktreeTopLevel,
  WORKTREE_DIFF_LIMIT, WorktreeRequestError, worktreePathsOverlap, type GitWorktreeRegistration,
} from "./workflow-worktree-git.js";

const ROLES = ["backend", "frontend"] as const;
const LIVE_STATUSES = new Set(["pending", "running", "waiting_gate", "paused", "awaiting_final_review"]);
const TERMINAL_STATUSES = new Set(["done", "stopped", "failed"]);

interface ProjectRuns {
  root: string;
  slug: string;
  runs: WorkflowRunState[];
  sharedManagedDirectory: boolean;
}

interface WorktreeChanges {
  status: string[];
  files: ChangedFile[];
}

interface EmptyWorktreeCleanupResponse {
  ok: true;
  removedCount: number;
  removedPaths: string[];
  skippedCount: number;
  warnings: string[];
}

function errorMessage(error: unknown): string {
  return error instanceof WorktreeRequestError ? error.message : "读取工作树目录或 Git 状态失败。";
}

function activePaths(runs: Iterable<WorkflowRunState>): Set<string> {
  const active = new Set<string>();
  for (const run of runs) {
    for (const role of ROLES) {
      const tree = run.worktrees[role];
      if (tree?.status === "active") active.add(path.resolve(tree.path));
    }
  }
  return active;
}

function rootExists(directory: string): boolean {
  return fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() === true;
}

function isEmptyDirectory(directory: string): boolean {
  try {
    return rootExists(directory) && fs.readdirSync(directory).length === 0;
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

function assertBaseCommit(hash: string) {
  if (!/^[a-f0-9]{40,64}$/.test(hash)) throw gitProbeFailed();
}

function checkedFile(root: string, rel: string): string {
  try {
    const file = safeWorktreePath(root, rel);
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isDirectory()) throw forbiddenWorktreePath();
    return file;
  } catch {
    throw forbiddenWorktreePath();
  }
}

async function openUntracked(root: string, relative: string) {
  const file = checkedFile(root, relative);
  const before = await fs.promises.lstat(file);
  if (!before.isFile()) throw forbiddenWorktreePath();
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
        await fs.promises.realpath(file) !== file) throw forbiddenWorktreePath();
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function untrackedLineCount(root: string, relative: string): Promise<number | null> {
  let handle;
  try {
    handle = await openUntracked(root, relative);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let lastByte: number | undefined;
    let lines = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      const bytes = chunk as Buffer;
      if (bytes.includes(0)) return null;
      decoder.decode(bytes, { stream: true });
      for (const byte of bytes) if (byte === 10) lines += 1;
      lastByte = bytes.at(-1);
    }
    decoder.decode();
    return lines + Number(lastByte !== undefined && lastByte !== 10);
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

function parseNumstat(counts: string): Map<string, [number | null, number | null]> {
  const stats = new Map<string, [number | null, number | null]>();
  for (const entry of counts.split("\0").filter(Boolean)) {
    const match = /^([\d-]+)\t([\d-]+)\t([\s\S]*)$/.exec(entry);
    if (!match) throw gitProbeFailed();
    const [, additions, deletions, file] = match;
    stats.set(file, [additions === "-" ? null : Number(additions), deletions === "-" ? null : Number(deletions)]);
  }
  return stats;
}

async function worktreeChanges(root: string, base: string, allowed: (file: string) => boolean): Promise<WorktreeChanges> {
  assertBaseCommit(base);
  const [status, names, counts] = await Promise.all([
    gitStatus(root),
    probeWorktreeGit(root, "diff", ...GIT_DIFF_FLAGS, "--name-status", "-z", base, "--"),
    probeWorktreeGit(root, "diff", ...GIT_DIFF_FLAGS, "--numstat", "-z", base, "--"),
  ]);
  const stats = parseNumstat(counts);
  const changed = new Map<string, ChangedFile>();
  const namesAndStatuses = names.split("\0").filter(Boolean);
  if (namesAndStatuses.length % 2 !== 0) throw gitProbeFailed();
  for (let index = 0; index < namesAndStatuses.length; index += 2) {
    const [kind, file] = namesAndStatuses.slice(index, index + 2);
    if (!allowed(file)) continue;
    const [additions, deletions] = stats.get(file) ?? [null, null];
    changed.set(file, { path: file, status: kind === "A" || kind === "D" ? kind : "M", additions, deletions });
  }
  for (const entry of status) {
    if (!entry.startsWith("?? ")) continue;
    const file = entry.slice(3);
    if (!allowed(file)) continue;
    const additions = await untrackedLineCount(root, file);
    changed.set(file, { path: file, status: "?", additions, deletions: additions === null ? null : 0 });
  }
  return { status, files: [...changed.values()].sort((a, b) => a.path.localeCompare(b.path)) };
}

function collectOrphans(
  project: ProjectRuns,
  base: string,
  registrations: GitWorktreeRegistration[],
  active: Set<string>,
  live: Set<string>,
): WorktreeOrphan[] {
  const registered = new Set(registrations.map((record) => record.path));
  const orphans: WorktreeOrphan[] = [];
  for (const record of registrations) {
    if (!record.bare && !active.has(record.path) && managedWorktreePath(base, project.slug, project.root, record.path, true)) {
      orphans.push({ kind: "untracked_git_worktree", path: record.path, branch: record.branch });
    }
  }

  const managed = path.join(base, project.slug);
  if (!project.sharedManagedDirectory && isPathInside(base, managed) && rootExists(managed) && fs.realpathSync(managed) === managed) {
    for (const run of fs.readdirSync(managed, { withFileTypes: true })) {
      if (!run.isDirectory() || !run.name.startsWith("wf_")) continue;
      const runDir = path.join(managed, run.name);
      for (const candidate of [runDir, ...ROLES.map((role) => path.join(runDir, role))]) {
        if (!active.has(candidate) &&
            ![...registered, ...live].some((entry) => worktreePathsOverlap(candidate, entry)) &&
            managedWorktreePath(base, project.slug, project.root, candidate) &&
            isEmptyDirectory(candidate)) {
          orphans.push({ kind: "empty_residual_dir", path: candidate, branch: null });
        }
      }
    }
  }
  return orphans.sort((a, b) => a.path.localeCompare(b.path));
}

export class WorkflowWorktreeHealth {
  private readonly probing = new Map<string, Promise<WorktreeProjectSnapshot>>();
  private readonly cleaning = new Map<string, string[]>();
  private readonly pendingPaths = new Set<string>();
  readonly confirmations: WorktreeCleanupConfirmations;

  constructor(
    private readonly readRuns: () => Iterable<WorkflowRunState>,
    private readonly getDeniedPaths: () => string[] = () => [],
    private readonly base = resolveDefaultWorktreeBaseDir(),
    private readonly worktreesInUse: (targets: string[]) => boolean = () => false,
  ) {
    this.confirmations = new WorktreeCleanupConfirmations(getDeniedPaths, (root, parent, registrations) => {
      return this.emptyResidualPaths(root, registrations).has(parent) && !this.worktreesInUse([parent]);
    });
  }

  async withCleanup<T>(root: string, paths: string[], action: () => Promise<T>): Promise<T> {
    const key = canonicalProjectPath(root);
    const targets = paths.map(canonicalProjectPath);
    if (this.isCleaning(key, targets)) throw new WorktreeRequestError(409, "WORKTREE_BUSY", "该项目或目标路径正在清理工作树。");
    this.cleaning.set(key, targets);
    try {
      if (this.worktreesInUse(targets)) throw new WorktreeRequestError(409, "WORKTREE_BUSY", "目标工作树有正在启动或尚未退出的长任务。");
      return await action();
    } finally {
      this.probing.delete(key);
      this.cleaning.delete(key);
    }
  }

  isCleaning(root: string, writableRoots: string[] = []): boolean {
    return this.cleaning.has(canonicalProjectPath(root)) || [...this.cleaning.values()].some((targets) =>
      writableRoots.some((directory) => targets.some((target) => worktreePathsOverlap(directory, target))));
  }

  reserve(paths: string[]): () => void {
    for (const target of paths) this.pendingPaths.add(path.resolve(target));
    return () => { for (const target of paths) this.pendingPaths.delete(path.resolve(target)); };
  }

  private orphans(project: ProjectRuns, registrations: GitWorktreeRegistration[]): WorktreeOrphan[] {
    const runs = [...this.readRuns()];
    const active = activePaths(runs);
    const live = activePaths(runs.filter((run) => LIVE_STATUSES.has(run.status)));
    for (const target of this.pendingPaths) {
      active.add(target);
      live.add(target);
    }
    return collectOrphans(project, this.base, registrations, active, live);
  }

  private emptyResidualPaths(root: string, registrations: GitWorktreeRegistration[]): Set<string> {
    const project = this.projects().get(root);
    const orphans = project ? this.orphans(project, registrations) : [];
    return new Set(orphans.filter((entry) => entry.kind === "empty_residual_dir").map((entry) => entry.path));
  }

  private projects(): Map<string, ProjectRuns> {
    const projects = new Map<string, ProjectRuns>();
    const slugCounts = new Map<string, number>();
    for (const run of this.readRuns()) {
      const root = canonicalProjectPath(run.projectRoot);
      let project = projects.get(root);
      if (!project) {
        project = { root, slug: run.projectSlug, runs: [], sharedManagedDirectory: false };
        projects.set(root, project);
        slugCounts.set(project.slug, (slugCounts.get(project.slug) ?? 0) + 1);
      }
      project.runs.push(run);
    }
    for (const project of projects.values()) project.sharedManagedDirectory = slugCounts.get(project.slug)! > 1;
    return projects;
  }

  private findProject(projects: Map<string, ProjectRuns>, root: unknown): ProjectRuns {
    if (typeof root !== "string" || !path.isAbsolute(root) || root.includes("\0")) {
      throw invalidWorktreeArgument("projectRoot 必须为绝对路径。");
    }
    const project = projects.get(canonicalProjectPath(root));
    if (!project) throw forbiddenWorktreePath();
    return project;
  }

  private findRun(runId: string): WorkflowRunState {
    for (const run of this.readRuns()) if (run.runId === runId) return run;
    throw new WorktreeRequestError(404, "RUN_NOT_FOUND", "工作流不存在。");
  }

  private terminalPathAbsent(run: WorkflowRunState, target: string): boolean {
    return TERMINAL_STATUSES.has(run.status) && !fs.lstatSync(target, { throwIfNoEntry: false }) &&
      managedWorktreePath(this.base, run.projectSlug, canonicalProjectPath(run.projectRoot), target, true);
  }

  async reconcileTerminalWorktrees(persist: (run: WorkflowRunState) => void): Promise<void> {
    for (const project of this.projects().values()) {
      try {
        const candidates = project.runs.flatMap((run) => {
          const paths = ROLES.flatMap((role) => {
            const tree = run.worktrees[role];
            try {
              return tree?.status === "active" && this.terminalPathAbsent(run, tree.path) ? [{ role, path: tree.path }] : [];
            } catch { return []; }
          });
          return paths.length ? [{ runId: run.runId, paths }] : [];
        });
        if (!candidates.length || this.isCleaning(project.root)) continue;
        await verifyWorktreeTopLevel(project.root);
        const registered = new Set((await gitWorktreeRegistrations(project.root)).map((record) => record.path));
        const latest = new Map([...this.readRuns()].map((run) => [run.runId, run]));
        for (const { runId, paths } of candidates) {
          const run = latest.get(runId);
          if (!run || run.projectSlug !== project.slug || canonicalProjectPath(run.projectRoot) !== project.root) continue;
          const cleaned = paths.flatMap(({ role, path: target }) => {
            const tree = run.worktrees[role];
            if (tree?.status !== "active" || tree.path !== target || registered.has(target) ||
                this.isCleaning(project.root, [target]) || this.worktreesInUse([target]) ||
                [...this.pendingPaths].some((pending) => worktreePathsOverlap(pending, target))) return [];
            try { return this.terminalPathAbsent(run, target) ? [tree] : []; } catch { return []; }
          });
          if (!cleaned.length) continue;
          const { revision, updatedAt } = run;
          for (const tree of cleaned) tree.status = "cleaned";
          try { persist(run); } catch {
            run.revision = revision;
            run.updatedAt = updatedAt;
            for (const tree of cleaned) tree.status = "active";
            console.warn(`[WorkflowWorktree] Could not persist startup reconciliation for ${runId}.`);
          }
        }
      } catch (error) {
        console.warn(`[WorkflowWorktree] Startup reconciliation skipped for ${project.slug}: ${errorMessage(error)}`);
      }
    }
  }

  private isMissingHistoricalProject(project: ProjectRuns): boolean {
    try {
      if (fs.lstatSync(project.root, { throwIfNoEntry: false }) ||
          !project.runs.every((run) => TERMINAL_STATUSES.has(run.status))) return false;
      const managed = path.join(this.base, project.slug);
      if (!isPathInside(this.base, managed)) return false;
      const stat = fs.lstatSync(managed, { throwIfNoEntry: false });
      if (stat && (!stat.isDirectory() || fs.realpathSync(managed) !== managed || !isEmptyDirectory(managed))) return false;
      return project.runs.every((run) => ROLES.every((role) => {
        const tree = run.worktrees[role];
        return tree?.status !== "active" || this.terminalPathAbsent(run, tree.path);
      }));
    } catch { return false; }
  }

  async overview(projectRoot?: string): Promise<WorktreeOverviewResponse> {
    const known = this.projects();
    const selected = projectRoot === undefined
      ? [...known.values()].filter((project) => !this.isMissingHistoricalProject(project))
      : [this.findProject(known, projectRoot)];
    const projects = await Promise.all(selected.map((project) => this.probe(project)));
    return { generatedAt: new Date().toISOString(), projects };
  }

  async details(runId: string): Promise<RunWorktreesResponse> {
    const run = this.findRun(runId);
    const project = this.findProject(this.projects(), run.projectRoot);
    if (ROLES.every((role) => run.worktrees[role]?.status !== "active")) {
      return { generatedAt: new Date().toISOString(), runId, projectRoot: project.root, items: [], warnings: [] };
    }
    const snapshot = await this.probe(project);
    return {
      generatedAt: new Date().toISOString(), runId, projectRoot: project.root,
      items: snapshot.items.filter((item) => item.runId === runId), warnings: snapshot.warnings,
    };
  }

  private probe(project: ProjectRuns): Promise<WorktreeProjectSnapshot> {
    const running = this.probing.get(project.root);
    if (running) return running;
    const result = this.snapshot(project).finally(() => {
      if (this.probing.get(project.root) === result) this.probing.delete(project.root);
    });
    this.probing.set(project.root, result);
    return result;
  }

  private async snapshot(project: ProjectRuns): Promise<WorktreeProjectSnapshot> {
    const { root, slug } = project;
    const snapshot: WorktreeProjectSnapshot = {
      projectRoot: root, projectSlug: slug,
      mainRepo: { branch: null, headCommit: null, mainDirtyCount: null },
      items: [], trunkCommits: [], orphans: [], warnings: [],
    };
    const warn = (error: unknown) => {
      const message = errorMessage(error);
      if (!snapshot.warnings.includes(message)) snapshot.warnings.push(message);
    };
    let registrations: GitWorktreeRegistration[] | undefined;
    try {
      await verifyWorktreeTopLevel(root);
      registrations = await gitWorktreeRegistrations(root);
    } catch (error) { warn(error); }
    if (registrations) {
      await Promise.all([
        (async () => {
          try {
            const main = await gitMainRef(root);
            if (main) {
              snapshot.mainRepo.headCommit = await gitCommit(root, main.ref);
              snapshot.mainRepo.branch = main.branch;
            } else snapshot.warnings.push("无法确定仓库主干。");
          } catch (error) { warn(error); }
        })(),
        gitStatus(root).then((status) => { snapshot.mainRepo.mainDirtyCount = status.length; }, warn),
      ]);
      try {
        snapshot.orphans = this.orphans(project, registrations);
        if (project.sharedManagedDirectory) snapshot.warnings.push("多个项目共用受管目录名，已略过归属不明的空目录。");
      } catch (error) { warn(error); }
    }

    const resolveProposal = createWorkflowProposalResolver();
    const records = registrations && new Map(registrations.map((record) => [record.path, record]));
    const main = snapshot.mainRepo.headCommit;
    const bases = new Map<string, Promise<TrunkCommit>>();
    const baseFor = (hash: string) => {
      let lookup = bases.get(hash);
      if (!lookup) {
        lookup = (async () => {
          assertBaseCommit(hash);
          const commit = await gitCommit(root, hash);
          let behindMainCount: number | null = null;
          if (main) {
            try { behindMainCount = await gitCount(root, `${hash}..${main.hash}`); } catch (error) { warn(error); }
          }
          return { ...commit, behindMainCount };
        })();
        bases.set(hash, lookup);
      }
      return lookup;
    };
    // Keep the number of live Git processes bounded even for a long project history.
    for (const run of project.runs) {
      if (ROLES.every((role) => run.worktrees[role]?.status !== "active")) continue;
      const view = toWorkflowRunView(run, resolveProposal);
      const pair = await Promise.all(ROLES.map((role) => this.item(view, role, main, records, baseFor, warn)));
      const frontendFiles = new Set(pair[1]?.changedFiles.map((file) => file.path));
      const overlap = pair[0]?.changedFiles.map((file) => file.path).filter((file) => frontendFiles.has(file)) ?? [];
      for (const item of pair) {
        if (!item) continue;
        item.overlappingFiles = overlap;
        snapshot.items.push(item);
      }
    }

    if (main) {
      const known = (await Promise.allSettled(bases.values())).flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
      try {
        const recent = parseCommits(await probeWorktreeGit(root, "log", "-24", "-z", "--topo-order",
          "--format=%H%x00%h%x00%s%x00%cI%x00", main.hash, "--"));
        const byHash = new Map(known.map((commit) => [commit.hash, commit]));
        for (const commit of recent) {
          if (byHash.has(commit.hash)) continue;
          const distance = commit.hash === main.hash ? 0 : await gitCount(root, `${commit.hash}..${main.hash}`);
          byHash.set(commit.hash, { ...commit, behindMainCount: distance });
        }
        const groups = new Map<number, TrunkCommit[]>();
        for (const entry of byHash.values()) {
          const distance = entry.behindMainCount ?? Infinity;
          const group = groups.get(distance) ?? [];
          group.push(entry);
          groups.set(distance, group);
        }
        for (const [, group] of [...groups.entries()].sort(([a], [b]) => a - b)) {
          if (group.length === 1) {
            snapshot.trunkCommits.push(group[0]);
            continue;
          }
          // Distance is monotonic along ancestry. Resolve ties using reachable commit counts,
          // which grow along ancestry even when a base lies outside the main branch.
          const ranked = await Promise.all(group.map(async (commit) => ({
            commit, depth: await gitCount(root, commit.hash),
          })));
          ranked.sort((a, b) => b.depth - a.depth || a.commit.hash.localeCompare(b.commit.hash));
          snapshot.trunkCommits.push(...ranked.map(({ commit }) => commit));
        }
      } catch (error) {
        warn(error);
        snapshot.trunkCommits = [{ ...main, behindMainCount: 0 }, ...known.filter((commit) => commit.hash !== main.hash)];
      }
    }
    return snapshot;
  }

  private async item(
    run: WorkflowRunView, role: WorktreeRole, main: CommitInfo | null,
    records: Map<string, GitWorktreeRegistration> | undefined, baseFor: (hash: string) => Promise<TrunkCommit>,
    warn: (error: unknown) => void,
  ): Promise<WorktreeItem | null> {
    const wt = run.worktrees[role];
    if (wt?.status !== "active") return null;
    const record = records?.get(wt.path);
    let exists = false;
    try {
      exists = rootExists(wt.path);
      if (!exists && records && !record && this.terminalPathAbsent(run, wt.path)) return null;
    } catch (error) { warn(error); }
    const item: WorktreeItem = {
      runId: run.runId, displayTitle: run.displayTitle,
      ...(run.proposalTitle ? { proposalTitle: run.proposalTitle } : {}),
      ...(run.proposalId ? { proposalId: run.proposalId } : {}),
      projectRoomId: run.projectRoomId, runStatus: run.status, stageSubRoomId: run.stages[role]?.activeSubRoomId ?? null,
      runCreatedAt: run.createdAt, runUpdatedAt: run.updatedAt, finalizedAt: run.finalReview?.finalizedAt ?? null,
      role, branch: record?.branch ?? wt.branch, path: wt.path, exists, registeredInGit: Boolean(record),
      baseCommit: null, headCommit: null, aheadCount: null, behindMainCount: null, dirtyCount: null,
      changedFiles: [], overlappingFiles: [], healthState: "stale_dirty",
    };
    if (!item.exists) item.healthState = "missing_dir";
    else if (run.status === "awaiting_final_review") item.healthState = "awaiting_merge";
    else if (["pending", "running", "waiting_gate", "paused"].includes(run.status)) item.healthState = "running";
    await Promise.all([
      baseFor(wt.baseCommit).then(({ behindMainCount, ...commit }) => {
        item.baseCommit = commit;
        item.behindMainCount = behindMainCount;
      }, warn),
      (async () => {
        if (!item.exists) return;
        try {
          this.verifyManagedTree(run, wt.path, record);
          await verifyLinkedWorktree(canonicalProjectPath(run.projectRoot), wt.path);
          const allowed = workflowPathAllowed([wt.path, run.projectRoot], this.getDeniedPaths());
          await Promise.all([
            gitCommit(wt.path, "HEAD").then((head) => { item.headCommit = head; }, warn),
            worktreeChanges(wt.path, wt.baseCommit, allowed).then((changes) => {
              item.dirtyCount = changes.status.length;
              item.changedFiles = changes.files;
            }, warn),
          ]);
        } catch (error) { warn(error); }
      })(),
    ]);
    if (!item.headCommit || !item.baseCommit) return item;
    try {
      item.aheadCount = await gitCount(wt.path, `${item.baseCommit.hash}..${item.headCommit.hash}`);
      if (run.status === "done" && main && item.dirtyCount === 0 && record?.branch === wt.branch && !record.locked) {
        const unmerged = await gitCount(wt.path, `${main.hash}..${item.headCommit.hash}`);
        // An unmerged commit must be preserved even if it has no net file differences.
        item.healthState = unmerged === 0 ? "merged_cleanable" : "awaiting_merge";
        if (item.healthState === "merged_cleanable" && (await gitStatus(wt.path, true)).length) item.healthState = "stale_dirty";
      }
    } catch (error) {
      if (run.status === "done") item.healthState = "stale_dirty";
      warn(error);
    }
    return item;
  }

  private verifyManagedTree(run: WorkflowRunState, target: string, record?: GitWorktreeRegistration): void {
    if (!record || record.bare ||
        !managedWorktreePath(this.base, run.projectSlug, canonicalProjectPath(run.projectRoot), target)) {
      throw forbiddenWorktreePath();
    }
  }

  async diff(runId: string, role: string, file?: string): Promise<WorktreeDiffResponse> {
    if (role !== "backend" && role !== "frontend") throw invalidWorktreeArgument("role 必须为 backend 或 frontend。");
    if (file !== undefined) {
      try { repositoryRelativePath(file); } catch { throw invalidWorktreeArgument("file 必须为仓库内相对路径。"); }
    }
    const run = this.findRun(runId);
    const wt = run.worktrees[role];
    const stat = wt?.status === "active" ? fs.lstatSync(wt.path, { throwIfNoEntry: false }) : undefined;
    if (stat?.isSymbolicLink()) throw forbiddenWorktreePath();
    if (!wt || !stat?.isDirectory()) {
      throw new WorktreeRequestError(404, "WORKTREE_NOT_FOUND", "工作树不存在。");
    }
    const projectRoot = canonicalProjectPath(run.projectRoot);
    await verifyWorktreeTopLevel(projectRoot);
    const records = await gitWorktreeRegistrations(projectRoot);
    this.verifyManagedTree(run, wt.path, records.find((record) => record.path === wt.path));
    await verifyLinkedWorktree(projectRoot, wt.path);
    const allowed = workflowPathAllowed([wt.path, projectRoot], this.getDeniedPaths());
    if (file === undefined) {
      const { files } = await worktreeChanges(wt.path, wt.baseCommit, allowed);
      return renderWorktreeDiff(runId, role, wt.path, wt.baseCommit, files.map((entry) => ({
        path: entry.path, status: entry.status, binary: entry.additions === null && entry.deletions === null,
      })), null);
    }
    if (!allowed(file)) throw forbiddenWorktreePath();
    checkedFile(wt.path, file);
    assertBaseCommit(wt.baseCommit);
    const untracked = await probeWorktreeGit(wt.path, "ls-files", "--others", "--exclude-standard", "-z", "--", file);
    if (untracked.split("\0").includes(file)) {
      return renderWorktreeDiff(runId, role, wt.path, wt.baseCommit, [{ path: file, status: "?" }], file);
    }
    const stats = await probeWorktreeGit(wt.path, "diff", ...GIT_DIFF_FLAGS, "--numstat", "-z", wt.baseCommit, "--", file);
    const counts = parseNumstat(stats).get(file);
    if (!counts) {
      throw new WorktreeRequestError(404, "FILE_NOT_CHANGED", "该文件不在当前改动清单。");
    }
    return renderWorktreeDiff(runId, role, wt.path, wt.baseCommit, [{
      path: file, status: "M", binary: counts[0] === null && counts[1] === null,
    }], file);
  }

  async cleanupEmptyDirs(root: unknown): Promise<EmptyWorktreeCleanupResponse> {
    const project = this.findProject(this.projects(), root);
    return this.withCleanup(project.root, [], async () => {
      const result: EmptyWorktreeCleanupResponse = { ok: true, removedCount: 0, removedPaths: [], skippedCount: 0, warnings: [] };
      if (project.sharedManagedDirectory) {
        result.warnings.push("多个项目共用受管目录名，已略过归属不明的空目录。");
        return result;
      }
      await verifyWorktreeTopLevel(project.root);
      const initial = this.orphans(project, await gitWorktreeRegistrations(project.root))
        .filter((entry) => entry.kind === "empty_residual_dir");
      if (!initial.length) return result;
      const parents = new Map<string, fs.Stats>();
      const candidates = initial.map(({ path: target }) => {
        const parent = managedRoleParent(this.base, project.slug, target);
        const stat = parent ? fs.lstatSync(parent, { throwIfNoEntry: false }) : undefined;
        if (parent && stat?.isDirectory()) parents.set(parent, stat);
        return { target, identity: fs.lstatSync(target, { throwIfNoEntry: false }) };
      });
      const registrations = await gitWorktreeRegistrations(project.root);
      const removed = new Set<string>();
      const remove = (target: string, identity: fs.Stats | undefined, allowed: Set<string>) => {
        if (!identity?.isDirectory() || !allowed.has(target) || this.worktreesInUse([target])) return false;
        try {
          if (!removeEmptyWorktreeDir(this.base, project.slug, project.root, target, identity)) return false;
          removed.add(target);
          return true;
        } catch {
          throw new WorktreeRequestError(500, "CLEANUP_FAILED", "无法移除空目录，请刷新并核对剩余目录。");
        }
      };
      const eligible = this.emptyResidualPaths(project.root, registrations);
      for (const { target, identity } of candidates) {
        if (!remove(target, identity, eligible)) result.skippedCount += 1;
      }
      if (parents.size) {
        const emptyParents = this.emptyResidualPaths(project.root, registrations);
        for (const [parent, identity] of parents) remove(parent, identity, emptyParents);
      }
      result.removedPaths = [...removed];
      result.removedCount = removed.size;
      return result;
    });
  }

  async cleanupOrphan(root: unknown, target: unknown, force?: boolean, confirmationId?: string): Promise<WorktreeCleanupResponse> {
    if (typeof target !== "string" || !path.isAbsolute(target) || target.includes("\0") || path.resolve(target) !== target) {
      throw invalidWorktreeArgument("targetPath 必须为规范化的绝对路径。");
    }
    const project = this.findProject(this.projects(), root);
    const managed = path.join(this.base, project.slug);
    if (!isPathInside(managed, target) || worktreePathsOverlap(project.root, target)) throw forbiddenWorktreePath();
    return this.withCleanup(project.root, [target], async () => {
      const identity = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!identity) throw cleanupTargetChanged();
      if (!managedWorktreePath(this.base, project.slug, project.root, target) || !identity.isDirectory()) throw forbiddenWorktreePath();
      const parent = managedRoleParent(this.base, project.slug, target);
      const parentIdentity = parent ? fs.lstatSync(parent, { throwIfNoEntry: false }) : undefined;
      await verifyWorktreeTopLevel(project.root);
      const registrations = await gitWorktreeRegistrations(project.root);
      const orphan = this.orphans(project, registrations)
        .find((entry) => entry.path === target);
      if (!orphan) throw cleanupTargetChanged();
      const currentRegistrations = await gitWorktreeRegistrations(project.root);
      const warnings: string[] = [];
      const safety = orphan.kind === "untracked_git_worktree"
        ? await inspectWorktreeSafety(project.root, "backend", {
          path: target, branch: orphan.branch ?? "", baseCommit: "", status: "active",
        })
        : undefined;
      if (safety) {
        warnings.push("该 Git 工作树没有关联的工作流，请确认后单独移除。");
        if (safety.hasUncommittedChanges) warnings.push("该工作树存在未提交改动或被忽略的本地文件。");
        if (safety.unmergedCommits) warnings.push(`该工作树存在 ${safety.unmergedCommits} 个尚未合入主干的提交。`);
      }
      const current = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!current || current.dev !== identity.dev || current.ino !== identity.ino ||
          (safety && (current.dev !== safety.directory?.dev || current.ino !== safety.directory.ino)) ||
          !managedWorktreePath(this.base, project.slug, project.root, target)) throw cleanupTargetChanged();
      const registeredHead = (entries: GitWorktreeRegistration[]) => entries.find((entry) => entry.path === target)?.head;
      if (registeredHead(registrations) !== registeredHead(currentRegistrations)) throw cleanupTargetChanged();
      const targetIdentity = JSON.stringify([identity.dev, identity.ino, orphan.kind, orphan.branch]);
      const authorization = this.confirmations.authorize({
        key: JSON.stringify(["orphan", project.root, target]),
        identity: targetIdentity,
        fingerprint: safety?.fingerprint ?? targetIdentity,
      }, force === true, orphan.kind === "untracked_git_worktree", confirmationId);
      if (!authorization.authorized) throw cleanupConfirmationRequired(authorization.confirmationId, warnings);

      const assertUnchanged = safety ? await safety.recheckForRemoval?.() : undefined;
      const nextProject = this.projects().get(project.root);
      if (!nextProject || !this.orphans(nextProject, currentRegistrations)
        .some((entry) => entry.path === target && entry.kind === orphan.kind && entry.branch === orphan.branch)) throw cleanupTargetChanged();
      if (safety) {
        if (!assertUnchanged || !managedWorktreePath(this.base, project.slug, project.root, target)) throw cleanupTargetChanged();
        await assertUnchanged();
      }
      try {
        if (orphan.kind === "empty_residual_dir") fs.rmdirSync(target);
        else await probeWorktreeGit(project.root, "worktree", "remove", ...(safety?.hasUncommittedChanges ? ["--force"] : []), "--", target);
      } catch (error) {
        if (error instanceof WorktreeRequestError && error.status === 504) throw error;
        throw new WorktreeRequestError(500, "CLEANUP_FAILED", "无法定向移除工作树，请刷新并核对状态。");
      }
      if (parent && parentIdentity?.isDirectory()) {
        try {
          if (isEmptyDirectory(parent)) {
            const registrations = await gitWorktreeRegistrations(project.root);
            if (this.confirmations.canReclaimParent(project.root, parent, registrations)) {
              removeEmptyWorktreeDir(this.base, project.slug, project.root, parent, parentIdentity);
            }
          }
        } catch { warnings.push("工作树已移除，空父目录回收失败，请刷新后重试。"); }
      }
      return { ok: true, removedPath: target, kind: orphan.kind, warnings };
    });
  }
}

async function untrackedPatch(root: string, file: string, limit: number) {
  const handle = await openUntracked(root, file);
  try {
    const bytes = Buffer.alloc(limit + 4);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const truncated = (await handle.stat()).size > limit;
    const content = bytes.subarray(0, bytesRead);
    if (content.includes(0) || (!truncated && !isUtf8(content))) {
      return { buffer: Buffer.alloc(0), truncated: false, binary: true };
    }
    const text = new TextDecoder().decode(content, { stream: truncated });
    const finalNewline = text.endsWith("\n");
    const lines = text ? (finalNewline ? text.slice(0, -1) : text).split("\n") : [];
    const quoted = (name: string) => /[\s"\\]/u.test(name) ? JSON.stringify(name) : name;
    const target = quoted(`b/${file}`);
    const header = `diff --git ${quoted(`a/${file}`)} ${target}\nnew file mode 100644\n`;
    const patch = lines.length
      ? `${header}--- /dev/null\n+++ ${target}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}\n`).join("")}${!finalNewline && !truncated ? "\\ No newline at end of file\n" : ""}`
      : header;
    return { buffer: Buffer.from(patch), truncated, binary: false };
  } finally {
    await handle.close();
  }
}

async function renderWorktreeDiff(
  runId: string, role: WorktreeRole, root: string, base: string,
  files: (Pick<ChangedFile, "path" | "status"> & { binary?: boolean })[],
  file: string | null,
): Promise<WorktreeDiffResponse> {
  let binary = false;
  let truncated = false;
  const parts: string[] = [];
  let remaining = WORKTREE_DIFF_LIMIT;
  for (const entry of files) {
    try { checkedFile(root, entry.path); } catch (error) {
      if (file !== null) throw error;
      continue;
    }
    if (entry.binary) {
      binary = true;
      continue;
    }
    if (remaining <= 0) { truncated = true; break; }
    const result = entry.status === "?"
      ? await untrackedPatch(root, entry.path, remaining)
      : await boundedGitDiff(root, ["diff", ...GIT_DIFF_FLAGS, "--no-color", "--src-prefix=a/", "--dst-prefix=b/",
        base, "--", entry.path], remaining);
    if (("binary" in result && result.binary === true) || result.buffer.includes(0) ||
        (!result.truncated && !isUtf8(result.buffer))) {
      binary = true;
      continue;
    }
    const limit = Math.min(remaining, result.buffer.length);
    // Reserve bytes for replacement characters if Git emits a non-UTF-8 path or legacy-encoded text.
    const decoded = new TextDecoder().decode(result.buffer.subarray(0, limit), {
      stream: result.truncated || result.buffer.length > limit,
    });
    let bytes = 0;
    let end = 0;
    for (const character of decoded) {
      bytes += Buffer.byteLength(character);
      if (bytes > remaining) break;
      end += character.length;
    }
    remaining -= Buffer.byteLength(decoded.slice(0, end));
    parts.push(decoded.slice(0, end));
    truncated ||= result.truncated || result.buffer.length > limit || end < decoded.length;
    if (truncated) break;
  }
  return { runId, role, file, diff: parts.join(""), truncated, binary };
}
