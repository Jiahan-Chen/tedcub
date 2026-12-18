import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { CommitInfo, WorktreeError } from "@chat-sop/sop-kernel";

const execGit = promisify(execFile);
export const WORKTREE_DIFF_LIMIT = 65536;
export const GIT_DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--no-renames"] as const;

type WorktreeErrorStatus = 400 | 403 | 404 | 409 | 500 | 504;
export class WorktreeRequestError extends Error {
  constructor(
    readonly status: WorktreeErrorStatus,
    readonly code: string,
    message: string,
    readonly warnings?: string[],
    readonly confirmationId?: string,
  ) {
    super(message);
  }

  toResponse(): WorktreeError {
    return {
      ok: false, code: this.code, message: this.message,
      ...(this.confirmationId ? { requiresConfirmation: true, confirmationId: this.confirmationId } : {}),
      ...(this.warnings ? { warnings: this.warnings } : {}),
    };
  }
}

export function cleanupConfirmationRequired(confirmationId: string, warnings: string[]): WorktreeRequestError {
  return new WorktreeRequestError(409, "CONFIRMATION_REQUIRED", "请核查当前工作树状态后再次确认清理。",
    warnings.length ? warnings : ["此次强制清理缺少有效确认，请重新确认。"], confirmationId);
}

export function cleanupTargetChanged(): WorktreeRequestError {
  return new WorktreeRequestError(409, "TARGET_CHANGED", "工作树目标已消失、变更或转为活跃，请刷新后重试。");
}

export function gitProbeFailed(): WorktreeRequestError {
  return new WorktreeRequestError(500, "GIT_PROBE_FAILED", "无法可靠读取 Git 工作树状态。");
}

export function forbiddenWorktreePath(): WorktreeRequestError {
  return new WorktreeRequestError(403, "PATH_FORBIDDEN", "路径不在允许的项目或工作树范围内。");
}

export function invalidWorktreeArgument(message: string): WorktreeRequestError {
  return new WorktreeRequestError(400, "INVALID_ARGUMENT", message);
}

async function git(root: string, args: string[], maxBuffer: number) {
  // Repository selection and output cannot be redirected by inherited Git environment variables.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return execGit("git", ["--no-pager", "--no-optional-locks", "--literal-pathspecs",
    "-c", "core.fsmonitor=false", "-C", root, ...args], {
    env, encoding: "buffer", maxBuffer, timeout: 5000, killSignal: "SIGKILL",
  });
}

export async function probeWorktreeGit(root: string, ...args: string[]): Promise<string> {
  try {
    return (await git(root, args, 10 * 1024 * 1024)).stdout.toString("utf8");
  } catch (error) {
    if ((error as { killed?: boolean }).killed) {
      throw new WorktreeRequestError(504, "GIT_TIMEOUT", "Git 命令在 5 秒内未完成。");
    }
    throw gitProbeFailed();
  }
}

export async function boundedGitDiff(root: string, args: string[], limit: number) {
  try {
    return { buffer: (await git(root, args, limit + 4)).stdout, truncated: false };
  } catch (error) {
    const failure = error as { code?: string; stdout?: Buffer; killed?: boolean };
    if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && Buffer.isBuffer(failure.stdout)) {
      return { buffer: failure.stdout, truncated: true };
    }
    if (failure.killed) throw new WorktreeRequestError(504, "GIT_TIMEOUT", "Git Diff 在 5 秒内未完成。");
    throw gitProbeFailed();
  }
}

export function isPathInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

export function canonicalProjectPath(root: string): string {
  try { return fs.realpathSync(root); } catch { return path.resolve(root); }
}

export function worktreePathsOverlap(first: string, second: string): boolean {
  return first === second || isPathInside(first, second) || isPathInside(second, first);
}

export function managedWorktreePath(base: string, slug: string, root: string, target: string, allowMissing = false): boolean {
  const absolute = path.resolve(target);
  const managed = path.resolve(base, slug);
  if (absolute !== target || !isPathInside(base, managed) || !isPathInside(managed, absolute) ||
      absolute === root || isPathInside(root, absolute) || isPathInside(absolute, root)) return false;
  try {
    let existing = absolute;
    if (allowMissing) {
      while (!fs.lstatSync(existing, { throwIfNoEntry: false })) existing = path.dirname(existing);
    }
    return fs.realpathSync(existing) === existing;
  } catch { return false; }
}

export interface GitWorktreeRegistration {
  path: string;
  branch: string | null;
  head: string | null;
  bare: boolean;
  locked: boolean;
}

