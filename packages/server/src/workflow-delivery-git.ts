import fs from "node:fs";
import type { WorkflowDeliveryState, WorkflowRunState } from "@chat-sop/sop-kernel";
import { safeWorktreePath } from "./workflow-contract.js";
import {
  canonicalProjectPath, gitMainRef, probeWorktreeGit, verifyLinkedWorktree, verifyWorktreeTopLevel,
} from "./workflow-worktree-git.js";

const fullObjectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const maxEvidenceFiles = 128;
const maxEvidenceBytes = 16 * 1024 * 1024;
type GitEvidence = NonNullable<WorkflowDeliveryState["gitEvidence"]>;

export function deliveryError(statusCode: number, code: string, message: string) {
  return { ok: false, statusCode, code, message } as const;
}

function isSourceBranch(run: WorkflowRunState, branch: string) {
  return Object.values(run.worktrees).some((tree) => tree?.branch === branch);
}

function git(root: string, ...args: string[]) {
  return probeWorktreeGit(root, "--no-replace-objects", ...args);
}

async function getTargetTip(root: string, branch: string) {
  // Match an exact local ref. The caller's branch name is never a Git revision expression.
  const ref = `refs/heads/${branch}`;
  const refs = await git(root, "for-each-ref", "--format=%(objectname) %(refname)", "refs/heads/");
  const tip = refs.split("\n").find((line) => line.endsWith(` ${ref}`))?.split(" ")[0];
  return tip && fullObjectId.test(tip) ? tip : undefined;
}

