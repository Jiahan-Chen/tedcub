import fs from "node:fs";
import path from "node:path";
import type {
  WorkflowModelCandidate,
  WorkflowProfileConfig,
  WorkflowProfilesFile,
  WorkflowStageId,
  WorkflowStageTemplate,
} from "@chat-sop/sop-kernel";

export const WORKFLOW_STAGE_ORDER: WorkflowStageId[] = [
  "research",
  "backend",
  "frontend",
  "review",
  "summary",
];

export const MAGPIE_DEFAULT_BASE_URL = "http://127.0.0.1:3425/v1";

export const DEFAULT_CONCURRENCY_LIMITS: Record<string, number> = {
  "claude-cli": 3,
  "codex-cli": 3,
  "gemini-cli": 3,
  "local-model": 2,
  ollama: 2,
  "openai-compatible": 4,
};

export const DEFAULT_STAGE_SKILLS: Record<
  WorkflowStageId,
  { available: readonly string[]; required: readonly string[] }
> = {
  research: {
    available: [
      "hub-contract-design",
      "hub-data-migration-audit",
      "deep-research",
      "reverse-engineer-anything",
      "nsfc-literature",
    ],
    required: [],
  },
  frontend: {
    available: [
      "hub-frontend-incremental",
      "hub-frontend-states-a11y",
      "hub-data-viz-ui",
      "cua-driver",
    ],
    required: [],
  },
  backend: {
    available: [
      "hub-systematic-debugging",
      "hub-backend-reliability",
      "hub-test-verification",
      "hub-security-boundaries",
      "reverse-engineer-anything",
    ],
    required: [],
  },
  review: {
    available: [
      "review-agent",
      "hub-review-user-journey",
      "hub-security-boundaries",
      "cua-driver",
    ],
    required: [],
  },
  summary: {
    available: ["natural-writing", "hub-release-checklist", "stop-slop"],
    required: [],
  },
};

function cloneDefaultStageSkills(stage: WorkflowStageId): { available: string[]; required: string[] } {
  const def = DEFAULT_STAGE_SKILLS[stage];
  return {
    available: [...def.available],
    required: [...def.required],
  };
}