export async function gitWorktreeRegistrations(root: string): Promise<GitWorktreeRegistration[]> {
  const output = await probeWorktreeGit(root, "worktree", "list", "--porcelain", "-z");
  return output.split("\0\0").filter(Boolean).map((record) => {
    const [location, ...fields] = record.split("\0");
    if (!location.startsWith("worktree ")) throw gitProbeFailed();
    return {
      path: location.slice("worktree ".length),
      branch: fields.find((field) => field.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length) ?? null,
      head: fields.find((field) => field.startsWith("HEAD "))?.slice(5) ?? null,
      bare: fields.includes("bare"),
      locked: fields.some((field) => field === "locked" || field.startsWith("locked ")),
    };
  });
}

export async function verifyWorktreeTopLevel(root: string): Promise<void> {
  const topLevel = (await probeWorktreeGit(root, "rev-parse", "--show-toplevel")).replace(/\r?\n$/, "");
  if (fs.realpathSync(topLevel) !== root) throw gitProbeFailed();
}

export async function verifyLinkedWorktree(project: string, tree: string): Promise<void> {
  const commonGitDirectory = (root: string) =>
    probeWorktreeGit(root, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const [projectGit, treeGit] = await Promise.all([commonGitDirectory(project), commonGitDirectory(tree), verifyWorktreeTopLevel(tree)]);
  if (fs.realpathSync(projectGit.replace(/\r?\n$/, "")) !== fs.realpathSync(treeGit.replace(/\r?\n$/, ""))) {
    throw gitProbeFailed();
  }
}

export async function gitMainRef(root: string): Promise<{ branch: string; ref: string } | null> {
  const refs = new Set((await probeWorktreeGit(root, "for-each-ref", "--format=%(refname)",
    "refs/heads/", "refs/remotes/origin/")).trim().split("\n").filter(Boolean));
  const localRef = (branch: string) => ({ branch, ref: `refs/heads/${branch}` });
  if (refs.has("refs/heads/main")) return localRef("main");

  // Unlike for-each-ref, symbolic-ref also reports a default whose target is missing.
  let originHead: string | undefined;
  try {
    originHead = (await git(root, ["symbolic-ref", "--quiet", "--no-recurse", "refs/remotes/origin/HEAD"], 65536))
      .stdout.toString("utf8").trim();
  } catch (error) {
    const failure = error as { code?: number; killed?: boolean };
    if (failure.killed) throw new WorktreeRequestError(504, "GIT_TIMEOUT", "Git 命令在 5 秒内未完成。");
    if (failure.code !== 1) throw gitProbeFailed();
  }
  if (originHead !== undefined) {
    const prefix = "refs/remotes/origin/";
    if (!originHead.startsWith(prefix) || originHead === `${prefix}HEAD`) return null;
    const branch = originHead.slice(prefix.length);
    if (refs.has(`refs/heads/${branch}`)) return localRef(branch);
    return refs.has(originHead) ? { branch, ref: originHead } : null;
  }
  if (refs.has("refs/heads/master")) return localRef("master");
  // A single local non-workflow branch is the remaining unambiguous default.
  const candidates = [...refs].filter((ref) => ref.startsWith("refs/heads/") && !ref.startsWith("refs/heads/tedcub/"));
  return candidates.length === 1 ? localRef(candidates[0].slice("refs/heads/".length)) : null;
}

export function parseCommits(output: string): CommitInfo[] {
  return output.split("\0\0").filter(Boolean).map((record) => {
    const [hash, shortHash, subject, committedAt] = record.split("\0");
    if (!/^[a-f0-9]{40,64}$/.test(hash) || !committedAt) throw gitProbeFailed();
    return { hash, shortHash, subject, committedAt };
  });
}

export async function gitCommit(root: string, revision: string): Promise<CommitInfo> {
  const [commit] = parseCommits(await probeWorktreeGit(root, "log", "-1", "-z", "--format=%H%x00%h%x00%s%x00%cI%x00",
    "--end-of-options", revision, "--"));
  if (!commit) throw gitProbeFailed();
  return commit;
}

export async function gitCount(root: string, range: string): Promise<number> {
  const output = (await probeWorktreeGit(root, "rev-list", "--count", "--end-of-options", range)).trim();
  if (!/^\d+$/.test(output) || !Number.isSafeInteger(Number(output))) throw gitProbeFailed();
  return Number(output);
}

export async function gitStatus(root: string, includeIgnored = false): Promise<string[]> {
  const fields = (await probeWorktreeGit(root, "status", "--porcelain=v1", "-z", "--untracked-files=all",
    "--no-renames", "--ignore-submodules=none", ...(includeIgnored ? ["--ignored=matching"] : []))).split("\0");
  return fields.filter(Boolean);
}
