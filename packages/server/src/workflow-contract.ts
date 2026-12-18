import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { createDeniedPathMatcher, DEFAULT_DENIED_PATHS } from "@chat-sop/harness-auth";
import type { WorkflowContractMirrorRecord, WorkflowRunOptions, WorkflowRunState } from "@chat-sop/sop-kernel";

const exec = promisify(execFile);
export const DEFAULT_SHARED_CONTRACT_PATHS = ["packages/shared"];
export const DEFAULT_INTERVENTION_ROUND = 2;
export const DEFAULT_MAX_BOT_INTERVENTIONS = 3;
export function workflowPathAllowed(roots: readonly string[], deniedPaths: readonly string[] = []) {
  const denied = createDeniedPathMatcher([...DEFAULT_DENIED_PATHS, ...deniedPaths]);
  const aliases = [...new Set(roots.flatMap((root) => fs.existsSync(root)
    ? [path.resolve(root), fs.realpathSync(root)] : [path.resolve(root)]))];
  return (name: string): boolean => {
    try {
      repositoryRelativePath(name);
      const parts = name.split("/");
      return aliases.every((root) => {
        if (denied(root)) return false;
        let target = root;
        for (const part of parts) {
          target = path.join(target, part);
          if (denied(target)) return false;
        }
        return true;
      });
    } catch {
      return false;
    }
  };
}

export function repositoryRelativePath(value: unknown): string {
  if (typeof value !== "string" || !value || /[\\:\x00-\x1f]/.test(value) ||
      value.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
    throw new Error("必须提供仓库内的相对路径。");
  }
  return value;
}

/** Reject symlinks in every existing component, including the leaf. */
export function safeWorktreePath(root: string, relative: string): string {
  repositoryRelativePath(relative);
  if (fs.realpathSync(root) !== path.resolve(root)) throw new Error("工作树根目录已变更。");
  let target = root;
  for (const part of relative.split("/")) {
    target = path.join(target, part);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw new Error(`路径包含符号链接：${relative}`);
  }
  return target;
}

export const DEFAULT_MAX_TOTAL_REPAIR_ROUNDS = 15;
export const DEFAULT_MAX_CONSECUTIVE_STAGNANT_BOT_INTERVENTIONS = 5;

export function workflowContractOptions(root: string, input: Partial<Record<
  "repairParallelMode" | "sharedContractPaths" | "botInterventionAfterRound" | "maxBotInterventions" | "maxTotalRepairRounds" | "maxConsecutiveStagnantBotInterventions", unknown
>>): Pick<WorkflowRunOptions, keyof typeof input> {
  const mode = input.repairParallelMode === undefined ? "serial_on_both" : input.repairParallelMode;
  if (mode !== "serial_on_both" && mode !== "parallel") throw new Error("repairParallelMode 无效。");
  const paths = input.sharedContractPaths === undefined ? [] : input.sharedContractPaths;
  if (!Array.isArray(paths)) throw new Error("sharedContractPaths 必须为相对目录数组。");
  const sharedContractPaths = [...new Set([...DEFAULT_SHARED_CONTRACT_PATHS, ...paths.map(repositoryRelativePath)])];
  const realRoot = fs.realpathSync(root);
  for (const name of sharedContractPaths) {
    const stat = fs.statSync(safeWorktreePath(realRoot, name), { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error(`共享契约路径必须为目录：${name}`);
  }
  const count = (key: keyof typeof input, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER) => {
    const value = input[key] === undefined ? fallback : input[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`${key} 必须为 ${min}～${max} 的整数。`);
    }
    return value;
  };
  return {
    repairParallelMode: mode,
    sharedContractPaths,
    botInterventionAfterRound: count("botInterventionAfterRound", DEFAULT_INTERVENTION_ROUND, 1),
    maxTotalRepairRounds: count("maxTotalRepairRounds", DEFAULT_MAX_TOTAL_REPAIR_ROUNDS, 1, 50),
    maxConsecutiveStagnantBotInterventions: count("maxConsecutiveStagnantBotInterventions", DEFAULT_MAX_CONSECUTIVE_STAGNANT_BOT_INTERVENTIONS, 1, 20),
    maxBotInterventions: count("maxBotInterventions", DEFAULT_MAX_BOT_INTERVENTIONS, 0),
  };
}

export function isSharedContract(run: WorkflowRunState, name: string): boolean {
  return (run.options.sharedContractPaths ?? DEFAULT_SHARED_CONTRACT_PATHS)
    .some((dir) => name === dir || name.startsWith(`${dir}/`));
}

export function atomicWrite(file: string, content: string | Buffer, mode = 0o600): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, content, { flag: "wx", mode });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function writeContractArtifact(file: string, content: string): void {
  const existing = fs.lstatSync(file, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isFile()) throw new Error(`契约版本路径不是普通文件：${file}`);
    if (fs.readFileSync(file, "utf8") !== content) throw new Error(`契约版本内容冲突：${file}`);
    return;
  }
  atomicWrite(file, content, 0o400);
}