export function buildDefaultWorkflowProfilesFile(): WorkflowProfilesFile {
  return {
    schemaVersion: 1,
    active: "default",
    concurrencyLimits: { ...DEFAULT_CONCURRENCY_LIMITS },
    profiles: {
      default: {
        description: "原生三巨头（带三级候选链）",
        stages: {
          research: {
            primary: { mode: "gemini-cli", model: "gemini-4-neon-high", effort: "high" },
            fallbacks: [
              { mode: "claude-cli", model: "claude-opus-5-5", effort: "high" },
              { mode: "codex-cli", model: "gpt-6.3-astra", effort: "high" },
            ],
            sameModelRetries: 0,
            authPreset: "readonly",
            skills: cloneDefaultStageSkills("research"),
          },
          frontend: {
            primary: { mode: "claude-cli", model: "claude-opus-5-5", effort: "high" },
            fallbacks: [
              { mode: "gemini-cli", model: "gemini-4-neon-high", effort: "high" },
              { mode: "codex-cli", model: "gpt-6.2-sol", effort: "high" },
            ],
            sameModelRetries: 1,
            authPreset: "workspace",
            skills: cloneDefaultStageSkills("frontend"),
          },
          backend: {
            primary: { mode: "codex-cli", model: "gpt-6.2-sol", effort: "high" },
            fallbacks: [
              { mode: "claude-cli", model: "claude-opus-5-5", effort: "high" },
              { mode: "gemini-cli", model: "gemini-4-neon-high", effort: "high" },
            ],
            sameModelRetries: 0,
            authPreset: "workspace",
            skills: cloneDefaultStageSkills("backend"),
          },
          review: {
            primary: { mode: "codex-cli", model: "gpt-6.3-astra", effort: "high" },
            fallbacks: [
              { mode: "gemini-cli", model: "gemini-4-neon-high", effort: "high" },
              { mode: "claude-cli", model: "claude-opus-5-5", effort: "high" },
            ],
            sameModelRetries: 0,
            authPreset: "readonly",
            skills: cloneDefaultStageSkills("review"),
          },
          summary: {
            primary: { mode: "claude-cli", model: "claude-opus-5-5", effort: "high" },
            fallbacks: [
              { mode: "gemini-cli", model: "gemini-4-neon-high", effort: "high" },
              { mode: "codex-cli", model: "gpt-6.3-astra", effort: "high" },
            ],
            sameModelRetries: 0,
            authPreset: "readonly",
            skills: cloneDefaultStageSkills("summary"),
          },
        },
      },
      "local-only": {
        description: "全本地（Magpie 直连 Pi Harness，不经过 codex-cli）",
        stages: {
          research: {
            primary: { mode: "openai-compatible", model: "local-model/local-current", baseUrl: MAGPIE_DEFAULT_BASE_URL },
            fallbacks: [],
            sameModelRetries: 0,
            authPreset: "readonly",
            skills: cloneDefaultStageSkills("research"),
          },
          frontend: {
            primary: { mode: "openai-compatible", model: "local-model/local-current", baseUrl: MAGPIE_DEFAULT_BASE_URL },
            fallbacks: [],
            sameModelRetries: 1,
            authPreset: "workspace",
            skills: cloneDefaultStageSkills("frontend"),
          },
          backend: {
            primary: { mode: "openai-compatible", model: "local-model/local-current", baseUrl: MAGPIE_DEFAULT_BASE_URL },
            fallbacks: [],
            sameModelRetries: 0,
            authPreset: "workspace",
            skills: cloneDefaultStageSkills("backend"),
          },
          review: {
            primary: { mode: "openai-compatible", model: "local-model/local-current", baseUrl: MAGPIE_DEFAULT_BASE_URL },
            fallbacks: [],
            sameModelRetries: 0,
            authPreset: "readonly",
            skills: cloneDefaultStageSkills("review"),
          },
          summary: {
            primary: { mode: "openai-compatible", model: "local-model/local-current", baseUrl: MAGPIE_DEFAULT_BASE_URL },
            fallbacks: [],
            sameModelRetries: 0,
            authPreset: "readonly",
            skills: cloneDefaultStageSkills("summary"),
          },
        },
      },
      "magpie-only": {
        description: "Magpie 三模型（openai-compatible 直连 Pi Harness，零 Codex 中转）",
        stages: {
          research: {
            primary: { mode: "openai-compatible", model: "deepseek/deepseek-flash", baseUrl: MAGPIE_DEFAULT_BASE_URL },
            fallbacks: [{ mode: "openai-compatible", model: "xiaomi/mimo-v2.6-pro", baseUrl: MAGPIE_DEFAULT_BASE_URL }],
            sameModelRetries: 0,
            authPreset: "readonly",
            skills: cloneDefaultStageSkills("research"),
          },
          frontend: {
            primary: { mode: "openai-compatible", model: "xiaomi/mimo-v2.6-pro", baseUrl: MAGPIE_DEFAULT_BASE_URL },
            fallbacks: [{ mode: "openai-compatible", model: "deepseek/deepseek-flash", baseUrl: MAGPIE_DEFAULT_BASE_URL }],
            sameModelRetries: 1,
            authPreset: "workspace",
            skills: cloneDefaultStageSkills("frontend"),
          },
          backend: {
            primary: { mode: "openai-compatible", model: "xiaomi/mimo-v2.6-pro", baseUrl: MAGPIE_DEFAULT_BASE_URL },
            fallbacks: [{ mode: "openai-compatible", model: "deepseek/deepseek-flash", baseUrl: MAGPIE_DEFAULT_BASE_URL }],
            sameModelRetries: 0,
            authPreset: "workspace",
            skills: cloneDefaultStageSkills("backend"),
          },
          review: {
            primary: { mode: "openai-compatible", model: "deepseek/deepseek-flash", baseUrl: MAGPIE_DEFAULT_BASE_URL },
            fallbacks: [{ mode: "openai-compatible", model: "xiaomi/mimo-v2.6-pro", baseUrl: MAGPIE_DEFAULT_BASE_URL }],
            sameModelRetries: 0,
            authPreset: "readonly",
            skills: cloneDefaultStageSkills("review"),
          },
          summary: {
            primary: { mode: "openai-compatible", model: "local-model/local-current", baseUrl: MAGPIE_DEFAULT_BASE_URL },
            fallbacks: [{ mode: "openai-compatible", model: "deepseek/deepseek-flash", baseUrl: MAGPIE_DEFAULT_BASE_URL }],
            sameModelRetries: 0,
            authPreset: "readonly",
            skills: cloneDefaultStageSkills("summary"),
          },
        },
      },
    },
  };
}

export function resolveWorkflowProfilesPath(dataDir: string): string {
  return path.join(dataDir, "workflow-profiles.json");
}

