import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import type { WorkflowBotInterventionRecord, WorkflowRunState } from "@chat-sop/sop-kernel";
import { atomicWrite, isSharedContract, safeWorktreePath } from "./workflow-contract.js";
import { buildWorkflowLongTaskSandbox } from "./workflow-longtask.js";

export class InterventionEditDenied extends Error {}

type Role = "backend" | "frontend";
type EditedFile = NonNullable<WorkflowBotInterventionRecord["verification"]>["files"][number];
type RollbackEntry = EditedFile & { root: string; before: string; mode: number };
const maxFileBytes = 1024 * 1024;
const digest = (content: string | Buffer) => createHash("sha256").update(content).digest("hex");

function editTarget(run: WorkflowRunState, role: Role, file: string, allowed: (file: string) => boolean): string {
  const tree = run.worktrees[role];
  const relative = tree && path.relative(fs.realpathSync(run.projectRoot), tree.path);
  if (tree?.status !== "active" || !run.options.useWorktree ||
      !(relative === ".." || relative?.startsWith(`..${path.sep}`)) ||
      (role === "frontend" && isSharedContract(run, file))) {
    throw new InterventionEditDenied("直接修复越过隔离工作树或共享契约写入边界。");
  }
  if (!allowed(file)) throw new InterventionEditDenied("直接修复路径命中敏感文件保护规则。");
  try {
    return safeWorktreePath(tree.path, file);
  } catch {
    throw new InterventionEditDenied("直接修复路径越界或包含符号链接。");
  }
}

/** Prepare bounded replacements and their rollback journal before making any worktree writes. */
export function prepareInterventionEdits(
  run: WorkflowRunState, edits: unknown, allowed: (file: string) => boolean,
  validateChecks: (roles: ReadonlySet<Role>) => void,
) {
  if (!Array.isArray(edits) || edits.length === 0 || edits.length > 8) {
    throw new Error("直接修复需要 1 至 8 项文件替换。");
  }
  const changes = new Map<string, { role: Role; name: string; before: string; after: string; mode: number }>();
  for (const edit of edits) {
    const { role, file, before, after } = edit ?? {};
    if ((role !== "backend" && role !== "frontend") || typeof file !== "string" ||
        typeof before !== "string" || typeof after !== "string" || !before.length ||
        before.length + after.length > 128_000 || before === after) {
      throw new Error("直接修复的文本替换无效。");
    }
    const target = editTarget(run, role, file, allowed);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > maxFileBytes) {
      throw new Error("直接修复仅支持不大于 1 MiB 的现有普通文本文件。");
    }
    const prior = changes.get(target);
    const original = prior?.before ?? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(target));
    const content = prior?.after ?? original;
    const offset = content.indexOf(before);
    if (offset < 0 || content.indexOf(before, offset + 1) >= 0) throw new Error(`待替换文本已变更或不唯一：${file}`);
    changes.set(target, { role, name: file, before: original,
      after: content.slice(0, offset) + after + content.slice(offset + before.length), mode: stat.mode & 0o777 });
  }
  for (const [target, change] of changes) {
    if (change.before === change.after) changes.delete(target);
  }
  if (!changes.size) throw new Error("直接修复未产生实际改动。");
  const entries = [...changes.values()];
  if (entries.some(({ after }) => Buffer.byteLength(after) > maxFileBytes)) throw new Error("直接修复后的文件超过 1 MiB。");
  validateChecks(new Set(entries.map((change) => change.role)));
  const files = entries.map(({ role, name, after }) => ({ role, path: name, sha256: digest(after) }));
  return {
    files,
    saveRollback(journal: string, gateId: string) {
      const rollbackEntries: RollbackEntry[] = entries.map(({ before, mode }, index) => {
        const file = files[index]!;
        return { ...file, root: run.worktrees[file.role]!.path, before, mode };
      });
      atomicWrite(journal, JSON.stringify({ gateId, entries: rollbackEntries }));
    },
    apply() {
      for (const change of entries) {
        const file = editTarget(run, change.role, change.name, allowed);
        if (editDigest(file, change.mode) !== digest(change.before)) throw new Error("应用直接修复前文件已变更。");
        atomicWrite(file, change.after, change.mode);
      }
    },
  };
}

function editDigest(file: string, mode: number): string | undefined {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || (stat.mode & 0o777) !== mode || stat.size > maxFileBytes) return undefined;
  return digest(fs.readFileSync(file));
}

export function restoreInterventionEdits(
  run: WorkflowRunState, journal: string, gateId: string, files: EditedFile[], allowed: (file: string) => boolean,
): EditedFile[] {
  let entries: RollbackEntry[];
  try {
    const stat = fs.lstatSync(journal);
    if (!stat.isFile() || stat.size > 64 * maxFileBytes) return files;
    const stored = JSON.parse(fs.readFileSync(journal, "utf8"));
    if (stored.gateId !== gateId || !Array.isArray(stored.entries) || stored.entries.length !== files.length) return files;
    entries = stored.entries;
  } catch {
    return files;
  }
  return files.filter((file, index) => {
    try {
      const entry = entries[index]!;
      if (entry.role !== file.role || entry.path !== file.path || entry.sha256 !== file.sha256 ||
          entry.root !== run.worktrees[file.role]?.path || typeof entry.before !== "string" ||
          Buffer.byteLength(entry.before) > maxFileBytes || !Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777) return true;
      const target = editTarget(run, file.role, file.path, allowed);
      const current = editDigest(target, entry.mode);
      if (current === digest(entry.before)) return false;
      if (current !== file.sha256) return true;
      atomicWrite(target, entry.before, entry.mode);
      return false;
    } catch {
      return true;
    }
  });
}

export function interventionTestFiles(
  run: WorkflowRunState, role: Role, names: unknown, allowed: (file: string) => boolean,
): string[] {
  if (!Array.isArray(names) || !names.length || names.length > 8) {
    throw new Error("每个实际改动端需要提供 1 至 8 个定向测试文件。");
  }
  const root = run.worktrees[role]!.path;
  return [...new Set(names.map((name) => {
    if (typeof name !== "string" || !/\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/.test(name)) {
      throw new Error("定向验证仅接受仓库内的 Node.js 测试文件。");
    }
    if (!allowed(name)) throw new InterventionEditDenied("定向测试路径越界或命中敏感文件保护规则。");
    let file: string;
    try { file = safeWorktreePath(root, name); } catch {
      throw new InterventionEditDenied("定向测试路径越界或包含符号链接。");
    }
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error("定向测试文件不存在。");
    return name;
  }))];
}

export async function runInterventionTests(input: {
  cwd: string;
  testFiles: string[];
  controlDirectory: string;
  isDeniedPath: (absolutePath: string) => boolean;
}): Promise<number> {
  const signal = AbortSignal.timeout(25_000);
  const sandbox = await buildWorkflowLongTaskSandbox({
    preset: "workspace", writableRoots: [input.cwd], readOnlyRoots: true,
    controlDirectory: input.controlDirectory, isDeniedPath: input.isDeniedPath,
  }, input.cwd, signal);
  const loader = input.testFiles.some((name) => /\.(?:[cm]?ts|[jt]sx)$/.test(name)) ? ["--import", "tsx"] : [];
  const result = await promisify(execFile)(sandbox.file, [
    ...sandbox.args, "--", "node", ...loader, "--test", "--test-reporter=tap",
    ...input.testFiles.map((name) => `./${name}`),
  ], { signal, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 });
  return Number(/^# pass (\d+)$/m.exec(result.stdout)?.[1] ?? 0);
}
