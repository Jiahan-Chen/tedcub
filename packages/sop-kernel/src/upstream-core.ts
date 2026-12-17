import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type {
  SopBackpropResult,
  SopGraphValidationResult,
  SopSanitizeResult,
  SopUpstreamUpdateCheck,
  TrailEntry,
  TrailSign,
  UpstreamCoreStatus,
} from "./types.js";

const STRICT_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultPrototypeRoot = path.resolve(__dirname, "../../..");
const defaultVendorDir = path.join(defaultPrototypeRoot, "vendor", "sop-md");
const defaultSyncScript = path.join(defaultPrototypeRoot, "scripts", "sync-sop-core.mjs");
const UPSTREAM_REPO_URL = "https://github.com/hooosberg/SOP.md";

export interface UpstreamSmellBucketRow {
  target: string;
  score: number;
  status: string;
  latest: string;
}

export interface UpstreamSmellResponse {
  ok: boolean;
  today?: string;
  workspace?: string;
  workspace_source?: string;
  sources?: string[];
  routing?: {
    inhibited: UpstreamSmellBucketRow[];
    cooling: UpstreamSmellBucketRow[];
    check_req: UpstreamSmellBucketRow[];
    active: UpstreamSmellBucketRow[];
    active_total?: number;
    faded: UpstreamSmellBucketRow[];
  };
  warnings?: string[];
  compaction_hints?: string[];
  error?: string;
}

export interface UpstreamActivateResponse {
  ok: boolean;
  mode?: "matched" | "catalog";
  server_version?: string;
  query?: string;
  today?: string;
  workspace?: string;
  workspace_source?: string;
  counts?: {
    masters: number;
    registered_nodes: number;
    mounts: number;
    trails_sources: number;
  };
  available_masters?: Array<{
    id: string;
    title: string;
    gate: string;
    triggers: string[];
  }>;
  master?: {
    id: string;
    title: string;
    gate: string;
    source: string;
    match_score: number;
    tied_alternatives?: string[];
  };
  env?: Record<string, string>;
  mounts?: Record<string, string>;
  units?: Array<{ ref: string; path: string; bind?: Record<string, string> }>;
  unfinished_runs?: Array<{
    run_id?: string;
    sop_id?: string;
    status?: string;
    stage?: string;
    path?: string;
    blockers?: string[];
  }>;
  field_notes?: Array<{ unit: string; notes: string[] }>;
  routing_scope?: string;
  routing_totals?: {
    inhibited: number;
    cooling: number;
    check_req: number;
    active: number;
    faded: number;
  };
  routing_guardrails?: {
    inhibited_targets: string[];
    cooling_targets: string[];
    check_req_targets: string[];
  };
  routing?: UpstreamSmellResponse["routing"];
  context_files?: number;
  context_bytes?: number;
  compaction_hints?: string[];
  warnings?: string[];
  error?: string;
}

function hasSopCore(dirPath?: string | null): boolean {
  if (!dirPath) return false;
  return fs.existsSync(path.join(dirPath, "sop_md", "core", "__init__.py"));
}

function readVersionFromDir(dirPath: string): string | null {
  const constantsPath = path.join(dirPath, "sop_md", "core", "constants.py");
  if (!fs.existsSync(constantsPath)) return null;
  try {
    const raw = fs.readFileSync(constantsPath, "utf8");
    const m = raw.match(/CLI_VERSION\s*=\s*["']([^"']+)["']/);
    return m?.[1] || null;
  } catch {
    return null;
  }
}

