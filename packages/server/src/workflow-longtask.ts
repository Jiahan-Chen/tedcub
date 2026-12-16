import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { WorkflowLongTaskRecord, WorkflowStageId } from "@chat-sop/sop-kernel";

const execFileAsync = promisify(execFile);

const ACTIVE_UNIT_STATES = new Set(["active", "activating", "reloading"]);

export const DEFAULT_PROCESS_LOST_GRACE = Object.freeze({
  minProbes: 2,
  minMs: 15_000,
});

interface LongTaskMetaFile {
  taskId: string;
  runId: string;
  stage: WorkflowStageId;
  command: string;
  cwd: string;
  launchMode: "systemd-user" | "detached";
  unitName?: string;
  wrapperPid?: number;
  childPid?: number;
  logPath: string;
  startedAt: string;
  completedAt?: string;
  exitCode?: number;
  signal?: string | null;
}

function systemdEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out = { ...env };
  if (!out.XDG_RUNTIME_DIR && typeof process.getuid === "function") {
    out.XDG_RUNTIME_DIR = `/run/user/${process.getuid()}`;
  }
  return out;
}

function findExecutableOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (name.includes("/")) {
    return fs.existsSync(name) ? name : null;
  }
  for (const dir of (env.PATH || "/usr/local/bin:/usr/bin:/bin").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue searching
    }
  }
  return null;
}

export async function detectSystemdUser(
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (process.platform !== "linux") return false;
  if ((env.TEDCUB_LONG_TASK_LAUNCH_MODE ?? "auto") === "detached") return false;
  if (!findExecutableOnPath("systemd-run", env)) return false;
  if (!findExecutableOnPath("systemctl", env)) return false;
  try {
    const { stdout } = await execFileAsync(
      "systemctl",
      ["--user", "show", "-p", "Version", "--value"],
      { timeout: 3000, env: systemdEnv(env) },
    );
    return Boolean(String(stdout || "").trim());
  } catch {
    return false;
  }
}

export async function querySystemdUnitState(
  unitName: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ loadState: string; activeState: string; mainPid: number } | null> {
  try {
    const { stdout } = await execFileAsync(
      "systemctl",
      ["--user", "show", "-p", "LoadState", "-p", "ActiveState", "-p", "MainPID", "--", unitName],
      { timeout: 5000, env: systemdEnv(env) },
    );
    const kv: Record<string, string> = {};
    for (const line of String(stdout || "").split(/\r?\n/)) {
      const idx = line.indexOf("=");
      if (idx > 0) kv[line.slice(0, idx)] = line.slice(idx + 1).trim();
    }
    return {
      loadState: kv.LoadState || "",
      activeState: kv.ActiveState || "",
      mainPid: Number(kv.MainPID || 0) || 0,
    };
  } catch {
    return null;
  }
}

function isPidAlive(pid?: number): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

