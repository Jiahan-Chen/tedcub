import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPidAlive } from "./process-guard.js";

export type ResourceIntentKind = "heavy" | "scan" | "light";
export type TrafficLightState = "green" | "yellow" | "red";

export interface HostResourceProfile {
  platform: NodeJS.Platform;
  arch: string;
  cpuCores: number;
  totalMemGB: number;
  freeMemGB: number;
  load1m: number;
  heavySlots: number;
  scanSlots: number;
}

export interface ResourceHolder {
  id: string;
  source: "in-process" | "detached";
  kind: "heavy" | "scan";
  roomId: string;
  ownerName?: string;
  label: string;
  pid?: number;
  startedAt: string;
  elapsedMs: number;
}

export interface ResourceWaiterInfo {
  kind: "heavy" | "scan";
  roomId: string;
  ownerName?: string;
  label: string;
  enqueuedAt: string;
}

export interface TrafficLightSnapshot {
  light: TrafficLightState;
  reason: string;
  host: HostResourceProfile;
  heavyUsed: number;
  heavyLimit: number;
  scanUsed: number;
  scanLimit: number;
  queueLength: number;
  holders: ResourceHolder[];
  waiters?: ResourceWaiterInfo[];
}

export interface DetachedRuntimeJobRecord {
  id: string;
  pid: number;
  pgid?: number;
  roomId?: string;
  label?: string;
  category?: ResourceIntentKind;
  commandPreview?: string;
  logPath?: string;
  startedAt?: string;
}

export interface ResourceAcquireOptions {
  kind: ResourceIntentKind;
  roomId: string;
  ownerName?: string;
  label: string;
  waitTimeoutMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
  onQueued?: (snapshot: TrafficLightSnapshot) => void;
}

export interface ResourceAcquireResult {
  granted: boolean;
  aborted?: boolean;
  deferredByResource?: boolean;
  resourceKind?: "heavy" | "scan";
  waitedMs: number;
  leaseId?: string;
  reason?: string;
  snapshot: TrafficLightSnapshot;
  release: () => void;
}

export interface HostProbeOverride {
  platform?: NodeJS.Platform;
  arch?: string;
  cpuCores?: number;
  totalMemGB?: number;
  freeMemGB?: number;
  load1m?: number;
}