export function normalizeProfilesFile(raw: unknown): WorkflowProfilesFile {
  const defaults = buildDefaultWorkflowProfilesFile();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return defaults;
  }
  const obj = raw as Partial<WorkflowProfilesFile>;
  const profiles: Record<string, WorkflowProfileConfig> = { ...defaults.profiles };
  if (obj.profiles && typeof obj.profiles === "object") {
    for (const [key, value] of Object.entries(obj.profiles)) {
      if (!value || typeof value !== "object" || !value.stages) continue;
      const base = defaults.profiles[key] || defaults.profiles.default;
      const mergedStages = {} as Record<WorkflowStageId, WorkflowStageTemplate>;
      for (const stage of WORKFLOW_STAGE_ORDER) {
        const s = value.stages[stage] || base.stages[stage];
        mergedStages[stage] = {
          primary: s.primary,
          fallbacks: Array.isArray(s.fallbacks) ? s.fallbacks : [],
          sameModelRetries:
            typeof s.sameModelRetries === "number" && s.sameModelRetries >= 0
              ? Math.floor(s.sameModelRetries)
              : 0,
          authPreset: s.authPreset || base.stages[stage].authPreset,
          systemPrompt: s.systemPrompt,
          skills: s.skills === undefined ? cloneDefaultStageSkills(stage) : s.skills,
        };
      }
      profiles[key] = {
        description: value.description || base.description,
        stages: mergedStages,
      };
    }
  }
  const active =
    typeof obj.active === "string" && profiles[obj.active] ? obj.active : defaults.active;
  return {
    schemaVersion: 1,
    active,
    concurrencyLimits: {
      ...DEFAULT_CONCURRENCY_LIMITS,
      ...(obj.concurrencyLimits && typeof obj.concurrencyLimits === "object"
        ? obj.concurrencyLimits
        : {}),
    },
    profiles,
  };
}

export function readWorkflowProfilesFile(filePath: string): WorkflowProfilesFile {
  const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected a workflow profiles object");
  }
  return normalizeProfilesFile(parsed);
}

export function loadOrInitWorkflowProfiles(dataDir: string): WorkflowProfilesFile {
  const filePath = resolveWorkflowProfilesPath(dataDir);
  if (!fs.existsSync(filePath)) {
    const defaults = buildDefaultWorkflowProfilesFile();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(defaults, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, filePath);
    return defaults;
  }
  try {
    return readWorkflowProfilesFile(filePath);
  } catch {
    console.warn(`[WorkflowRunner] Could not read ${filePath}, using built-in profiles at startup`);
    return buildDefaultWorkflowProfilesFile();
  }
}