function readGitShortSha(dirPath: string): string | null {
  if (!fs.existsSync(path.join(dirPath, ".git"))) return null;
  try {
    return execFileSync("git", ["-C", dirPath, "rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

function readGitDirty(dirPath: string): boolean {
  if (!fs.existsSync(path.join(dirPath, ".git"))) return false;
  try {
    const out = execFileSync("git", ["-C", dirPath, "status", "--porcelain", "--", "sop_md"], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

function parseLatestTrailRow(
  row: UpstreamSmellBucketRow,
  bucket: TrailEntry["bucket"],
  source: "hub" | "local",
): TrailEntry {
  // Format from sop_md: "[YYYY-MM-DD <sign>] <note>"
  const m = row.latest.match(/^\[(\d{4}-\d{2}-\d{2})\s+([+\-x~!])\]\s*(.*)$/);
  const timestamp = m?.[1] || "";
  const sign = (m?.[2] as TrailSign) || (bucket === "inhibited" ? "x" : bucket === "cooling" ? "~" : "+");
  const note = m?.[3] || row.latest;
  const untilMatch = note.match(/until:(\d{4}-\d{2}-\d{2})/);
  const reqMatches = [...note.matchAll(/req:([a-zA-Z0-9_>=<.-]+)/g)].map((r) => r[1]);

  return {
    sign,
    target: row.target,
    note,
    timestamp,
    until: untilMatch?.[1],
    req: reqMatches.length > 0 ? reqMatches : undefined,
    score: row.score,
    status: row.status,
    bucket,
    source,
  };
}

export class UpstreamSopCoreBridge {
  private readonly sopCoreDir: string | null;
  private readonly vendorCoreDir: string;
  private readonly syncScriptPath: string;
  private readonly pythonBin: string;

  private smellCache = new Map<
    string,
    { at: number; signature: string; data: UpstreamSmellResponse }
  >();
  private catalogCache = new Map<string, { at: number; data: UpstreamActivateResponse }>();
  private readonly cacheTtlMs = 15_000;
  private readonly smellCacheMaxTtlMs = 120_000;
  private watcher: fs.FSWatcher | null = null;
  private watching = false;
  private hotReloadCount = 0;
  private lastHotReloadAt: string | null = null;

  constructor(options?: {
    sopCoreDir?: string | null;
    vendorCoreDir?: string | null;
    syncScriptPath?: string | null;
    pythonBin?: string;
    enableWatch?: boolean;
  }) {
    this.sopCoreDir = options?.sopCoreDir?.trim() || null;
    this.vendorCoreDir = options?.vendorCoreDir?.trim() || defaultVendorDir;
    this.syncScriptPath = options?.syncScriptPath?.trim() || defaultSyncScript;
    this.pythonBin = options?.pythonBin || process.env.PYTHON_BIN || "python3";

    if (options?.enableWatch !== false) {
      this.startLocalCoreWatcher();
    }
  }

  private startLocalCoreWatcher(): void {
    if (!hasSopCore(this.sopCoreDir) || !this.sopCoreDir) return;
    const watchRoot = path.join(this.sopCoreDir, "sop_md");
    try {
      this.watcher = fs.watch(watchRoot, { recursive: true }, (_eventType, filename) => {
        if (!filename) return;
        const name = String(filename);
        if (name.includes("__pycache__") || name.endsWith(".pyc")) return;
        if (!name.endsWith(".py") && !name.endsWith(".json")) return;
        this.invalidateCache();
        this.hotReloadCount += 1;
        this.lastHotReloadAt = new Date().toISOString();
        console.log(`[SOP Core Hot-Reload #${this.hotReloadCount}] sop_md/${name} changed -> cache cleared`);
      });
      // Never block process exit in tests or short-lived scripts
      this.watcher.unref();
      this.watching = true;
    } catch {
      this.watching = false;
    }
  }

  dispose(): void {
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    this.watching = false;
  }

  invalidateCache(): void {
    this.smellCache.clear();
    this.catalogCache.clear();
  }

  private resolveSource(): {
    mode: UpstreamCoreStatus["mode"];
    pythonPath: string | null;
  } {
    if (hasSopCore(this.sopCoreDir)) {
      return { mode: "local-dev", pythonPath: this.sopCoreDir };
    }
    if (hasSopCore(this.vendorCoreDir)) {
      return { mode: "vendored", pythonPath: this.vendorCoreDir };
    }
    return { mode: "python-env", pythonPath: null };
  }

  private buildEnv(pythonPath: string | null): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env, PYTHONUTF8: "1" };
    if (pythonPath) {
      env.PYTHONPATH = env.PYTHONPATH
        ? `${pythonPath}${path.delimiter}${env.PYTHONPATH}`
        : pythonPath;
    }
    return env;
  }

  getStatus(): UpstreamCoreStatus {
    const localDevConfigured = hasSopCore(this.sopCoreDir);
    const vendorReady = hasSopCore(this.vendorCoreDir);
    const resolved = this.resolveSource();

    let vendorMeta: { version?: string; commitSha?: string; syncedAt?: string } = {};
    const metaPath = path.join(this.vendorCoreDir, "SYNC_META.json");
    if (fs.existsSync(metaPath)) {
      try {
        vendorMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      } catch {
        // ignore invalid meta
      }
    }

    if (resolved.mode === "local-dev" && resolved.pythonPath) {
      const version = readVersionFromDir(resolved.pythonPath) || "0.3";
      const commitSha = readGitShortSha(resolved.pythonPath) || vendorMeta.commitSha || null;
      const vendorCommitSha = vendorMeta.commitSha || null;
      const localDirty = readGitDirty(resolved.pythonPath);
      const driftDetected = Boolean(
        localDirty || (commitSha && vendorCommitSha && commitSha !== vendorCommitSha),
      );
      return {
        available: true,
        mode: "local-dev",
        version,
        commitSha,
        vendorCommitSha,
        localDirty,
        driftDetected,
        watching: this.watching,
        hotReloadCount: this.hotReloadCount,
        lastHotReloadAt: this.lastHotReloadAt,
        syncedAt: vendorMeta.syncedAt || null,
        upstreamRepo: UPSTREAM_REPO_URL,
        localDevConfigured,
        vendorReady,
      };
    }

    if (resolved.mode === "vendored" && resolved.pythonPath) {
      const version = readVersionFromDir(resolved.pythonPath) || vendorMeta.version || "0.3";
      return {
        available: true,
        mode: "vendored",
        version,
        commitSha: vendorMeta.commitSha || null,
        vendorCommitSha: vendorMeta.commitSha || null,
        localDirty: false,
        driftDetected: false,
        watching: false,
        hotReloadCount: 0,
        lastHotReloadAt: null,
        syncedAt: vendorMeta.syncedAt || null,
        upstreamRepo: UPSTREAM_REPO_URL,
        localDevConfigured,
        vendorReady,
      };
    }

    // Probe system python environment
    try {
      const out = execFileSync(this.pythonBin, ["-m", "sop_md", "--version"], {
        encoding: "utf8",
        timeout: 2500,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      const vMatch = out.match(/([0-9]+\.[0-9]+(?:\.[0-9]+)?)/);
      return {
        available: true,
        mode: "python-env",
        version: vMatch?.[1] || out || "0.3",
        commitSha: null,
        syncedAt: null,
        upstreamRepo: UPSTREAM_REPO_URL,
        localDevConfigured,
        vendorReady,
      };
    } catch {
      return {
        available: false,
        mode: "fallback",
        version: "fallback",
        commitSha: null,
        syncedAt: null,
        upstreamRepo: UPSTREAM_REPO_URL,
        localDevConfigured,
        vendorReady,
      };
    }
  }

  private execJsonSync<T>(args: string[]): T | null {
    const resolved = this.resolveSource();
    try {
      const stdout = execFileSync(this.pythonBin, ["-m", "sop_md", ...args], {
        encoding: "utf8",
        timeout: 6000,
        env: this.buildEnv(resolved.pythonPath),
        stdio: ["ignore", "pipe", "pipe"],
      });
      return JSON.parse(stdout.trim()) as T;
    } catch (err: any) {
      // sop_md emits structured JSON to stdout even on exit code 1 (e.g. activate miss)
      const stdout = typeof err?.stdout === "string" ? err.stdout.trim() : "";
      if (stdout.startsWith("{")) {
        try {
          return JSON.parse(stdout) as T;
        } catch {
          return null;
        }
      }
      return null;
    }
  }

  private async execJsonAsync<T>(args: string[]): Promise<T | null> {
    const resolved = this.resolveSource();
    try {
      const { stdout } = await execFileAsync(this.pythonBin, ["-m", "sop_md", ...args], {
        encoding: "utf8",
        timeout: 6000,
        env: this.buildEnv(resolved.pythonPath),
      });
      return JSON.parse(stdout.trim()) as T;
    } catch (err: any) {
      const stdout = typeof err?.stdout === "string" ? err.stdout.trim() : "";
      if (stdout.startsWith("{")) {
        try {
          return JSON.parse(stdout) as T;
        } catch {
          return null;
        }
      }
      return null;
    }
  }

  catalogSync(workspaceDir: string): UpstreamActivateResponse | null {
    const cached = this.catalogCache.get(workspaceDir);
    if (cached && Date.now() - cached.at < this.cacheTtlMs) {
      return cached.data;
    }
    const res = this.execJsonSync<UpstreamActivateResponse>([
      "activate",
      "--query=*",
      "--json",
      "--",
      workspaceDir,
    ]);
    if (res && res.ok) {
      this.catalogCache.set(workspaceDir, { at: Date.now(), data: res });
    }
    return res;
  }

  async activate(workspaceDir: string, query: string): Promise<UpstreamActivateResponse | null> {
    const q = query.trim().slice(0, 500) || "*";
    return await this.execJsonAsync<UpstreamActivateResponse>([
      "activate",
      `--query=${q}`,
      "--json",
      "--",
      workspaceDir,
    ]);
  }

  private computeTrailsSignature(workspaceDir: string): string {
    const probes = [
      path.join(workspaceDir, "trails.log"),
      path.join(workspaceDir, "sop-workspace.yaml"),
    ];
    return probes
      .map((p) => {
        try {
          const st = fs.statSync(p);
          return `${st.mtimeMs}:${st.size}`;
        } catch {
          return "missing";
        }
      })
      .join("|");
  }

  smellSync(workspaceDir: string, targetFilter?: string): UpstreamSmellResponse | null {
    let sig = "";
    if (!targetFilter) {
      sig = this.computeTrailsSignature(workspaceDir);
      const cached = this.smellCache.get(workspaceDir);
      if (
        cached &&
        cached.signature === sig &&
        Date.now() - cached.at < this.smellCacheMaxTtlMs
      ) {
        return cached.data;
      }
    }
    const args = ["smell", "--json"];
    if (targetFilter?.trim()) {
      args.push(`--target=${targetFilter.trim()}`);
    }
    args.push("--", workspaceDir);
    const res = this.execJsonSync<UpstreamSmellResponse>(args);
    if (res && res.ok && !targetFilter) {
      this.smellCache.set(workspaceDir, {
        at: Date.now(),
        signature: sig || this.computeTrailsSignature(workspaceDir),
        data: res,
      });
    }
    return res;
  }

  smellAsTrailEntries(workspaceDir: string, source: "hub" | "local", targetFilter?: string): TrailEntry[] | null {
    const res = this.smellSync(workspaceDir, targetFilter);
    if (!res || !res.ok || !res.routing) return null;
    const out: TrailEntry[] = [];
    for (const row of res.routing.inhibited || []) {
      out.push(parseLatestTrailRow(row, "inhibited", source));
    }
    for (const row of res.routing.cooling || []) {
      out.push(parseLatestTrailRow(row, "cooling", source));
    }
    for (const row of res.routing.check_req || []) {
      out.push(parseLatestTrailRow(row, "check_req", source));
    }
    for (const row of res.routing.active || []) {
      out.push(parseLatestTrailRow(row, "active", source));
    }
    for (const row of res.routing.faded || []) {
      out.push(parseLatestTrailRow(row, "faded", source));
    }
    return out;
  }

  appendTrailSync(
    workspaceDir: string,
    params: {
      sign: TrailSign;
      target: string;
      note: string;
      until?: string;
      req?: string[];
      local?: boolean;
      evidence?: Record<string, unknown>;
      force?: boolean;
      allowLocalPaths?: boolean;
    },
  ): { ok: boolean; data?: Record<string, unknown>; ruleId?: string; error?: string } {
    const args = ["trail", "--json"];
    if (params.until?.trim()) {
      const cleanUntil = params.until.trim();
      if (!STRICT_ISO_DATE_RE.test(cleanUntil)) {
        return {
          ok: false,
          error: `无效的 until 日期「${cleanUntil}」，SOP.md v0.3.9 要求严格 YYYY-MM-DD 格式`,
        };
      }
      args.push(`--until=${cleanUntil}`);
    }
    if (params.req && params.req.length > 0) {
      for (const r of params.req) {
        if (r.trim()) args.push(`--req=${r.trim()}`);
      }
    }
    if (params.local) {
      args.push("--local");
    }
    if (params.evidence && Object.keys(params.evidence).length > 0) {
      args.push(`--evidence-json=${JSON.stringify(params.evidence)}`);
    }
    if (params.force) {
      args.push("--force");
    }
    if (params.allowLocalPaths) {
      args.push("--allow-local-paths");
    }
    args.push("--", workspaceDir, params.sign, params.target.trim(), params.note.trim());
    const res = this.execJsonSync<Record<string, unknown>>(args);
    this.invalidateCache();
    if (res && res.ok) {
      return { ok: true, data: res };
    }
    return {
      ok: false,
      ruleId: typeof res?.rule_id === "string" ? res.rule_id : undefined,
      error: typeof res?.error === "string" ? res.error : "调用上游 sop_md trail 失败",
    };
  }

  validateGraphSync(workspaceDir: string): SopGraphValidationResult {
    const t0 = Date.now();
    const res = this.execJsonSync<{
      ok?: boolean;
      workspace?: string;
      workspace_source?: string;
      counts?: {
        masters?: number;
        registered_nodes?: number;
        mounts?: number;
        runs_checked?: number;
      };
      errors?: string[];
      warnings?: string[];
      error?: string;
    }>(["validate-graph", "--json", "--", workspaceDir]);

    if (!res) {
      return {
        ok: false,
        errors: ["无法调用上游 sop_md validate-graph"],
        warnings: [],
        durationMs: Date.now() - t0,
      };
    }
    const errors = Array.isArray(res.errors)
      ? res.errors
      : typeof res.error === "string" && res.error
        ? [res.error]
        : [];
    return {
      ok: Boolean(res.ok),
      workspace: res.workspace,
      workspaceSource: res.workspace_source,
      counts: res.counts
        ? {
            masters: res.counts.masters ?? 0,
            registeredNodes: res.counts.registered_nodes ?? 0,
            mounts: res.counts.mounts ?? 0,
            runsChecked: res.counts.runs_checked ?? 0,
          }
        : undefined,
      errors,
      warnings: Array.isArray(res.warnings) ? res.warnings : [],
      durationMs: Date.now() - t0,
    };
  }

  backpropSync(
    workspaceDir: string,
    unitRef: string,
    title: string,
    note: string,
    options?: { allowLocalPaths?: boolean },
  ): SopBackpropResult {
    const cleanRef = unitRef.trim();
    const cleanTitle = title.trim();
    const cleanNote = note.trim();
    if (!cleanRef || !cleanTitle || !cleanNote) {
      return { ok: false, error: "unitRef、title、note 均不能为空" };
    }
    const args = [
      "backprop",
      "--json",
      `--title=${cleanTitle}`,
      `--note=${cleanNote}`,
    ];
    if (options?.allowLocalPaths) {
      args.push("--allow-local-paths");
    }
    args.push("--", workspaceDir, cleanRef);
    const res = this.execJsonSync<{
      ok?: boolean;
      workspace?: string;
      unit_ref?: string;
      file?: string;
      skipped_duplicate?: boolean;
      entry?: string;
      field_notes_count?: number;
      soft_cap_exceeded?: boolean;
      consolidation_hint?: string | null;
      rule_id?: string;
      error?: string;
    }>(args);
    this.invalidateCache();
    if (!res) {
      return { ok: false, error: "调用上游 sop_md backprop 失败" };
    }
    if (!res.ok) {
      return {
        ok: false,
        ruleId: typeof res.rule_id === "string" ? res.rule_id : undefined,
        error: res.error || "写入 Field Note 失败",
      };
    }
    return {
      ok: true,
      workspace: res.workspace,
      unitRef: res.unit_ref,
      file: res.file,
      skippedDuplicate: Boolean(res.skipped_duplicate),
      entry: res.entry,
      fieldNotesCount: res.field_notes_count,
      softCapExceeded: Boolean(res.soft_cap_exceeded),
      consolidationHint: res.consolidation_hint ?? null,
    };
  }

  initRunSync(
    workspaceDir: string,
    params: { runId: string; masterId?: string; stage?: string; status?: string },
  ): { ok: boolean; file?: string; data?: Record<string, unknown>; error?: string } {
    const args = ["init-run", "--json"];
    if (params.masterId?.trim()) args.push(`--master=${params.masterId.trim()}`);
    if (params.stage?.trim()) args.push(`--stage=${params.stage.trim()}`);
    if (params.status?.trim()) args.push(`--status=${params.status.trim()}`);
    args.push("--", workspaceDir, params.runId.trim());
    const res = this.execJsonSync<Record<string, unknown>>(args);
    this.invalidateCache();
    if (res && res.ok) {
      return { ok: true, file: typeof res.file === "string" ? res.file : undefined, data: res };
    }
    return {
      ok: false,
      error: typeof res?.error === "string" ? res.error : "调用上游 sop_md init-run 失败",
    };
  }

  updateRunSync(
    workspaceDir: string,
    params: {
      runId: string;
      stage?: string;
      status?: string;
      unit?: string;
      unitStatus?: string;
      note?: string;
      artifact?: string;
      blocker?: string;
      clearBlockers?: boolean;
      archive?: boolean;
      masterId?: string;
    },
  ): { ok: boolean; file?: string; data?: Record<string, unknown>; error?: string } {
    const args = ["update-run", "--json"];
    if (params.stage?.trim()) args.push(`--stage=${params.stage.trim()}`);
    if (params.status?.trim()) args.push(`--status=${params.status.trim()}`);
    if (params.unit?.trim()) args.push(`--unit=${params.unit.trim()}`);
    if (params.unitStatus?.trim()) args.push(`--unit-status=${params.unitStatus.trim()}`);
    if (params.note?.trim()) args.push(`--note=${params.note.trim()}`);
    if (params.artifact?.trim()) args.push(`--artifact=${params.artifact.trim()}`);
    if (params.blocker?.trim()) args.push(`--blocker=${params.blocker.trim()}`);
    if (params.clearBlockers) args.push("--clear-blockers");
    if (params.archive) args.push("--archive");
    if (params.masterId?.trim()) args.push(`--master=${params.masterId.trim()}`);
    args.push("--", workspaceDir, params.runId.trim());
    const res = this.execJsonSync<Record<string, unknown>>(args);
    this.invalidateCache();
    if (res && res.ok) {
      return { ok: true, file: typeof res.file === "string" ? res.file : undefined, data: res };
    }
    return {
      ok: false,
      error: typeof res?.error === "string" ? res.error : "调用上游 sop_md update-run 失败",
    };
  }

  sanitizeSync(targetPath: string, allowDomains: string[] = []): SopSanitizeResult {
    const args = ["sanitize", "--json"];
    for (const d of allowDomains) {
      if (d.trim()) args.push(`--allow-domain=${d.trim()}`);
    }
    args.push("--", targetPath);
    const res = this.execJsonSync<{
      ok?: boolean;
      target?: string;
      files_scanned?: number;
      findings?: string[];
      skipped_non_utf8?: string[];
      error?: string;
    }>(args);
    if (!res) {
      return {
        ok: false,
        filesScanned: 0,
        findings: [],
        skippedNonUtf8: [],
        error: "调用上游 sop_md sanitize 失败",
      };
    }
    return {
      ok: Boolean(res.ok),
      target: res.target,
      filesScanned: res.files_scanned ?? 0,
      findings: Array.isArray(res.findings) ? res.findings : [],
      skippedNonUtf8: Array.isArray(res.skipped_non_utf8) ? res.skipped_non_utf8 : [],
      error: res.error,
    };
  }

  async checkUpstreamUpdate(): Promise<SopUpstreamUpdateCheck> {
    const status = this.getStatus();
    const checkedAt = new Date().toISOString();
    const repoGitUrl = UPSTREAM_REPO_URL.endsWith(".git")
      ? UPSTREAM_REPO_URL
      : `${UPSTREAM_REPO_URL}.git`;
    try {
      const { stdout } = await execFileAsync("git", ["ls-remote", repoGitUrl, "HEAD"], {
        encoding: "utf8",
        timeout: 10_000,
      });
      const firstToken = stdout.trim().split(/\s+/)[0] || "";
      const remoteCommitSha = firstToken ? firstToken.slice(0, 7) : null;
      const vendorCommitSha = status.vendorCommitSha || null;
      const localCommitSha = status.commitSha || null;
      const updateAvailable = Boolean(
        remoteCommitSha &&
          ((vendorCommitSha && remoteCommitSha !== vendorCommitSha) ||
            (localCommitSha && remoteCommitSha !== localCommitSha)),
      );
      return {
        ok: true,
        upstreamRepo: UPSTREAM_REPO_URL,
        remoteCommitSha,
        localCommitSha,
        vendorCommitSha,
        updateAvailable,
        checkedAt,
      };
    } catch (err: any) {
      return {
        ok: false,
        upstreamRepo: UPSTREAM_REPO_URL,
        remoteCommitSha: null,
        localCommitSha: status.commitSha || null,
        vendorCommitSha: status.vendorCommitSha || null,
        updateAvailable: false,
        checkedAt,
        error: err?.message || "无法连接 GitHub 上游检查更新",
      };
    }
  }

  async syncVendor(source: "local" | "upstream" = "local"): Promise<{
    ok: boolean;
    status: UpstreamCoreStatus;
    message: string;
  }> {
    if (!fs.existsSync(this.syncScriptPath)) {
      return {
        ok: false,
        status: this.getStatus(),
        message: "未找到 sync-sop-core.mjs 同步脚本",
      };
    }
    const flag = source === "upstream" ? "--upstream" : "--local";
    try {
      const { stdout } = await execFileAsync(process.execPath, [this.syncScriptPath, flag], {
        encoding: "utf8",
        timeout: 35_000,
      });
      this.invalidateCache();
      const parsed = JSON.parse(stdout.trim()) as {
        ok?: boolean;
        version?: string;
        commitSha?: string;
        source?: string;
      };
      const nextStatus = this.getStatus();
      const modeHint =
        source === "upstream" && nextStatus.mode === "local-dev"
          ? "（内置镜像已更新；当前仍优先热加载本地 SOP_CORE_DIR）"
          : "";
      return {
        ok: Boolean(parsed.ok),
        status: nextStatus,
        message: `已从 ${parsed.source || source} 同步 SOP.md 内核 v${parsed.version || "?"}${parsed.commitSha ? ` (${parsed.commitSha})` : ""}${modeHint}`,
      };
    } catch (err: any) {
      const stderr = typeof err?.stderr === "string" ? err.stderr.trim() : "";
      let detail = err?.message || "同步失败";
      if (stderr.startsWith("{")) {
        try {
          const parsed = JSON.parse(stderr);
          if (parsed.error) detail = parsed.error;
        } catch {
          // keep detail
        }
      }
      return {
        ok: false,
        status: this.getStatus(),
        message: detail,
      };
    }
  }
}