function readJsonFile<T>(filePath: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

function sanitizeId(raw: string, fallback: string): string {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || fallback;
}

/**
 * Tiny self-contained Node wrapper script executed inside either a transient systemd user unit
 * (`systemd-run --user`) or a detached child process. It spawns the shell command in its own
 * process group, tees stdout/stderr to `logPath`, updates `metaPath` with `childPid`, and writes
 * a deterministic exit receipt (`metaPath.exitCode` + `__TEDCUB_EXIT:<code>__` log sentinel).
 */
function buildWrapperRunnerScript(): string {
  return `
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const metaPath = process.argv[2];
const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
fs.mkdirSync(path.dirname(meta.logPath), { recursive: true });
const logFd = fs.openSync(meta.logPath, "a", 0o644);

function saveMeta(patch) {
  const next = { ...meta, ...patch };
  Object.assign(meta, next);
  const tmp = metaPath + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
  fs.renameSync(tmp, metaPath);
}

saveMeta({ wrapperPid: process.pid });

const child = spawn("/bin/bash", ["-lc", meta.command], {
  cwd: meta.cwd,
  stdio: ["ignore", logFd, logFd],
  detached: true,
});

saveMeta({ childPid: child.pid });

let finished = false;
function finalize(code, signal) {
  if (finished) return;
  finished = true;
  const finalCode = typeof code === "number" ? code : 1;
  try {
    fs.writeSync(logFd, "\\n__TEDCUB_EXIT:" + finalCode + "__\\n");
    fs.closeSync(logFd);
  } catch {}
  try {
    saveMeta({
      exitCode: finalCode,
      signal: signal || null,
      completedAt: new Date().toISOString(),
    });
  } catch {}
  process.exit(finalCode);
}

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    try { process.kill(-child.pid, "SIGTERM"); } catch {}
    setTimeout(() => {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
      finalize(143, sig);
    }, 1500).unref();
  });
}

child.on("error", (err) => {
  try { fs.writeSync(logFd, "\\n[wrapper error] " + String(err && err.message || err) + "\\n"); } catch {}
  finalize(127, null);
});

child.on("exit", (code, signal) => {
  finalize(code, signal);
});
`.trim();
}

export async function launchWorkflowLongTask(input: {
  runId: string;
  stage: WorkflowStageId;
  taskId?: string;
  command: string;
  cwd: string;
  runDir: string;
  env?: NodeJS.ProcessEnv;
  forceDetached?: boolean;
}): Promise<WorkflowLongTaskRecord> {
  const taskId = sanitizeId(
    input.taskId || `lt-${input.stage}-${Date.now().toString(36)}`,
    `lt-${Date.now().toString(36)}`,
  );
  const tasksDir = path.join(input.runDir, "longtasks");
  fs.mkdirSync(tasksDir, { recursive: true });

  const logPath = path.join(tasksDir, `${taskId}.log`);
  const metaPath = path.join(tasksDir, `${taskId}.meta.json`);
  const wrapperPath = path.join(tasksDir, `${taskId}.wrapper.cjs`);
  const startedAt = new Date().toISOString();

  const useSystemd = !input.forceDetached && (await detectSystemdUser(input.env));
  const unitName = useSystemd
    ? `tedcub-wf-${sanitizeId(input.runId, "run").slice(-16)}-${taskId.slice(0, 24)}.service`
    : undefined;

  const initialMeta: LongTaskMetaFile = {
    taskId,
    runId: input.runId,
    stage: input.stage,
    command: input.command,
    cwd: input.cwd,
    launchMode: useSystemd ? "systemd-user" : "detached",
    ...(unitName ? { unitName } : {}),
    logPath,
    startedAt,
  };

  fs.writeFileSync(wrapperPath, buildWrapperRunnerScript(), { encoding: "utf8", mode: 0o700 });
  writeJsonAtomic(metaPath, initialMeta);

  if (useSystemd && unitName) {
    await execFileAsync(
      "systemd-run",
      [
        "--user",
        `--unit=${unitName}`,
        "--collect",
        "--service-type=simple",
        `--working-directory=${input.cwd}`,
        `--description=Tedcub workflow long task ${input.runId}/${taskId}`,
        process.execPath,
        wrapperPath,
        metaPath,
      ],
      { timeout: 10_000, env: systemdEnv(input.env) },
    );
  } else {
    const child = spawn(process.execPath, [wrapperPath, metaPath], {
      cwd: input.cwd,
      detached: true,
      stdio: "ignore",
      env: input.env ?? process.env,
    });
    child.unref();
  }

  // Wait briefly for wrapper to record wrapperPid & childPid
  let meta = readJsonFile<LongTaskMetaFile>(metaPath) ?? initialMeta;
  for (let i = 0; i < 10 && !meta.childPid && meta.exitCode === undefined; i++) {
    await new Promise((r) => setTimeout(r, 50));
    meta = readJsonFile<LongTaskMetaFile>(metaPath) ?? meta;
  }

  const record: WorkflowLongTaskRecord = {
    taskId,
    runId: input.runId,
    stage: input.stage,
    command: input.command,
    cwd: input.cwd,
    launchMode: useSystemd ? "systemd-user" : "detached",
    ...(unitName ? { unitName } : {}),
    pid: meta.childPid,
    wrapperPid: meta.wrapperPid,
    logPath,
    metaPath,
    status:
      typeof meta.exitCode === "number"
        ? meta.exitCode === 0
          ? "done"
          : "failed"
        : "running",
    exitCode: typeof meta.exitCode === "number" ? meta.exitCode : null,
    ownedByRun: true,
    processLostCount: 0,
    processLostFirstSeenAt: null,
    startedAt,
    completedAt: meta.completedAt ?? null,
    cleanupRequestedAt: null,
  };
  return record;
}

function readLogExitReceipt(logPath: string): number | null {
  try {
    if (!fs.existsSync(logPath)) return null;
    const raw = fs.readFileSync(logPath, "utf8");
    const matches = Array.from(raw.matchAll(/__TEDCUB_EXIT:(-?\d+)__/g));
    if (matches.length === 0) return null;
    const last = matches[matches.length - 1];
    return Number(last[1]);
  } catch {
    return null;
  }
}

/**
 * Probes a workflow long task and applies v14 bounded lost-process grace convergence:
 * - A written exit receipt (`meta.exitCode` or `__TEDCUB_EXIT:<code>__`) always wins immediately.
 * - If wrapper, child PID, and systemd unit are all gone without an exit receipt, counts sightings
 *   and converges to `failed` (`process_lost_without_receipt`) only after `grace.minProbes` AND
 *   `grace.minMs` have elapsed.
 */
export async function probeWorkflowLongTask(
  record: WorkflowLongTaskRecord,
  options?: {
    grace?: { minProbes: number; minMs: number };
    nowMs?: number;
    env?: NodeJS.ProcessEnv;
  },
): Promise<WorkflowLongTaskRecord> {
  if (record.status === "done" || record.status === "failed" || record.status === "stopped") {
    return { ...record };
  }

  const grace = options?.grace ?? DEFAULT_PROCESS_LOST_GRACE;
  const nowMs = options?.nowMs ?? Date.now();
  const next: WorkflowLongTaskRecord = { ...record };
  const meta = readJsonFile<LongTaskMetaFile>(record.metaPath);

  if (meta?.childPid) next.pid = meta.childPid;
  if (meta?.wrapperPid) next.wrapperPid = meta.wrapperPid;

  // 1. Exit receipt always wins immediately
  const receiptCode =
    typeof meta?.exitCode === "number" ? meta.exitCode : readLogExitReceipt(record.logPath);
  if (receiptCode !== null) {
    next.exitCode = receiptCode;
    next.status = receiptCode === 0 ? "done" : "failed";
    next.completedAt = meta?.completedAt ?? new Date(nowMs).toISOString();
    next.processLostCount = 0;
    next.processLostFirstSeenAt = null;
    next.summary =
      receiptCode === 0
        ? "长任务已正常退出（exitCode=0）。"
        : `长任务异常退出（exitCode=${receiptCode}）。`;
    return next;
  }

  // 2. Check liveness via systemd unit (if systemd-user) and PIDs
  let alive = false;
  if (next.launchMode === "systemd-user" && next.unitName) {
    const unit = await querySystemdUnitState(next.unitName, options?.env);
    if (unit && ACTIVE_UNIT_STATES.has(unit.activeState)) {
      alive = true;
    }
  }
  if (!alive && (isPidAlive(next.wrapperPid) || isPidAlive(next.pid))) {
    alive = true;
  }

  if (alive) {
    next.processLostCount = 0;
    next.processLostFirstSeenAt = null;
    return next;
  }

  // 3. Process and unit are gone with no receipt -> bounded lost-process grace convergence
  const lostCount = (next.processLostCount ?? 0) + 1;
  const firstSeenIso = next.processLostFirstSeenAt ?? new Date(nowMs).toISOString();
  const elapsedMs = Math.max(0, nowMs - Date.parse(firstSeenIso));
  next.processLostCount = lostCount;
  next.processLostFirstSeenAt = firstSeenIso;

  if (lostCount >= grace.minProbes && elapsedMs >= grace.minMs) {
    next.status = "failed";
    next.exitCode = null;
    next.completedAt = new Date(nowMs).toISOString();
    next.summary =
      "包装进程与业务进程均已失联且未留下退出回执（已过有限宽限收敛，reason=process_lost_without_receipt）。";
  } else {
    next.summary = `疑似进程失联（第 ${lostCount}/${grace.minProbes} 次探活，宽限中）。`;
  }
  return next;
}

/**
 * Selectively stops ONLY local long tasks launched and owned by this workflow run
 * (`ownedByRun === true`). External/registered tasks (`ownedByRun === false`) are NEVER touched.
 * Failures during cleanup are collected as warnings and never throw so `stop` always completes.
 */
export async function cleanupOwnedLongTasks(
  tasks: WorkflowLongTaskRecord[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  tasks: WorkflowLongTaskRecord[];
  cleanedTaskIds: string[];
  skippedExternalTaskIds: string[];
  warnings: string[];
}> {
  const cleanedTaskIds: string[] = [];
  const skippedExternalTaskIds: string[] = [];
  const warnings: string[] = [];
  const nowIso = new Date().toISOString();

  const updated: WorkflowLongTaskRecord[] = [];
  for (const t of tasks) {
    if (!t.ownedByRun) {
      skippedExternalTaskIds.push(t.taskId);
      updated.push({ ...t });
      continue;
    }
    if (t.status !== "running") {
      updated.push({ ...t });
      continue;
    }

    const copy: WorkflowLongTaskRecord = {
      ...t,
      cleanupRequestedAt: nowIso,
      status: "stopped",
      completedAt: nowIso,
      summary: "工作流停止时已清理本 run 自建的本地长任务。",
    };

    try {
      if (t.launchMode === "systemd-user" && t.unitName) {
        await execFileAsync("systemctl", ["--user", "stop", "--", t.unitName], {
          timeout: 5000,
          env: systemdEnv(env),
        }).catch((err) => {
          warnings.push(`systemctl stop ${t.unitName}: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      if (t.pid && isPidAlive(t.pid)) {
        try {
          process.kill(-t.pid, "SIGTERM");
        } catch {
          try {
            process.kill(t.pid, "SIGTERM");
          } catch {}
        }
      }
      if (t.wrapperPid && isPidAlive(t.wrapperPid)) {
        try {
          process.kill(t.wrapperPid, "SIGTERM");
        } catch {}
      }
      cleanedTaskIds.push(t.taskId);
    } catch (err) {
      warnings.push(`清理长任务 ${t.taskId} 失败：${err instanceof Error ? err.message : String(err)}`);
    }

    updated.push(copy);
  }

  return {
    tasks: updated,
    cleanedTaskIds,
    skippedExternalTaskIds,
    warnings,
  };
}

/**
 * Stops a single local long task by `taskId` ONLY if `ownedByRun === true`.
 * External tasks (`ownedByRun === false`) are rejected with 403 and never touched.
 */
export async function stopSingleOwnedLongTask(
  tasks: WorkflowLongTaskRecord[],
  taskId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  ok: boolean;
  statusCode: number;
  message: string;
  tasks: WorkflowLongTaskRecord[];
  task?: WorkflowLongTaskRecord;
  warnings: string[];
}> {
  const idx = tasks.findIndex((t) => t.taskId === taskId);
  if (idx < 0) {
    return {
      ok: false,
      statusCode: 404,
      message: `未找到长任务：${taskId}`,
      tasks: tasks.map((t) => ({ ...t })),
      warnings: [],
    };
  }
  const target = tasks[idx]!;
  if (!target.ownedByRun) {
    return {
      ok: false,
      statusCode: 403,
      message: `拒绝停止外部非本 run 自建进程（taskId=${taskId}, ownedByRun=false）。`,
      tasks: tasks.map((t) => ({ ...t })),
      task: { ...target },
      warnings: [],
    };
  }
  if (target.status !== "running") {
    return {
      ok: true,
      statusCode: 200,
      message: `长任务 ${taskId} 当前已为 ${target.status} 状态，无需重复停止。`,
      tasks: tasks.map((t) => ({ ...t })),
      task: { ...target },
      warnings: [],
    };
  }

  const singleResult = await cleanupOwnedLongTasks([target], env);
  const stoppedTask = singleResult.tasks[0]!;
  const nextTasks = tasks.map((t, i) => (i === idx ? stoppedTask : { ...t }));
  return {
    ok: true,
    statusCode: 200,
    message:
      singleResult.warnings.length > 0
        ? `已停止长任务 ${taskId}（告警：${singleResult.warnings.join("；")}）。`
        : `已停止本 run 自建长任务 ${taskId}（${stoppedTask.launchMode}${stoppedTask.unitName ? ` / ${stoppedTask.unitName}` : ""}）。`,
    tasks: nextTasks,
    task: stoppedTask,
    warnings: singleResult.warnings,
  };
}