export interface ResourceGateOptions {
  jobsFilePath?: string;
  defaultWaitTimeoutMs?: number;
  /** Extended wait budget when the blocking holder belongs to the same room (prevents self-collision aborts). */
  sameRoomWaitTimeoutMs?: number;
  defaultPollIntervalMs?: number;
  probeHost?: () => HostResourceProfile;
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function parsePositiveIntEnv(name: string): number | null {
  const raw = process.env[name]?.trim();
  if (!raw) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function computeRecommendedSlots(cpuCores: number, totalMemGB: number): {
  heavySlots: number;
  scanSlots: number;
} {
  const safeCores = Math.max(1, cpuCores);
  const safeMem = Math.max(1, totalMemGB);
  const rawHeavy = Math.floor(Math.min(safeCores / 4, safeMem / 12));
  const envHeavy = parsePositiveIntEnv("TEDCUB_HEAVY_SLOTS");
  const envScan = parsePositiveIntEnv("TEDCUB_SCAN_SLOTS");
  return {
    heavySlots: envHeavy ? clamp(envHeavy, 1, 8) : clamp(rawHeavy, 1, 4),
    scanSlots: envScan ? clamp(envScan, 1, 4) : 1,
  };
}

export function probeHostResourceProfile(override?: HostProbeOverride): HostResourceProfile {
  const platform = override?.platform ?? process.platform;
  const arch = override?.arch ?? process.arch;
  const cpuCores = Math.max(1, override?.cpuCores ?? (os.cpus()?.length || 2));
  const totalMemGB =
    override?.totalMemGB ?? Math.round((os.totalmem() / 1024 ** 3) * 10) / 10;
  const freeMemGB =
    override?.freeMemGB ?? Math.round((os.freemem() / 1024 ** 3) * 10) / 10;
  const load1m =
    override?.load1m ??
    Math.round(((os.loadavg()?.[0] ?? 0) || 0) * 100) / 100;
  const { heavySlots, scanSlots } = computeRecommendedSlots(cpuCores, totalMemGB);
  return {
    platform,
    arch,
    cpuCores,
    totalMemGB,
    freeMemGB,
    load1m,
    heavySlots,
    scanSlots,
  };
}

export function resolveRuntimeJobsFilePath(): string {
  const explicit = process.env.TEDCUB_RUNTIME_JOBS_FILE?.trim();
  if (explicit) return path.resolve(explicit);
  const dataDir = process.env.TEDCUB_DATA_DIR?.trim();
  const base = dataDir ? path.resolve(dataDir) : path.join(os.homedir(), ".tedcub");
  return path.join(base, "runtime-jobs.json");
}

function hasExitSentinelInLog(logPath: string | undefined): boolean {
  if (!logPath) return false;
  try {
    const st = fs.statSync(logPath);
    if (!st.isFile() || st.size === 0) return false;
    const readLen = Math.min(st.size, 1024);
    const fd = fs.openSync(logPath, "r");
    try {
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, Math.max(0, st.size - readLen));
      return /__TEDCUB_EXIT:-?\d+__/.test(buf.toString("utf8"));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

const SHELL_READ_PREFIX_RE = /^(?:git|ls|cat|head|tail|wc|echo|printf|pwd|which|env|ps|curl|node\s+-v)\b/i;

const HEAVY_EXEC_RE =
  /(?:^|[\\/\s"'`])(ffmpeg|hyperframes|remotion|xcodebuild|swift\s+build|cargo\s+build|docker\s+build|cmake\s+--build|playwright)\b|build-dmg\.sh|build-app\.(?:sh|ps1)|render_part|render_(?:master|video|scene|demo|muse)|compose_demo_video|tts_timeline|build_s\d+|assemble_master|prepare_segmented_audio/i;

const XCODEBUILD_READONLY_FLAG_RE =
  /\s-(?:list|version|showsdks|showBuildSettings|showdestinations|help|usage)\b/i;

const XCODEBUILD_HEAVY_ACTION_RE =
  /(?:^|\s)(?:build|test|archive|analyze|clean|install|build-for-testing|test-without-building|-exportArchive|-create-xcframework)\b/i;

function isReadOnlyXcodebuildSegment(segment: string): boolean {
  if (!/(?:^|[\\/\s"'`])xcodebuild\b/i.test(segment)) return false;
  if (XCODEBUILD_HEAVY_ACTION_RE.test(segment)) return false;
  return XCODEBUILD_READONLY_FLAG_RE.test(segment);
}

const RECURSIVE_GREP_RE =
  /(?:^|[\\/\s"'`])(?:grep|egrep|fgrep)\b[^\n]*?(?:\s-[a-zA-Z]*[rR]|\s--recursive\b)/i;

const FIND_CMD_RE = /(?:^|[\\/\s"'`])find\b\s+([^\n]+)/i;

function splitShellSegments(command: string): string[] {
  return command
    .split(/(?:&&|\|\||;|\||\n)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function stripQuotedArgs(segment: string): string {
  return segment.replace(/"[^"\\]*(?:\\.[^"\\]*)*"|'[^']*'/g, " ");
}

/**
 * Classifies whether a tool/command needs host compute coordination (`heavy` / `scan`)
 * or can execute freely with zero overhead (`light`).
 */
export function classifyResourceIntent(
  toolName: string,
  command?: string,
  rawInput?: Record<string, unknown>,
): { kind: ResourceIntentKind; label: string } {
  const lowerTool = (toolName || "").trim().toLowerCase();
  const cmd =
    (typeof command === "string" && command.trim()) ||
    (typeof rawInput?.CommandLine === "string" && rawInput.CommandLine.trim()) ||
    (typeof rawInput?.command === "string" && rawInput.command.trim()) ||
    (typeof rawInput?.cmd === "string" && rawInput.cmd.trim()) ||
    "";

  // Native non-shell tools are always light unless explicit wide search tool
  if (
    !cmd &&
    !/^(?:run_command|bash|shell|execute|command|grep_search|find_by_name)$/i.test(lowerTool)
  ) {
    return { kind: "light", label: lowerTool || "tool" };
  }

  if (cmd) {
    const segments = splitShellSegments(cmd);
    for (const seg of segments) {
      const unquoted = stripQuotedArgs(seg);
      // Skip benign read-only diagnostic commands (e.g. `grep ffmpeg foo.ts`, `git log`, `echo ...`)
      if (SHELL_READ_PREFIX_RE.test(seg) && !/build-dmg|build-app|render_part/i.test(seg)) {
        continue;
      }
      // `node ".../detach.mjs" -- <actual-heavy-command>` MUST inspect the full segment
      const checkTarget = /detach\.mjs/i.test(seg) ? seg : unquoted;
      if (isReadOnlyXcodebuildSegment(checkTarget)) {
        continue;
      }
      const heavyMatch =
        checkTarget.match(HEAVY_EXEC_RE) ||
        seg.match(
          /(?:build-dmg\.sh|build-app\.(?:sh|ps1)|render_part|render_(?:master|video|scene|demo|muse)|compose_demo_video|tts_timeline|build_s\d+|assemble_master|prepare_segmented_audio)/i,
        );
      if (heavyMatch) {
        const token = (heavyMatch[1] || heavyMatch[0] || "heavy-job").trim();
        return { kind: "heavy", label: path.basename(token) };
      }
      if (RECURSIVE_GREP_RE.test(unquoted) || RECURSIVE_GREP_RE.test(seg)) {
        return { kind: "scan", label: "递归文本检索 (grep -r)" };
      }
      const findMatch = unquoted.match(FIND_CMD_RE);
      if (findMatch) {
        const hasShallowMaxDepth = /-maxdepth\s+[1-4]\b/i.test(seg);
        if (!hasShallowMaxDepth) {
          return { kind: "scan", label: "深层目录扫描 (find)" };
        }
      }
    }
    return { kind: "light", label: "shell" };
  }

  // Built-in grep_search / find_by_name on a broad root (e.g. `/` or `$HOME` or parent workspace)
  if (lowerTool === "grep_search" || lowerTool === "find_by_name") {
    const searchPath = String(
      rawInput?.SearchPath || rawInput?.SearchDirectory || rawInput?.DirectoryPath || "",
    ).trim();
    if (searchPath) {
      const resolved = path.resolve(searchPath.startsWith("~/") ? path.join(os.homedir(), searchPath.slice(2)) : searchPath);
      const home = path.resolve(os.homedir());
      const depthFromHome = resolved.startsWith(home)
        ? resolved.slice(home.length).split(path.sep).filter(Boolean).length
        : 99;
      if (resolved === "/" || resolved === home || depthFromHome <= 2) {
        return { kind: "scan", label: `${lowerTool} (${path.basename(resolved) || "/"})` };
      }
    }
  }

  return { kind: "light", label: lowerTool || "tool" };
}

interface ActiveLease {
  id: string;
  kind: "heavy" | "scan";
  roomId: string;
  ownerName?: string;
  label: string;
  startedAtMs: number;
  startedAt: string;
}

interface Waiter {
  kind: "heavy" | "scan";
  roomId: string;
  ownerName?: string;
  label: string;
  enqueuedAt: string;
  resolve: () => void;
}

export class ResourceTrafficLightGate {
  private readonly leases = new Map<string, ActiveLease>();
  private readonly waiters: Waiter[] = [];
  private readonly listeners = new Set<(snap: TrafficLightSnapshot) => void>();
  private readonly jobsFilePathOverride?: string;
  private readonly defaultWaitTimeoutMs: number;
  private readonly sameRoomWaitTimeoutMs: number;
  private readonly defaultPollIntervalMs: number;
  private readonly probeHost: () => HostResourceProfile;

  constructor(opts: ResourceGateOptions = {}) {
    this.jobsFilePathOverride = opts.jobsFilePath;
    this.defaultWaitTimeoutMs = Math.max(200, opts.defaultWaitTimeoutMs ?? 20_000);
    this.sameRoomWaitTimeoutMs =
      opts.sameRoomWaitTimeoutMs !== undefined
        ? Math.max(100, opts.sameRoomWaitTimeoutMs)
        : opts.defaultWaitTimeoutMs !== undefined
          ? this.defaultWaitTimeoutMs
          : 90_000;
    this.defaultPollIntervalMs = Math.max(50, opts.defaultPollIntervalMs ?? 1_000);
    this.probeHost = opts.probeHost ?? (() => probeHostResourceProfile());
  }

  private getJobsFilePath(): string {
    return this.jobsFilePathOverride ?? resolveRuntimeJobsFilePath();
  }

  /**
   * Reads detached background jobs from `runtime-jobs.json`, pruning any dead PIDs
   * or already-finished jobs with `__TEDCUB_EXIT:` markers.
   */
  listDetachedJobs(): DetachedRuntimeJobRecord[] {
    const file = this.getJobsFilePath();
    if (!fs.existsSync(file)) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    const alive: DetachedRuntimeJobRecord[] = [];
    let dirty = false;
    for (const item of parsed) {
      if (!item || typeof item !== "object") {
        dirty = true;
        continue;
      }
      const rec = item as DetachedRuntimeJobRecord;
      if (!Number.isInteger(rec.pid) || rec.pid <= 0 || !isPidAlive(rec.pid) || hasExitSentinelInLog(rec.logPath)) {
        dirty = true;
        continue;
      }
      alive.push(rec);
    }
    if (dirty) {
      try {
        if (alive.length === 0) {
          fs.unlinkSync(file);
        } else {
          const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
          fs.writeFileSync(tmp, `${JSON.stringify(alive, null, 2)}\n`, "utf8");
          fs.renameSync(tmp, file);
        }
      } catch {
        // ignore read-only cleanup failure
      }
    }
    return alive;
  }

  getSnapshot(): TrafficLightSnapshot {
    const host = this.probeHost();
    const now = Date.now();
    const holders: ResourceHolder[] = [];
    let heavyUsed = 0;
    let scanUsed = 0;

    for (const lease of this.leases.values()) {
      if (lease.kind === "heavy") heavyUsed += 1;
      else scanUsed += 1;
      holders.push({
        id: lease.id,
        source: "in-process",
        kind: lease.kind,
        roomId: lease.roomId,
        ownerName: lease.ownerName,
        label: lease.label,
        startedAt: lease.startedAt,
        elapsedMs: Math.max(0, now - lease.startedAtMs),
      });
    }

    for (const job of this.listDetachedJobs()) {
      const cat = job.category === "scan" ? "scan" : job.category === "heavy" ? "heavy" : null;
      if (!cat) continue;
      if (cat === "heavy") heavyUsed += 1;
      else scanUsed += 1;
      const startedMs = job.startedAt ? Date.parse(job.startedAt) : NaN;
      holders.push({
        id: job.id || `pid_${job.pid}`,
        source: "detached",
        kind: cat,
        roomId: job.roomId || "detached",
        label: job.label || job.commandPreview || `PID ${job.pid}`,
        pid: job.pid,
        startedAt: job.startedAt || new Date(now).toISOString(),
        elapsedMs: Number.isFinite(startedMs) ? Math.max(0, now - startedMs) : 0,
      });
    }

    const isPosixLoadAvailable = host.platform !== "win32" && host.load1m > 0;
    // macOS (Darwin) loadavg counts uninterruptible Mach/I/O/CoreSimulator threads, not just CPU%,
    // so routine desktop/simulator workloads easily sit at 1.2x–3.0x cores without CPU starvation.
    const loadElevatedMultiplier = host.platform === "darwin" ? 2.5 : 0.75;
    const loadCriticalMultiplier = host.platform === "darwin" ? 4.5 : 1.25;
    const loadElevated = isPosixLoadAvailable && host.load1m >= host.cpuCores * loadElevatedMultiplier;
    const loadCritical = isPosixLoadAvailable && host.load1m >= host.cpuCores * loadCriticalMultiplier;
    const memCritical = this.isMemCritical(host);

    let light: TrafficLightState = "green";
    const reasons: string[] = [];

    if (loadCritical || memCritical) {
      light = "red";
      if (loadCritical) reasons.push(`系统负载过高 (${host.load1m.toFixed(1)}/${host.cpuCores}核)`);
      if (memCritical) reasons.push(`可用内存吃紧 (${host.freeMemGB}GB/${host.totalMemGB}GB)`);
    } else if (heavyUsed >= host.heavySlots || scanUsed >= host.scanSlots || loadElevated) {
      light = "yellow";
      if (heavyUsed >= host.heavySlots) reasons.push(`重算力槽位 ${heavyUsed}/${host.heavySlots} 已占满`);
      if (scanUsed >= host.scanSlots) reasons.push(`全盘检索槽位 ${scanUsed}/${host.scanSlots} 已占满`);
      if (loadElevated) reasons.push(`CPU 负载偏高 (${host.load1m.toFixed(1)}/${host.cpuCores}核)`);
    }

    return {
      light,
      reason: reasons.length > 0 ? reasons.join("；") : "宿主机算力充裕",
      host,
      heavyUsed,
      heavyLimit: host.heavySlots,
      scanUsed,
      scanLimit: host.scanSlots,
      queueLength: this.waiters.length,
      holders,
      ...(this.waiters.length > 0
        ? {
            waiters: this.waiters.map((w) => ({
              kind: w.kind,
              roomId: w.roomId,
              ...(w.ownerName ? { ownerName: w.ownerName } : {}),
              label: w.label,
              enqueuedAt: w.enqueuedAt,
            })),
          }
        : {}),
    };
  }

  subscribe(listener: (snap: TrafficLightSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emitSnapshot(snap: TrafficLightSnapshot = this.getSnapshot()): void {
    for (const fn of Array.from(this.listeners)) {
      try {
        fn(snap);
      } catch {
        // ignore listener failure
      }
    }
  }

  canAcquireNow(kind: "heavy" | "scan", snap: TrafficLightSnapshot = this.getSnapshot()): boolean {
    return this.canGrant(kind, snap);
  }

  private isMemCritical(host: HostResourceProfile): boolean {
    return (
      host.platform !== "darwin" &&
      host.totalMemGB >= 4 &&
      host.freeMemGB > 0 &&
      host.freeMemGB / host.totalMemGB < 0.08
    );
  }

  private canGrant(kind: "heavy" | "scan", snap: TrafficLightSnapshot): boolean {
    if (this.isMemCritical(snap.host)) return false;
    if (snap.light === "red") {
      // Single-worker guaranteed admission: high load1m alone must NEVER starve a lone worker
      // when zero Tedcub heavy/scan slots are occupied (prevents macOS load1m tail-wave deadlocks).
      const hasActiveWork = snap.heavyUsed > 0 || snap.scanUsed > 0;
      if (hasActiveWork) return false;
      return kind === "heavy" ? snap.heavyLimit > 0 : snap.scanLimit > 0;
    }
    if (kind === "heavy") return snap.heavyUsed < snap.heavyLimit;
    return snap.scanUsed < snap.scanLimit;
  }

  private wakeWaiters(): void {
    const batch = this.waiters.splice(0, this.waiters.length);
    for (const w of batch) {
      try {
        w.resolve();
      } catch {
        // ignore
      }
    }
  }

  private grantLease(opts: {
    kind: "heavy" | "scan";
    roomId: string;
    ownerName?: string;
    label: string;
  }): { leaseId: string; release: () => void } {
    const id = `lease_${crypto.randomBytes(4).toString("hex")}`;
    const now = Date.now();
    this.leases.set(id, {
      id,
      kind: opts.kind,
      roomId: opts.roomId,
      ownerName: opts.ownerName,
      label: opts.label,
      startedAtMs: now,
      startedAt: new Date(now).toISOString(),
    });
    this.emitSnapshot();
    let released = false;
    return {
      leaseId: id,
      release: () => {
        if (released) return;
        released = true;
        if (this.leases.delete(id)) {
          this.wakeWaiters();
          this.emitSnapshot();
        }
      },
    };
  }

  /**
   * Non-blocking observational lease (used when an external tool skipped permission handshake
   * so other rooms/tools immediately see the occupied compute slot).
   */
  observeExternal(opts: {
    kind: ResourceIntentKind;
    roomId: string;
    ownerName?: string;
    label: string;
  }): { leaseId?: string; release: () => void } {
    if (opts.kind === "light") {
      return { release: () => {} };
    }
    return this.grantLease({
      kind: opts.kind,
      roomId: opts.roomId,
      ownerName: opts.ownerName,
      label: opts.label,
    });
  }

  private isSameRoomOnlyBlocker(
    kind: "heavy" | "scan",
    roomId: string,
    snap: TrafficLightSnapshot,
  ): boolean {
    if (!roomId || this.isMemCritical(snap.host)) return false;
    const sameKindHolders = snap.holders.filter((h) => h.kind === kind);
    if (sameKindHolders.length === 0) return false;
    return sameKindHolders.every((h) => h.roomId === roomId);
  }

  /**
   * Acquires a compute slot under the host traffic light.
   * - `light`: returns immediately (0 overhead).
   * - `heavy` / `scan`: acquires when slot is free & light != red; otherwise soft-queues up to `waitTimeoutMs`
   *   (or `sameRoomWaitTimeoutMs` when waiting on the same room's own parallel build/render).
   */
  async acquire(opts: ResourceAcquireOptions): Promise<ResourceAcquireResult> {
    if (opts.kind === "light") {
      return {
        granted: true,
        waitedMs: 0,
        snapshot: this.getSnapshot(),
        release: () => {},
      };
    }

    const kind = opts.kind;
    const startAt = Date.now();
    const waitTimeoutMs = Math.max(100, opts.waitTimeoutMs ?? this.defaultWaitTimeoutMs);
    const pollIntervalMs = Math.max(50, opts.pollIntervalMs ?? this.defaultPollIntervalMs);
    let notifiedQueue = false;

    while (true) {
      if (opts.signal?.aborted) {
        return {
          granted: false,
          aborted: true,
          waitedMs: Date.now() - startAt,
          snapshot: this.getSnapshot(),
          reason: "任务已取消，停止等待宿主机算力槽位",
          release: () => {},
        };
      }

      const snap = this.getSnapshot();
      if (this.canGrant(kind, snap)) {
        const { leaseId, release } = this.grantLease({
          kind,
          roomId: opts.roomId,
          ownerName: opts.ownerName,
          label: opts.label,
        });
        return {
          granted: true,
          waitedMs: Date.now() - startAt,
          leaseId,
          snapshot: this.getSnapshot(),
          release,
        };
      }

      const effectiveTimeoutMs =
        opts.waitTimeoutMs === undefined && this.isSameRoomOnlyBlocker(kind, opts.roomId, snap)
          ? Math.max(waitTimeoutMs, this.sameRoomWaitTimeoutMs)
          : waitTimeoutMs;
      const remaining = startAt + effectiveTimeoutMs - Date.now();
      if (remaining <= 0) {
        const holdersText = snap.holders
          .slice(0, 3)
          .map((h) => `${h.ownerName || h.roomId}: ${h.label}${h.pid ? ` (PID ${h.pid})` : ""}`)
          .join("；");
        return {
          granted: false,
          aborted: false,
          deferredByResource: true,
          resourceKind: kind,
          waitedMs: Date.now() - startAt,
          snapshot: snap,
          reason:
            `🚦 宿主机算力红绿灯暂为${snap.light === "red" ? "🔴 红灯（高负载保护）" : "🟡 黄灯（算力排队中）"}：` +
            `${snap.reason}${holdersText ? `；当前占用：${holdersText}` : ""}。` +
            `已等待 ${Math.round((Date.now() - startAt) / 1000)}s 仍未空闲，请勿强行并发拉起重任务；` +
            `可先跳过/改为轻量操作，或调用 tedcub_schedule(purpose="self_check", waitForResource="${kind}", delaySeconds=120) 登记算力排队（前序槽位一空闲即刻自动唤醒，无需干等满 120s）。`,
          release: () => {},
        };
      }

      if (!notifiedQueue) {
        notifiedQueue = true;
        opts.onQueued?.(snap);
      }

      await new Promise<void>((resolve) => {
        let settled = false;
        let waiterObj: Waiter;
        let timer: NodeJS.Timeout;

        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          opts.signal?.removeEventListener("abort", finish);
          const idx = this.waiters.indexOf(waiterObj);
          if (idx >= 0) {
            this.waiters.splice(idx, 1);
            this.emitSnapshot();
          }
          resolve();
        };

        waiterObj = {
          kind,
          roomId: opts.roomId,
          ownerName: opts.ownerName,
          label: opts.label,
          enqueuedAt: new Date().toISOString(),
          resolve: finish,
        };
        this.waiters.push(waiterObj);
        this.emitSnapshot();
        timer = setTimeout(finish, Math.min(pollIntervalMs, remaining));
        opts.signal?.addEventListener("abort", finish, { once: true });
      });
    }
  }

  /**
   * Formats a compact 1-2 line tail prompt block ONLY when the machine is yellow or red.
   * Returns empty string on green light (0 extra tokens, 0 KV cache impact).
   */
  formatBusyTailPrompt(locale: "zh-CN" | "en" = "zh-CN", snap = this.getSnapshot()): string {
    if (snap.light === "green") return "";
    const isZh = locale !== "en";
    const holdersText = snap.holders
      .slice(0, 3)
      .map((h) => {
        const secs = Math.max(1, Math.round(h.elapsedMs / 1000));
        const who = h.ownerName ? `[${h.ownerName}] ` : "";
        const pidPart = h.pid ? ` (PID ${h.pid})` : "";
        return `${who}${h.label}${pidPart} · ${secs}s`;
      })
      .join(isZh ? "；" : "; ");

    if (!isZh) {
      const icon = snap.light === "red" ? "🔴 RED" : "🟡 YELLOW";
      return [
        `🚦 Host Compute Traffic Light: ${icon} (${snap.host.cpuCores}c/${snap.host.totalMemGB}GB · heavy ${snap.heavyUsed}/${snap.heavyLimit} · scan ${snap.scanUsed}/${snap.scanLimit} · load ${snap.host.load1m.toFixed(1)})`,
        holdersText ? `Active heavy/scan jobs: ${holdersText}` : "",
        `Rule: Do NOT launch concurrent video renders, heavy builds, or broad recursive grep/find scans. Serialize heavy work (max ${snap.heavyLimit} at a time) or queue via tedcub_schedule(purpose="self_check", waitForResource="heavy", delaySeconds=120) so you wake up immediately once the slot frees.`,
      ]
        .filter(Boolean)
        .join("\n");
    }

    const icon = snap.light === "red" ? "🔴 红灯（高负载）" : "🟡 黄灯（算力占用中）";
    return [
      `🚦 宿主机算力红绿灯：${icon}（${snap.host.cpuCores}核/${snap.host.totalMemGB}GB · 重算力槽 ${snap.heavyUsed}/${snap.heavyLimit} · 检索槽 ${snap.scanUsed}/${snap.scanLimit} · 负载 ${snap.host.load1m.toFixed(1)}）`,
      holdersText ? `当前占用任务：${holdersText}` : "",
      `协同纪律：严禁并发拉起多个视频渲染/重编译/宽目录递归扫描；如需执行重任务请串行等待（本机并发上限 ${snap.heavyLimit}）或调用 tedcub_schedule(purpose="self_check", waitForResource="heavy", delaySeconds=120) 登记算力排队（槽位空闲即秒级唤醒）。`,
    ]
      .filter(Boolean)
      .join("\n");
  }
}

export const resourceGate = new ResourceTrafficLightGate();