export async function captureDeliveryGitEvidence(run: WorkflowRunState) {
  try {
    const root = canonicalProjectPath(run.projectRoot);
    await verifyWorktreeTopLevel(root);
    const target = await gitMainRef(root);
    if (!target || !target.ref.startsWith("refs/heads/") || isSourceBranch(run, target.branch)) {
      return deliveryError(503, "GIT_VERIFY_FAILED", "无法确定本地合入目标分支。");
    }
    const targetTip = await getTargetTip(root, target.branch);
    if (!targetTip) return deliveryError(503, "GIT_VERIFY_FAILED", "无法确定本地合入目标分支的提交。");
    const files: GitEvidence["files"] = [];
    let fileCount = 0;
    let byteCount = 0;
    let capturedBytes = 0;
    let truncated = false;
    let complete = true;
    for (const role of ["backend", "frontend"] as const) {
      const tree = run.worktrees[role];
      if (!tree && (role === "backend" ? run.options.skipBackend : run.options.skipFrontend)) continue;
      if (!tree || tree.status !== "active" || !fs.existsSync(tree.path) || !fullObjectId.test(tree.baseCommit)) {
        complete = false;
        continue;
      }
      let branch: string;
      try {
        await verifyLinkedWorktree(root, tree.path);
        branch = (await git(tree.path, "rev-parse", "--symbolic-full-name", "HEAD")).trim();
      } catch {
        complete = false;
        continue;
      }
      if (branch !== `refs/heads/${tree.branch}`) {
        complete = false;
        continue;
      }
      const [tracked, untracked] = await Promise.all([
        git(tree.path, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", tree.baseCommit, "--"),
        git(tree.path, "ls-files", "--others", "--exclude-standard", "-z"),
      ]);
      const paths = new Set((tracked + untracked).split("\0").filter(Boolean));
      fileCount += paths.size;
      const regularFiles: Array<{ path: string; mode: "100644" | "100755" }> = [];
      for (const relative of paths) {
        let filename: string;
        try {
          if (relative.includes("\uFFFD")) throw new Error("Unrepresentable Git path");
          filename = safeWorktreePath(tree.path, relative);
        } catch {
          complete = false;
          continue;
        }
        const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
        if (stat?.isFile()) byteCount += stat.size;
        if (files.length + regularFiles.length >= maxEvidenceFiles ||
            (stat?.isFile() && capturedBytes + stat.size > maxEvidenceBytes)) {
          truncated = true;
          continue;
        }
        if (!stat) {
          files.push({ role, path: relative, blob: null });
        } else if (stat.isFile()) {
          capturedBytes += stat.size;
          regularFiles.push({ path: relative, mode: stat.mode & 0o100 ? "100755" : "100644" });
        } else {
          complete = false;
        }
      }
      if (regularFiles.length) {
        const blobs = (await git(tree.path, "hash-object", "--no-filters", "--",
          ...regularFiles.map((file) => file.path))).trim().split("\n");
        if (blobs.length !== regularFiles.length || !blobs.every((blob) => fullObjectId.test(blob))) {
          return deliveryError(503, "GIT_VERIFY_FAILED", "无法记录待合入文件的 Git 内容。");
        }
        files.push(...regularFiles.map((file, index) => ({ ...file, role, blob: blobs[index] })));
      }
    }
    return {
      ok: true as const, targetBranch: target.branch,
      gitEvidence: { targetTip, files, fileCount, byteCount, truncated, complete: complete && !truncated },
    };
  } catch {
    return deliveryError(503, "GIT_VERIFY_FAILED", "无法记录本次合入的 Git 证据。");
  }
}

type EvidenceFile = GitEvidence["files"][number];

async function matchingFiles(root: string, revision: string, files: EvidenceFile[]) {
  if (!files.length) return [];
  const entries = new Map<string, { blob: string; mode: string }>();
  const paths = [...new Set(files.map((file) => file.path))];
  const tree = await git(root, "ls-tree", "-r", "-t", "-z", revision, "--", ...paths);
  for (const entry of tree.split("\0").filter(Boolean)) {
    const nameStart = entry.indexOf("\t");
    const [mode, , blob] = entry.slice(0, nameStart).split(" ");
    entries.set(entry.slice(nameStart + 1), { mode, blob });
  }
  return files.filter((file) => {
    const actual = entries.get(file.path);
    return file.blob === null ? !actual || actual.mode === "040000" :
      actual?.mode === file.mode && actual?.blob === file.blob;
  });
}

async function matchingCommitFiles(root: string, commit: string, files: EvidenceFile[]) {
  const parents = (await git(root, "rev-list", "--parents", "--max-count=1", commit)).trim().split(" ");
  if (!parents[1]) return [];
  const changed = new Set((await git(root, "diff", "--no-ext-diff", "--no-textconv", "--no-renames",
    "--name-only", "-z", parents[1], commit, "--")).split("\0"));
  return matchingFiles(root, commit, files.filter((file) => changed.has(file.path)));
}

function manualReview(message: string) {
  return { ...deliveryError(400, "INVALID_COMMIT", message), requiresManualReview: true as const };
}

export async function verifyDeliveryCommits(
  run: WorkflowRunState,
  hashes: string[],
  branch?: string,
  authorization?: WorkflowDeliveryState,
) {
  const root = canonicalProjectPath(run.projectRoot);
  try {
    await verifyWorktreeTopLevel(root);
    const targetBranch = authorization?.targetBranch ?? branch ?? (await gitMainRef(root))?.branch;
    const evidence = authorization?.gitEvidence;
    if (authorization && (!authorization.targetBranch || !evidence?.complete || evidence.truncated ||
        !evidence.files.length || evidence.files.length !== evidence.fileCount)) {
      return manualReview("本次合入的 Git 证据不完整，请人工核对并登记。");
    }
    if (!targetBranch) return deliveryError(503, "GIT_VERIFY_FAILED", "无法确定本地合入目标分支。");
    if (isSourceBranch(run, targetBranch) || (authorization && branch !== undefined && branch !== targetBranch)) {
      return deliveryError(400, "INVALID_COMMIT", "回执的目标分支与授权的本地合入分支不符。");
    }
    const tip = await getTargetTip(root, targetBranch);
    if (!tip) return deliveryError(400, "INVALID_ARGUMENT", "目标分支必须是该项目的本地分支。");

    const commits = new Set<string>();
    const covered = new Set<EvidenceFile>();
    let unrelatedCommit = false;
    const deadline = Date.now() + 5000;
    for (const hash of new Set(hashes.map((value) => value.toLowerCase()))) {
      if (Date.now() >= deadline) return deliveryError(503, "GIT_VERIFY_FAILED", "Git 回执核验超时。");
      const candidates = (await git(root, "rev-parse", `--disambiguate=${hash}`)).trim().split("\n");
      if (candidates.length !== 1 || !fullObjectId.test(candidates[0])) {
        return deliveryError(400, "INVALID_COMMIT", "提交哈希不存在或无法唯一解析。");
      }
      const commit = candidates[0];
      const kind = await git(root, "cat-file", "-t", commit);
      if (kind.trim() !== "commit" || (await git(root, "rev-list", "--max-count=1", `${tip}..${commit}`)).trim()) {
        return deliveryError(400, "INVALID_COMMIT", "提交不在目标分支历史中。");
      }
      if (evidence && (Object.values(run.worktrees).some((tree) => tree?.baseCommit === commit) ||
          !(await git(root, "rev-list", "--max-count=1", `${evidence.targetTip}..${commit}`)).trim())) {
        return deliveryError(400, "INVALID_COMMIT", "提交缺少本次过审改动的 Git 关联证据，请人工核对。");
      }
      if (evidence) {
        const matches = await matchingCommitFiles(root, commit, evidence.files);
        for (const file of matches) covered.add(file);
        if (!matches.length) unrelatedCommit = true;
      }
      commits.add(commit);
    }
    const finalContentsMatch = !evidence || (await matchingFiles(root, tip, evidence.files)).length === evidence.files.length;
    if (Date.now() >= deadline || await getTargetTip(root, targetBranch) !== tip) {
      return deliveryError(503, "GIT_VERIFY_FAILED", "目标分支已变化或核验超时，请重新核对 Git 回执。");
    }
    if (!finalContentsMatch || (evidence && covered.size > 0 && covered.size !== evidence.files.length)) {
      return manualReview("回执提交或目标分支未能证明两端全部过审改动仍在，请人工核对并登记。");
    }
    if (unrelatedCommit) return deliveryError(400, "INVALID_COMMIT", "回执含没有本次过审改动的提交。");
    return { ok: true as const, targetBranch, commits: [...commits] };
  } catch {
    return deliveryError(503, "GIT_VERIFY_FAILED", "无法可靠核验本地 Git 提交。");
  }
}