export function resolveStageCandidateChain(
  profile: WorkflowProfileConfig,
  stage: WorkflowStageId,
  runModelOverride?: Partial<Record<WorkflowStageId, WorkflowModelCandidate>>,
): {
  template: WorkflowStageTemplate;
  candidates: WorkflowModelCandidate[];
} {
  const template = profile.stages[stage];
  const override = runModelOverride?.[stage];
  const rawChain: WorkflowModelCandidate[] = override
    ? [override, template.primary, ...(template.fallbacks || [])]
    : [template.primary, ...(template.fallbacks || [])];
  const seen = new Set<string>();
  const candidates: WorkflowModelCandidate[] = [];
  for (const c of rawChain) {
    if (!c?.mode || !c?.model) continue;
    const key = `${c.mode}::${c.model}::${c.effort || ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({ ...c });
  }
  return { template, candidates };
}

export function validateProfileAgainstEnabledModes(
  profileName: string,
  profile: WorkflowProfileConfig,
  enabledModes: ReadonlySet<string>,
  options?: {
    skipFrontend?: boolean;
    skipBackend?: boolean;
    models?: Partial<Record<WorkflowStageId, WorkflowModelCandidate>>;
  },
): { ok: true } | { ok: false; error: string } {
  if (enabledModes.size === 0) return { ok: true };
  const missing: string[] = [];
  for (const stage of WORKFLOW_STAGE_ORDER) {
    if (stage === "frontend" && options?.skipFrontend) continue;
    if (stage === "backend" && options?.skipBackend) continue;
    const { candidates } = resolveStageCandidateChain(profile, stage, options?.models);
    const hasAnyEnabled = candidates.some((c) => enabledModes.has(c.mode));
    if (!hasAnyEnabled) {
      const modes = Array.from(new Set(candidates.map((c) => c.mode))).join(" / ");
      missing.push(`${stage}（需要 ${modes}）`);
    }
  }
  if (missing.length > 0) {
    return {
      ok: false,
      error: `工作流模板「${profileName}」启动前校验失败，以下阶段没有已启用的可用模型通道：${missing.join("、")}。请先在设置中启用对应 provider 或切换其他 profile（如 local-only / magpie-only）。`,
    };
  }
  return { ok: true };
}

export function resolveConcurrencyBucket(candidate: Pick<WorkflowModelCandidate, "mode" | "model">): string {
  const model = (candidate.model || "").trim().toLowerCase();
  const mode = (candidate.mode || "").trim().toLowerCase();
  if (model.startsWith("local-model/") || mode === "ollama") {
    return "local-model";
  }
  return mode || "default";
}

interface PendingWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

/**
 * Per-provider semaphore with FIFO waiting and live limit changes.
 */
export class ProviderConcurrencyGate {
  private limits: Record<string, number>;
  private readonly inFlight = new Map<string, number>();
  private readonly queues = new Map<string, PendingWaiter[]>();

  constructor(limits?: Record<string, number>) {
    this.limits = { ...DEFAULT_CONCURRENCY_LIMITS, ...(limits || {}) };
  }

  updateLimits(nextLimits?: Record<string, number>): void {
    this.limits = { ...DEFAULT_CONCURRENCY_LIMITS, ...nextLimits };
    for (const bucket of this.queues.keys()) {
      this.admitWaiters(bucket);
    }
  }

  getLimit(bucket: string): number {
    const raw = this.limits[bucket];
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1) {
      return Math.floor(raw);
    }
    return 1;
  }

  getSnapshot(): Record<string, { limit: number; active: number; queued: number }> {
    const keys = new Set<string>([
      ...Object.keys(this.limits),
      ...this.inFlight.keys(),
      ...this.queues.keys(),
    ]);
    const out: Record<string, { limit: number; active: number; queued: number }> = {};
    for (const k of keys) {
      out[k] = {
        limit: this.getLimit(k),
        active: this.inFlight.get(k) || 0,
        queued: (this.queues.get(k) || []).length,
      };
    }
    return out;
  }

  async acquire(
    candidate: Pick<WorkflowModelCandidate, "mode" | "model">,
    options?: {
      signal?: AbortSignal;
      onQueued?: (info: { bucket: string; position: number; limit: number; reason: string }) => void;
    },
  ): Promise<() => void> {
    const bucket = resolveConcurrencyBucket(candidate);
    const limit = this.getLimit(bucket);
    const current = this.inFlight.get(bucket) || 0;

    if (options?.signal?.aborted) {
      throw new Error("workflow_concurrency_aborted");
    }

    if (current < limit) {
      this.inFlight.set(bucket, current + 1);
      return this.makeRelease(bucket);
    }

    const position = (this.queues.get(bucket)?.length ?? 0) + 1;
    const reason =
      bucket === "local-model"
        ? `等待本地模型显存槽位（排队第 ${position} 位，并发上限 ${limit}）`
        : `等待 ${bucket} 并发槽位（排队第 ${position} 位，并发上限 ${limit}）`;
    options?.onQueued?.({ bucket, position, limit, reason });

    await new Promise<void>((resolve, reject) => {
      if (options?.signal?.aborted) {
        reject(new Error("workflow_concurrency_aborted"));
        return;
      }
      const q = this.queues.get(bucket) || [];
      this.queues.set(bucket, q);
      const onAbort = () => {
        const idx = q.indexOf(waiter);
        if (idx >= 0) q.splice(idx, 1);
        if (q.length === 0) this.queues.delete(bucket);
        reject(new Error("workflow_concurrency_aborted"));
      };
      const waiter: PendingWaiter = {
        resolve: () => {
          waiter.cleanup();
          resolve();
        },
        reject: (err) => {
          waiter.cleanup();
          reject(err);
        },
        cleanup: () => {
          options?.signal?.removeEventListener("abort", onAbort);
        },
      };
      if (options?.signal) {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
      q.push(waiter);
      this.admitWaiters(bucket);
    });

    return this.makeRelease(bucket);
  }

  private admitWaiters(bucket: string): void {
    const queue = this.queues.get(bucket);
    if (!queue?.length) return;
    const limit = this.getLimit(bucket);
    let active = this.inFlight.get(bucket) || 0;
    while (queue.length > 0 && active < limit) {
      this.inFlight.set(bucket, ++active);
      queue.shift()!.resolve();
    }
    if (queue.length === 0) this.queues.delete(bucket);
  }

  private makeRelease(bucket: string): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const prev = this.inFlight.get(bucket) || 0;
      if (prev <= 1) {
        this.inFlight.delete(bucket);
      } else {
        this.inFlight.set(bucket, prev - 1);
      }
      this.admitWaiters(bucket);
    };
  }
}
