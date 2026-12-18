import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createDeniedPathMatcher, DEFAULT_DENIED_PATHS, expandHomePath } from "@chat-sop/harness-auth";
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
  isolationMode?: WorkflowLongTaskRecord["isolationMode"];
  unitName?: string;
  wrapperPid?: number;
  childPid?: number;
  logPath: string;
  startedAt: string;
  completedAt?: string;
  exitCode?: number;
  signal?: string | null;
  invocation: { file: string; args: string[] };
}

export interface WorkflowLongTaskAccess {
  preset: "workspace" | "full-auto";
  writableRoots: string[];
  controlDirectory: string;
  deniedPaths?: readonly string[];
  isDeniedPath?: (absolutePath: string) => boolean;
  readOnlyRoots?: boolean;
  hostNative?: boolean;
}

const HOST_NATIVE_CONTROL_ENV = /^(?:LLM_API_KEY$|NINEROUTER_API_KEY$|TEDCUB_(?:MCP_|API_TOKEN$|AUTH_|SESSION_|INTERNAL_|SECRET))/i;

function buildHostNativeLongTaskEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !HOST_NATIVE_CONTROL_ENV.test(name)));
}

const PRIVATE_DIRECTORIES = new Set([
  ".git", ".ssh", ".gnupg", ".aws", ".kube", ".config", ".codex", ".claude", ".gemini", ".tedcub",
]);
export class WorkflowLongTaskSandboxError extends Error {}
export class WorkflowLongTaskDispatchError extends Error {
  constructor(readonly task: WorkflowLongTaskRecord | undefined, cause: unknown) {
    super("无法启动受管长任务的 systemd 单元。", { cause });
  }
}