export async function readWorkflowGit(root: string, ...args: string[]): Promise<string> {
  const result = await exec("git", [
    "--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false", "-C", root, ...args,
  ], { timeout: 15_000, maxBuffer: 32 * 1024 * 1024 });
  return result.stdout;
}

export async function contractChangedFiles(root: string, base: string): Promise<string[]> {
  const [tracked, untracked] = await Promise.all([
    readWorkflowGit(root, "diff", "--no-renames", "--name-only", "-z", base, "--"),
    readWorkflowGit(root, "ls-files", "--others", "--exclude-standard", "-z"),
  ]);
  return [...new Set((tracked + untracked).split("\0").filter(Boolean))].sort();
}

function contractFilename(name: string): boolean {
  return /(?:^|[/_.-])(?:api|routes?|schemas?|types|openapi|contracts?)(?:[/_.-]|$)/i.test(name);
}

const routeSignature = /\.(?:get|post|put|patch|delete|all|route)\s*\(|["'`][^"'`\n]*\/api\//;
const routeRegistration = /\b(?:app|router|server)\.(?:get|post|put|patch|delete|all|route)\s*\(|\.(?:get|post|put|patch|delete|all|route)\s*\(\s*["'`]\/|["'`][^"'`\n]*\/api\//;
const routeDiffContext = /^(?:@@[^\n]*?@@[ \t]+|[ +\-](?![+-]))(.*)$/gm;

function touchesRoute(diff: string, target: string): boolean {
  for (const [context, line] of diff.matchAll(routeDiffContext)) {
    const changed = context.startsWith("+") || context.startsWith("-");
    if (line && (changed ? routeSignature : routeRegistration).test(line)) return true;
  }
  // An edit deep in a handler can leave the registration outside the diff context.
  return Boolean(fs.lstatSync(target, { throwIfNoEntry: false })?.isFile() &&
    routeRegistration.test(fs.readFileSync(target, "utf8")));
}

export async function materializeContractSnapshot(
  run: WorkflowRunState, file: string, deniedPaths: readonly string[] = [], checkPolicy = () => {},
) {
  const backend = run.worktrees.backend;
  if (backend?.status !== "active") throw new Error("后端契约快照缺少活动工作树。");
  const allowed = workflowPathAllowed([backend.path, run.projectRoot, ...(run.worktrees.frontend ? [run.worktrees.frontend.path] : [])], deniedPaths);
  const changedFiles = (await contractChangedFiles(backend.path, backend.baseCommit)).filter(allowed);
  const parts: string[] = [];
  for (const name of changedFiles) {
    checkPolicy();
    let target: string;
    try { target = safeWorktreePath(backend.path, name); } catch { continue; }
    const relevant = isSharedContract(run, name) || contractFilename(name);
    if (!relevant && !/\.[cm]?[jt]sx?$/.test(name)) continue;
    const diff = await readWorkflowGit(backend.path, "diff", "--no-ext-diff", "--no-textconv", "--binary",
      "--no-renames", backend.baseCommit, "--", name);
    checkPolicy();
    if (diff && (relevant || touchesRoute(diff, target))) {
      parts.push(`### ${name}\n\n${diff}`);
    } else if (!diff) {
      if (!fs.lstatSync(target, { throwIfNoEntry: false })?.isFile()) continue;
      const content = fs.readFileSync(target, "utf8");
      if (relevant || routeSignature.test(content)) {
        parts.push(`### ${name}（新增文件）\n\n${content}`);
      }
    }
  }
  const title = `# 后端已落盘真实契约快照 · 第 ${run.currentRound} 轮`;
  const body = parts.join("\n\n") || "未检测到路由或契约改动。";
  checkPolicy();
  writeContractArtifact(file, `${title}\n\n${body}\n`);
  const lines = body.split("\n");
  const fields = lines.filter((line) => /^[+-](?![+-])/.test(line) &&
    /(?:^|[{,])\s*["']?[\w$-]+["']?\s*\??\s*:/.test(line.slice(1)));
  const keyLines = lines.filter((line) =>
    /^### |^[+-][^+-].*(?:export|strict|schema|cursor|offset|route|request|response|query|body)/i.test(line));
  return `${title}\n快照路径：${file}\n\n${[...new Set([...fields, ...keyLines])].join("\n").slice(0, 5500)}\n\n${body.slice(0, 9000)}`;
}

export function regularFileDigest(file: string): string | undefined {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function untrackedContractDiff(backend: Buffer, frontend: Buffer): string {
  const backendLines = backend.subarray(0, 3500).toString("utf8").split("\n");
  const frontendLines = frontend.subarray(0, 3500).toString("utf8").split("\n");
  const backendSet = new Set(backendLines);
  const frontendSet = new Set(frontendLines);
  const backendOnly = backendLines.filter((line) => !frontendSet.has(line)).join("\n").slice(0, 1650);
  const frontendOnly = frontendLines.filter((line) => !backendSet.has(line)).join("\n").slice(0, 1650);
  return `后端差异：\n${backendOnly}\n前端差异：\n${frontendOnly}`;
}

export async function mirrorCleanSharedContracts(
  run: WorkflowRunState, signal: AbortSignal, intentFile: string, deniedPaths: readonly string[] = [], checkPolicy = () => {},
): Promise<WorkflowContractMirrorRecord[]> {
  const { backend, frontend } = run.worktrees;
  if (backend?.status !== "active" || frontend?.status !== "active" || backend.path === frontend.path) return [];
  const allowed = workflowPathAllowed([backend.path, frontend.path, run.projectRoot], deniedPaths);
  const changed = await contractChangedFiles(backend.path, backend.baseCommit);
  const names = new Set([
    ...changed.filter((name) => isSharedContract(run, name)),
    ...(run.contractMirrors ?? []).filter((record) => record.status === "mirrored").map((record) => record.path),
  ]);
  const records: WorkflowContractMirrorRecord[] = [];
  // A receipt written before copying lets an interrupted run distinguish its writes from frontend edits.
  const intents = new Map<string, string>(fs.existsSync(intentFile)
    ? JSON.parse(fs.readFileSync(intentFile, "utf8")) as Array<[string, string]> : []);
  for (const name of names) {
    checkPolicy();
    if (!allowed(name)) continue;
    const record = { round: run.currentRound, path: name };
    const status = await readWorkflowGit(frontend.path, "status", "--porcelain=v1", "--no-renames",
      "--untracked-files=all", "--ignored=matching", "--", name);
    signal.throwIfAborted();
    checkPolicy();
    try {
      const source = safeWorktreePath(backend.path, name);
      const target = safeWorktreePath(frontend.path, name);
      const sourceStat = fs.lstatSync(source, { throwIfNoEntry: false });
      const targetStat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!sourceStat?.isFile() || (targetStat && !targetStat.isFile())) {
        records.push({ ...record, status: "skipped_unsafe", reason: "删除、重命名或非普通文件，需按快照人工对齐。" });
        continue;
      }
      const content = fs.readFileSync(source);
      const sha256 = createHash("sha256").update(content).digest("hex");
      const last = [...(run.contractMirrors ?? [])].reverse().find((item) => item.path === name);
      const targetContent = targetStat ? fs.readFileSync(target) : undefined;
      const targetHash = targetContent && createHash("sha256").update(targetContent).digest("hex");
      const indexClean = !status || status.startsWith("?? ") || status.startsWith(" M ");
      const wasMirrored = last?.status === "mirrored" && targetHash === last.sha256;
      const interruptedCopy = targetHash !== undefined && targetHash === intents.get(name);
      if (status && !(indexClean && (wasMirrored || interruptedCopy))) {
        const diff = status.startsWith("?? ") && targetContent
          ? untrackedContractDiff(content, targetContent)
          : await readWorkflowGit(frontend.path, "diff", "--no-ext-diff", "--no-textconv", "--no-renames",
            frontend.baseCommit, "--", name);
        checkPolicy();
        records.push({ ...record, status: "skipped_dirty", reason: `前端有独立改动。\n${status}${diff.slice(0, 3500)}` });
        continue;
      }
      if (targetHash !== sha256) {
        intents.set(name, sha256);
        atomicWrite(intentFile, JSON.stringify([...intents]));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        atomicWrite(target, content, (targetStat ?? sourceStat).mode & 0o777);
      }
      records.push({ ...record, status: "mirrored", sha256 });
    } catch (error) {
      // Reject unsafe paths, but propagate write / disk / Git failures.
      if (!(error instanceof Error) || !/符号链接|相对路径|根目录已变更/.test(error.message)) throw error;
      records.push({ ...record, status: "skipped_unsafe", reason: error.message });
    }
  }
  return records;
}

export function isCurrentContractMirror(run: WorkflowRunState, name: string): boolean {
  const record = [...(run.contractMirrors ?? [])].reverse().find((item) => item.path === name);
  if (record?.status !== "mirrored" || !run.worktrees.backend || !run.worktrees.frontend) return false;
  try {
    return [run.worktrees.backend, run.worktrees.frontend].every((tree) =>
      regularFileDigest(safeWorktreePath(tree.path, name)) === record.sha256);
  } catch {
    return false;
  }
}