/** Collect literal shell words for early rejection. Only bubblewrap restricts runtime filesystem access. */
export function resolveLongTaskTargets(cwd: string, command: string, args: readonly string[] = []): string[] {
  const words = command.match(/(?:\\[^\n]|"(?:\\.|[^"\\])*"|'[^']*'|[^\s|;&<>()"'`\\])+/g) ?? [];
  const values = words.map((word) => word.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g,
    (_, single, double, escaped) => single ?? double?.replace(/\\(["\\$`])/g, "$1") ?? escaped));
  const targets = new Set<string>([cwd]);
  for (const value of [...values, ...args]) {
    const assignment = /^(?:--[\w-]+|[A-Za-z_]\w*)=(.*)$/s.exec(value);
    for (const candidate of assignment ? [value, assignment[1]!] : [value]) {
      if (!candidate || candidate.startsWith("-") || /^[a-z][\w+.-]*:\/\//i.test(candidate)) continue;
      const expanded = candidate === "~" || candidate.startsWith("~/") ? expandHomePath(candidate) : candidate;
      const absolute = path.isAbsolute(expanded) ? expanded : `${cwd}/${expanded}`;
      targets.add(path.resolve(absolute));
      let existing = absolute;
      const missing: string[] = [];
      let remainingLinks = 40;
      while (true) {
        try {
          // Preserve the original segments so the OS resolves symlinks before `..`.
          targets.add(path.resolve(fs.realpathSync.native(existing), ...missing));
          break;
        } catch (error) {
          const parent = path.dirname(existing);
          if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === existing) break;
          let link: string | undefined;
          try { link = fs.readlinkSync(existing); } catch { /* Missing or not a symlink. */ }
          if (link !== undefined) {
            if (remainingLinks-- === 0) break;
            existing = path.isAbsolute(link) ? link : `${parent}/${link}`;
            continue;
          }
          missing.unshift(path.basename(existing));
          existing = parent;
        }
      }
    }
  }
  return [...targets];
}

function runSandboxPreflight(invocation: { file: string; args: string[] }, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const timeout = AbortSignal.timeout(3000);
    const child = spawn(invocation.file, [...invocation.args, "--", "/bin/true"], {
      stdio: "ignore", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    child.once("error", () => {});
    child.once("close", (code) => resolve(code === 0));
  });
}

export async function buildWorkflowLongTaskSandbox(
  access: WorkflowLongTaskAccess,
  cwd: string,
  signal?: AbortSignal,
): Promise<{ file: string; args: string[] }> {
  signal?.throwIfAborted();
  const file = process.platform === "linux" ? findExecutableOnPath("bwrap") : null;
  if (!file) throw new WorkflowLongTaskSandboxError("工作流受管长任务需要 Linux bubblewrap。");
  const args = ["--unshare-all", "--unshare-user", ...(access.preset === "full-auto" ? ["--share-net"] : []),
    "--disable-userns", "--die-with-parent", "--cap-drop", "ALL", "--clearenv",
    "--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin", "--setenv", "HOME", "/tmp",
    "--setenv", "TMPDIR", "/tmp", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp"];
  for (const runtime of ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc/alternatives", "/etc/ld.so.cache"]) {
    args.push("--ro-bind-try", runtime, runtime);
  }
  if (access.preset === "full-auto") {
    for (const runtime of ["/etc/hosts", "/etc/resolv.conf", "/etc/ssl/certs", "/sys/bus/pci", "/sys/devices"]) {
      args.push("--ro-bind-try", runtime, runtime);
    }
    for (const device of ["dri", "nvidia-caps", ...fs.readdirSync("/dev").filter((name) => /^nvidia(?:\d+|ctl|-[-\w]+)$/.test(name))]) {
      args.push("--dev-bind-try", `/dev/${device}`, `/dev/${device}`);
    }
  }
  const roots = [...new Set(access.writableRoots)].sort();
  const matchesDenied = createDeniedPathMatcher([...new Set([...DEFAULT_DENIED_PATHS, ...(access.deniedPaths ?? [])])]);
  const denied = (target: string) => Boolean(matchesDenied(target) || access.isDeniedPath?.(target));
  for (const root of roots) {
    if (denied(root)) throw new WorkflowLongTaskSandboxError("受管长任务的挂载根目录命中敏感保护规则。");
    args.push(access.readOnlyRoots ? "--ro-bind" : "--bind", root, root);
  }

  const scanned = new Set<string>();
  async function shieldPrivateEntries(directory: string): Promise<void> {
    signal?.throwIfAborted();
    if (scanned.has(directory)) return;
    scanned.add(directory);
    for await (const entry of await fs.promises.opendir(directory)) {
      signal?.throwIfAborted();
      if (entry.isSymbolicLink()) continue;
      const entryPath = path.join(directory, entry.name);
      if (entryPath === access.controlDirectory || PRIVATE_DIRECTORIES.has(entry.name) || entry.isSocket() || denied(entryPath)) {
        if (entry.isDirectory()) args.push("--tmpfs", entryPath, "--remount-ro", entryPath);
        else args.push("--ro-bind", "/dev/null", entryPath);
      } else if (entry.isDirectory()) {
        await shieldPrivateEntries(entryPath);
      }
    }
  }
  for (const root of roots) await shieldPrivateEntries(root);
  args.push("--chdir", cwd);
  return { file, args };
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
  signal?: AbortSignal,
): Promise<boolean> {
  if (process.platform !== "linux") return false;
  if ((env.TEDCUB_LONG_TASK_LAUNCH_MODE ?? "auto") === "detached") return false;
  if (!findExecutableOnPath("systemd-run", env)) return false;
  if (!findExecutableOnPath("systemctl", env)) return false;
  try {
    const { stdout } = await execFileAsync(
      "systemctl",
      ["--user", "show", "-p", "Version", "--value"],
      { timeout: 3000, env: systemdEnv(env), signal },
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

async function querySystemdDispatchOwner(
  unitName: string,
  expectedDescription: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<"match" | "other" | "unknown"> {
  try {
    const { stdout } = await execFileAsync("systemctl",
      ["--user", "show", "-p", "LoadState", "-p", "Description", "--", unitName],
      { timeout: 5000, env: systemdEnv({ ...env, LC_ALL: "C" }) },
    );
    const lines = stdout.split(/\r?\n/);
    if (lines.includes("LoadState=not-found")) return "other";
    const description = lines.find((line) => line.startsWith("Description="));
    return description === undefined ? "unknown" : description === `Description=${expectedDescription}` ? "match" : "other";
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string };
    if (failure.stdout?.split(/\r?\n/).includes("LoadState=not-found") ||
      failure.stderr?.includes(`Unit ${unitName} could not be found.`)) return "other";
    return "unknown";
  }
}

function unownedSystemdDispatch(task: WorkflowLongTaskRecord): WorkflowLongTaskRecord {
  return {
    ...task,
    pendingUnitDescription: undefined,
    status: "failed",
    ownedByRun: false,
    completedAt: new Date().toISOString(),
    summary: "未找到本次启动所属的 systemd 单元。",
  };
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

saveMeta({ wrapperPid: process.pid });
const env = { ...process.env };
if (meta.isolationMode === "host-native") {
  // The user service manager can supply variables independently of the launcher.
  for (const name of Object.keys(env)) {
    if (${HOST_NATIVE_CONTROL_ENV}.test(name)) delete env[name];
  }
}
const child = spawn(meta.invocation.file, meta.invocation.args, {
  cwd: meta.cwd,
  stdio: ["ignore", logFd, logFd],
  detached: true,
  env,
});
saveMeta({ childPid: child.pid });

child.on("error", (err) => {
  try { fs.writeSync(logFd, "\\n[wrapper error] " + String(err && err.message || err) + "\\n"); } catch {}
  finalize(127, null);
});

child.on("exit", (code, signal) => {
  if (meta.isolationMode === "host-native" && meta.launchMode === "detached") {
    // The shell can exit before background workers in its process group do.
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
  }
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
  access: WorkflowLongTaskAccess;
  env?: NodeJS.ProcessEnv;
  forceDetached?: boolean;
  signal?: AbortSignal;
}): Promise<WorkflowLongTaskRecord> {
  input.signal?.throwIfAborted();
  const hostNative = input.access.hostNative === true && input.access.preset === "full-auto";
  const isolationMode = hostNative ? "host-native" : "bwrap";
  const launchEnv = hostNative ? buildHostNativeLongTaskEnv(input.env ?? process.env) : input.env ?? process.env;
  const shell = { file: "/bin/bash", args: ["-c", input.command] };
  let invocation = shell;
  if (!hostNative) {
    try {
      const sandbox = await buildWorkflowLongTaskSandbox(input.access, input.cwd, input.signal);
      input.signal?.throwIfAborted();
      if (!(await runSandboxPreflight(sandbox, input.signal))) {
        throw new WorkflowLongTaskSandboxError("无法启动 bubblewrap；请确认可使用非特权用户命名空间。");
      }
      invocation = { file: sandbox.file, args: [...sandbox.args, "--", shell.file, ...shell.args] };
    } catch (error) {
      input.signal?.throwIfAborted();
      if (error instanceof WorkflowLongTaskSandboxError) throw error;
      throw new WorkflowLongTaskSandboxError(`无法建立受管长任务沙盒：${(error as Error).message}`);
    }
  }
  const taskId = sanitizeId(
    input.taskId || `lt-${input.stage}-${randomUUID()}`,
    `lt-${Date.now().toString(36)}`,
  );
  const useSystemd = !input.forceDetached && (await detectSystemdUser(launchEnv, input.signal));
  input.signal?.throwIfAborted();
  const tasksDir = path.join(input.runDir, "longtasks");
  fs.mkdirSync(tasksDir, { recursive: true });

  const logPath = path.join(tasksDir, `${taskId}.log`);
  const metaPath = path.join(tasksDir, `${taskId}.meta.json`);
  const wrapperPath = path.join(tasksDir, `${taskId}.wrapper.cjs`);
  const startedAt = new Date().toISOString();

  const dispatchId = useSystemd ? randomUUID() : undefined;
  const unitName = dispatchId
    ? `tedcub-wf-${sanitizeId(input.runId, "run").slice(-16)}-${taskId.slice(0, 24)}-${dispatchId}.service`
    : undefined;

  const initialMeta: LongTaskMetaFile = {
    taskId,
    runId: input.runId,
    stage: input.stage,
    command: input.command,
    cwd: input.cwd,
    launchMode: useSystemd ? "systemd-user" : "detached",
    isolationMode,
    ...(unitName ? { unitName } : {}),
    logPath,
    startedAt,
    invocation,
  };

  fs.writeFileSync(wrapperPath, buildWrapperRunnerScript(), { encoding: "utf8", mode: 0o700, flag: "wx" });
  writeJsonAtomic(metaPath, initialMeta);

  let wrapperPid: number | undefined;
  let dispatchError: unknown;
  let pendingUnitDescription: string | undefined;
  // Once dispatch begins, return the process identity so the caller can finish cancellation.
  input.signal?.throwIfAborted();
  if (unitName) {
    const description = `Tedcub workflow long task ${input.runId}/${taskId} (${dispatchId})`;
    const env = systemdEnv(hostNative ? launchEnv : { ...launchEnv, LC_ALL: "C" });
    // NAME-only --setenv reads the value from the client environment without putting it in argv.
    const envArgs = hostNative ? Object.entries(env)
      .filter(([name, value]) => value !== undefined && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
      .map(([name]) => `--setenv=${name}`) : [];
    try {
      await execFileAsync(
        "systemd-run",
        [
          "--user",
          `--unit=${unitName}`,
          "--collect",
          "--service-type=simple",
          `--working-directory=${input.cwd}`,
          `--description=${description}`,
          ...envArgs,
          process.execPath,
          wrapperPath,
          metaPath,
        ],
        { timeout: 10_000, env },
      );
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & { stderr?: string };
      if (failure.code === "EEXIST" || /\balready exists\b/i.test(failure.stderr ?? "")) {
        throw new WorkflowLongTaskDispatchError(undefined, error);
      }
      // A client timeout can follow acceptance even while the user bus is unavailable.
      const owner = await querySystemdDispatchOwner(unitName, description, env);
      if (owner === "other") throw new WorkflowLongTaskDispatchError(undefined, error);
      if (owner === "unknown") pendingUnitDescription = description;
      dispatchError = error;
    }
  } else {
    const child = spawn(process.execPath, [wrapperPath, metaPath], {
      cwd: input.cwd,
      detached: true,
      stdio: "ignore",
      env: launchEnv,
    });
    await once(child, "spawn");
    wrapperPid = child.pid;
    child.unref();
  }

  // Wait briefly for wrapper to record wrapperPid & childPid
  let meta = readJsonFile<LongTaskMetaFile>(metaPath) ?? initialMeta;
  for (let i = 0; i < 10 && !meta.childPid && meta.exitCode === undefined; i++) {
    await delay(50);
    meta = readJsonFile<LongTaskMetaFile>(metaPath) ?? meta;
  }

  const record: WorkflowLongTaskRecord = {
    taskId,
    runId: input.runId,
    stage: input.stage,
    command: input.command,
    cwd: input.cwd,
    launchMode: useSystemd ? "systemd-user" : "detached",
    isolationMode,
    ...(unitName ? { unitName } : {}),
    ...(pendingUnitDescription ? { pendingUnitDescription, summary: "systemd 单元归属待核实。" } : {}),
    pid: meta.childPid,
    wrapperPid: meta.wrapperPid ?? wrapperPid,
    logPath,
    metaPath,
    status:
      !pendingUnitDescription && typeof meta.exitCode === "number"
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
  if (dispatchError) throw new WorkflowLongTaskDispatchError(record, dispatchError);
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

  // 1. Exit receipt always wins immediately (including double-timeout units already collected by systemd)
  const receiptCode =
    typeof meta?.exitCode === "number" ? meta.exitCode : readLogExitReceipt(record.logPath);
  if (receiptCode !== null) {
    next.exitCode = receiptCode;
    next.status = receiptCode === 0 ? "done" : "failed";
    delete next.pendingUnitDescription;
    next.completedAt = meta?.completedAt ?? new Date(nowMs).toISOString();
    next.processLostCount = 0;
    next.processLostFirstSeenAt = null;
    next.summary =
      receiptCode === 0
        ? "长任务已正常退出（exitCode=0）。"
        : `长任务异常退出（exitCode=${receiptCode}）。`;
    return next;
  }

  if (next.unitName && next.pendingUnitDescription) {
    const owner = await querySystemdDispatchOwner(next.unitName, next.pendingUnitDescription, options?.env);
    if (owner === "unknown") return next;
    if (owner === "other") return unownedSystemdDispatch(next);
    delete next.pendingUnitDescription;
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

  if (next.cleanupRequestedAt || next.pendingUnitDescription) return next;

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

async function stopDetachedLongTask(task: WorkflowLongTaskRecord): Promise<void> {
  const signalIfAlive = (pid: number | undefined, group: boolean, signal: NodeJS.Signals) => {
    if (!pid || !isPidAlive(pid)) return;
    try {
      process.kill(group ? -pid : pid, signal);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ESRCH" || !group || !isPidAlive(pid)) return;
      try { process.kill(pid, signal); } catch {}
    }
  };
  const currentPids = () => {
    const meta = readJsonFile<LongTaskMetaFile>(task.metaPath);
    return { wrapperPid: meta?.wrapperPid ?? task.wrapperPid, pid: meta?.childPid ?? task.pid };
  };
  const signalTask = (signal: NodeJS.Signals) => {
    const { wrapperPid, pid } = currentPids();
    signalIfAlive(wrapperPid, false, signal);
    signalIfAlive(pid, true, signal);
  };
  const waitForExit = async (timeout: number) => {
    const deadline = performance.now() + timeout;
    while (true) {
      const { wrapperPid, pid } = currentPids();
      if (!isPidAlive(wrapperPid) && !isPidAlive(pid)) return true;
      if (performance.now() >= deadline) return false;
      await delay(50);
    }
  };
  signalTask("SIGTERM");
  if (await waitForExit(2_000)) return;
  signalTask("SIGKILL");
  if (!(await waitForExit(1_000))) throw new Error("包装进程或业务进程尚未退出。");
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

    const meta = readJsonFile<LongTaskMetaFile>(t.metaPath);
    const receiptCode = typeof meta?.exitCode === "number" ? meta.exitCode : readLogExitReceipt(t.logPath);
    if (receiptCode !== null) {
      updated.push({
        ...t,
        pid: meta?.childPid ?? t.pid,
        wrapperPid: meta?.wrapperPid ?? t.wrapperPid,
        pendingUnitDescription: undefined,
        exitCode: receiptCode,
        status: receiptCode === 0 ? "done" : "failed",
        completedAt: meta?.completedAt ?? nowIso,
        processLostCount: 0,
        processLostFirstSeenAt: null,
        summary:
          receiptCode === 0
            ? "长任务已正常退出（exitCode=0）。"
            : `长任务异常退出（exitCode=${receiptCode}）。`,
      });
      continue;
    }

    try {
      if (t.launchMode === "systemd-user" && t.unitName) {
        if (t.pendingUnitDescription) {
          const owner = await querySystemdDispatchOwner(t.unitName, t.pendingUnitDescription, env);
          if (owner === "unknown") throw new Error("尚未确认 systemd 单元归属。");
          if (owner === "other") {
            updated.push(unownedSystemdDispatch(t));
            continue;
          }
        }
        try {
          await execFileAsync("systemctl", ["--user", "stop", "--", t.unitName], {
            timeout: 5000,
            env: systemdEnv(env),
          });
        } catch (error) {
          const unit = await querySystemdUnitState(t.unitName, env);
          if (unit?.activeState !== "inactive" && unit?.activeState !== "failed") throw error;
        }
      } else {
        await stopDetachedLongTask(t);
      }
      updated.push({
        ...t,
        pendingUnitDescription: undefined,
        cleanupRequestedAt: nowIso,
        status: "stopped",
        completedAt: new Date().toISOString(),
        summary: "工作流停止时已清理本 run 自建的本地长任务。",
      });
      cleanedTaskIds.push(t.taskId);
    } catch (err) {
      warnings.push(`清理长任务 ${t.taskId} 失败：${err instanceof Error ? err.message : String(err)}`);
      updated.push({ ...t, cleanupRequestedAt: nowIso, summary: "尚未确认长任务退出，可重试清理。" });
    }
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
    ok: stoppedTask.status !== "running",
    statusCode: stoppedTask.status === "running" ? 503 : 200,
    message:
      singleResult.warnings.length > 0
        ? `尚未确认长任务 ${taskId} 退出（${singleResult.warnings.join("；")}）。`
        : stoppedTask.ownedByRun
          ? stoppedTask.status === "stopped"
            ? `已停止本 run 自建长任务 ${taskId}（${stoppedTask.launchMode}${stoppedTask.unitName ? ` / ${stoppedTask.unitName}` : ""}）。`
            : `长任务 ${taskId} 已自然结束（${stoppedTask.status}${typeof stoppedTask.exitCode === "number" ? `, exitCode=${stoppedTask.exitCode}` : ""}），无需再停止。`
          : `长任务 ${taskId} 未找到匹配的 systemd 单元。`,
    tasks: nextTasks,
    task: stoppedTask,
    warnings: singleResult.warnings,
  };
}
