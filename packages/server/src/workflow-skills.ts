import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  WorkflowProfileConfig,
  WorkflowResolvedSkill,
  WorkflowResolvedSkillsByStage,
  WorkflowSkillMode,
  WorkflowSkillTier,
  WorkflowStageId,
  WorkflowStageSkillsInput,
} from "@chat-sop/sop-kernel";

export const WORKFLOW_SKILL_STAGES: WorkflowStageId[] = [
  "research",
  "backend",
  "frontend",
  "review",
  "summary",
];
export const WORKFLOW_SKILL_MODES: WorkflowSkillMode[] = ["replace", "append"];
export const WORKFLOW_SKILL_TIERS: WorkflowSkillTier[] = ["required", "available"];

export interface SkillSearchDir {
  dir: string;
  source: string;
}

export class WorkflowSkillError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`[${code}] ${message}`);
    this.name = "WorkflowSkillError";
    this.code = code;
  }
}

const SHORT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DESCRIPTION_LIMIT = 240;
const VISUAL_REDESIGN_SKILLS = new Set(["gemini-frontend-design", "frontend-design"]);

export const SKILL_BLOCK_HEADER = "=== 本阶段强制必读技能 ===";
export const AVAILABLE_BLOCK_HEADER = "=== 本阶段可选技能清单（仅限以下列表） ===";
export const FRONTEND_GUARDRAIL_HEADER = "=== 前端视觉风格护栏 ===";
export const FRONTEND_PRESERVE_STYLE_GUARDRAIL = [
  FRONTEND_GUARDRAIL_HEADER,
  "本项目已有前端界面，未显式要求翻新或修改整体视觉风格时，请沿用现有配色、布局与设计体系做增量改动，不要擅自大改。",
].join("\n");

function resolveDefaultTedcubRoot(explicitRoot?: string): string | null {
  const candidates: string[] = [];
  if (explicitRoot) candidates.push(explicitRoot);
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(path.resolve(here, "../../.."));
  } catch {
    // ignore
  }
  candidates.push(process.cwd());
  for (const root of candidates) {
    if (fs.existsSync(path.join(root, "skills"))) {
      return root;
    }
  }
  return explicitRoot || null;
}

/**
 * Deterministic search order after project-local skills:
 * project (.agents, .claude) -> user global (~/.agents, ~/.claude, ~/.gemini/config, ~/.cua-driver)
 * -> Tedcub built-in (<tedcubRoot>/skills) -> system (~/.codex/skills/.system, ~/.tedcub/.../builtin/skills).
 */
export function buildDefaultSkillSearchDirs(tedcubRoot?: string): SkillSearchDir[] {
  const home = os.homedir();
  const resolvedRoot = resolveDefaultTedcubRoot(tedcubRoot);
  const dirs: SkillSearchDir[] = [
    { dir: path.join(home, ".agents", "skills"), source: "global:.agents" },
    { dir: path.join(home, ".claude", "skills"), source: "global:.claude" },
    { dir: path.join(home, ".gemini", "config", "skills"), source: "global:.gemini" },
    { dir: path.join(home, ".cua-driver", "skills"), source: "global:.cua-driver" },
  ];
  if (resolvedRoot) {
    dirs.push({ dir: path.join(resolvedRoot, "skills"), source: "tedcub:builtin" });
  }
  dirs.push(
    { dir: path.join(home, ".codex", "skills", ".system"), source: "system:codex" },
    {
      dir: path.join(home, ".tedcub", "agy-gemini", "antigravity-cli", "builtin", "skills"),
      source: "system:antigravity",
    },
  );
  return dirs;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function clip(text: string, limit = DESCRIPTION_LIMIT): string {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function parseFrontmatterScalar(raw: string): { text: string; quoted: boolean } {
  const value = raw.trim();
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    let end = -1;
    for (let i = 1; i < value.length; i++) {
      if (quote === '"' && value[i] === "\\") {
        i++;
      } else if (value[i] === quote) {
        if (quote === "'" && value[i + 1] === "'") {
          i++;
          continue;
        }
        end = i;
        break;
      }
    }
    const inner = end === -1 ? value.slice(1) : value.slice(1, end);
    const text =
      quote === '"'
        ? inner.replace(/\\n/g, " ").replace(/\\(["\\])/g, "$1")
        : inner.replace(/''/g, "'");
    return { text, quoted: true };
  }
  return { text: value.replace(/\s+#.*$/, "").trim(), quoted: false };
}

export function parseSkillFrontmatter(
  content: string,
  fallbackName = "",
): { name: string; description: string } {
  const lines = String(content ?? "")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/);
  const fields: Record<string, string> = {};
  let body = lines;

  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((line, idx) => idx > 0 && /^(---|\.\.\.)\s*$/.test(line));
    if (end > 0) {
      body = lines.slice(end + 1);
      for (let i = 1; i < end; i++) {
        const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i]);
        if (!match) continue;
        const [, key, raw] = match;
        const { text, quoted } = parseFrontmatterScalar(raw);
        const continued: string[] = [];
        while (
          i + 1 < end &&
          (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === "")
        ) {
          continued.push(lines[++i]);
        }
        const block = !quoted && /^[|>][+-]?$/.test(text);
        fields[key] = collapse(
          block ? continued.join(" ") : [text, ...(quoted ? [] : continued)].join(" "),
        );
      }
    }
  }

  const firstPara =
    body.map((l) => l.trim()).find((l) => l.length > 0 && !l.startsWith("#")) ?? "";
  return {
    name: fields.name || fallbackName,
    description: clip(collapse(fields.description || firstPara)),
  };
}

function realpathOrNull(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function isInsideRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

function buildTrustedRoots(
  projectRoot: string | null,
  searchDirs: SkillSearchDir[],
  extraRoots: string[],
): string[] {
  const roots = new Set<string>(
    extraRoots.map((r) => realpathOrNull(r) ?? path.resolve(r)),
  );
  if (projectRoot) roots.add(projectRoot);
  for (const { dir } of searchDirs) {
    const real = realpathOrNull(dir);
    if (!real) continue;
    roots.add(real);
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const target = realpathOrNull(path.join(dir, entry));
      if (target) roots.add(target);
    }
  }
  return Array.from(roots);
}

function readSkillFile(
  where: string,
  ref: string,
  candidate: string,
  source: string,
): Omit<WorkflowResolvedSkill, "tier"> {
  const real = realpathOrNull(candidate);
  if (!real) {
    throw new WorkflowSkillError("SKILL_NOT_FOUND", `${where}技能「${ref}」不存在：${candidate}`);
  }
  if (path.basename(real) !== "SKILL.md") {
    throw new WorkflowSkillError(
      "SKILL_PATH_OUT_OF_BOUNDS",
      `${where}技能「${ref}」解析到 ${real}，不是 SKILL.md`,
    );
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(real);
  } catch (err) {
    throw new WorkflowSkillError(
      "SKILL_UNREADABLE",
      `${where}技能「${ref}」无法读取：${real}（${err instanceof Error ? err.message : String(err)}）`,
    );
  }
  if (!stat.isFile()) {
    throw new WorkflowSkillError("SKILL_NOT_FOUND", `${where}技能「${ref}」不是常规文件：${real}`);
  }
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(real);
  } catch (err) {
    throw new WorkflowSkillError(
      "SKILL_UNREADABLE",
      `${where}技能「${ref}」无法读取：${real}（${err instanceof Error ? err.message : String(err)}）`,
    );
  }
  const { name, description } = parseSkillFrontmatter(
    bytes.toString("utf8"),
    path.basename(path.dirname(real)),
  );
  return {
    ref,
    name,
    description,
    path: real,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    source,
  };
}

function resolveOneSkill(
  where: string,
  ref: string,
  ctx: {
    projectRoot: string | null;
    searchDirs: SkillSearchDir[];
    getRoots: () => string[];
  },
): Omit<WorkflowResolvedSkill, "tier"> {
  if (SHORT_NAME_RE.test(ref)) {
    const candidates: Array<[string, string]> = [
      ...(ctx.projectRoot
        ? ([
            [path.join(ctx.projectRoot, ".agents", "skills", ref, "SKILL.md"), "project:.agents"],
            [path.join(ctx.projectRoot, ".claude", "skills", ref, "SKILL.md"), "project:.claude"],
          ] as Array<[string, string]>)
        : []),
      ...ctx.searchDirs.map(
        ({ dir, source }): [string, string] => [path.join(dir, ref, "SKILL.md"), source],
      ),
    ];

    for (const [candidate, source] of candidates) {
      if (!fs.existsSync(candidate)) continue;
      const real = realpathOrNull(candidate);
      if (source.startsWith("project:") && real && !ctx.getRoots().some((r) => isInsideRoot(r, real))) {
        throw new WorkflowSkillError(
          "SKILL_PATH_OUT_OF_BOUNDS",
          `${where}技能「${ref}」的项目内软链指向受控目录之外：${real}`,
        );
      }
      return readSkillFile(where, ref, candidate, source);
    }

    throw new WorkflowSkillError(
      "SKILL_NOT_FOUND",
      `${where}技能「${ref}」未找到，已检索：${candidates.map(([c]) => c).join("、")}`,
    );
  }

  if (!ref.includes("/") && !ref.startsWith(".")) {
    throw new WorkflowSkillError(
      "INVALID_SKILL_CONFIG",
      `${where}技能「${ref}」既不是合法短名称，也不是 SKILL.md 路径`,
    );
  }

  let target: string;
  if (ref.startsWith("~/")) {
    target = path.join(os.homedir(), ref.slice(2));
  } else if (path.isAbsolute(ref)) {
    target = ref;
  } else if (ctx.projectRoot) {
    target = path.resolve(ctx.projectRoot, ref);
  } else {
    throw new WorkflowSkillError(
      "SKILL_NOT_FOUND",
      `${where}技能「${ref}」是相对路径，但无法确定项目根目录`,
    );
  }

  if (!fs.existsSync(target)) {
    throw new WorkflowSkillError("SKILL_NOT_FOUND", `${where}技能「${ref}」不存在：${target}`);
  }
  let isDir = false;
  try {
    isDir = fs.statSync(target).isDirectory();
  } catch (err) {
    throw new WorkflowSkillError(
      "SKILL_UNREADABLE",
      `${where}技能「${ref}」无法读取：${target}（${err instanceof Error ? err.message : String(err)}）`,
    );
  }
  if (isDir) target = path.join(target, "SKILL.md");
  if (path.basename(target) !== "SKILL.md") {
    throw new WorkflowSkillError(
      "SKILL_PATH_OUT_OF_BOUNDS",
      `${where}技能「${ref}」只能指向 SKILL.md 或其所在目录`,
    );
  }
  const real = realpathOrNull(target);
  if (!real) {
    throw new WorkflowSkillError("SKILL_NOT_FOUND", `${where}技能「${ref}」缺少 SKILL.md：${target}`);
  }
  if (!ctx.getRoots().some((r) => isInsideRoot(r, real))) {
    throw new WorkflowSkillError(
      "SKILL_PATH_OUT_OF_BOUNDS",
      `${where}技能「${ref}」解析到 ${real}，不在项目根目录或受控技能目录内`,
    );
  }
  return readSkillFile(where, ref, target, "explicit-path");
}

function validateTrackList(value: unknown, label: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new WorkflowSkillError("INVALID_SKILL_CONFIG", `${label} 必须是字符串数组`);
  }
  value.forEach((item, idx) => {
    if (typeof item !== "string") {
      throw new WorkflowSkillError("INVALID_SKILL_CONFIG", `${label} 第 ${idx + 1} 项不是字符串`);
    }
  });
  return value as string[];
}

function normalizeStageTracks(
  value: unknown,
  label: string,
): { available?: string[]; required?: string[] } {
  if (value === undefined) return {};
  if (Array.isArray(value)) {
    return { required: validateTrackList(value, `${label}.required`) };
  }
  if (typeof value !== "object" || value === null) {
    throw new WorkflowSkillError(
      "INVALID_SKILL_CONFIG",
      `${label} 必须是字符串数组或 { available, required } 对象`,
    );
  }
  const rec = value as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!WORKFLOW_SKILL_TIERS.includes(key as WorkflowSkillTier)) {
      throw new WorkflowSkillError(
        "INVALID_SKILL_CONFIG",
        `${label} 含未知字段「${key}」，仅允许 available / required`,
      );
    }
  }
  return {
    available: validateTrackList(rec.available, `${label}.available`),
    required: validateTrackList(rec.required, `${label}.required`),
  };
}

export function createEmptyResolvedSkills(): WorkflowResolvedSkillsByStage {
  return {
    research: { required: [], available: [] },
    backend: { required: [], available: [] },
    frontend: { required: [], available: [] },
    review: { required: [], available: [] },
    summary: { required: [], available: [] },
  };
}

/**
 * Merges profile presets and per-run overrides (`replace` | `append`) and resolves every
 * skill reference deterministically with sha256 audit. Throws WorkflowSkillError early on any issue.
 */
export function resolveWorkflowStageSkills(input: {
  profile: WorkflowProfileConfig;
  profileName: string;
  projectRoot?: string;
  skillMode?: WorkflowSkillMode;
  skills?: Partial<Record<WorkflowStageId, WorkflowStageSkillsInput>>;
  tedcubRoot?: string;
  searchDirs?: SkillSearchDir[];
  allowedRoots?: string[];
}): {
  skillMode: WorkflowSkillMode;
  resolvedSkills: WorkflowResolvedSkillsByStage;
} {
  const skillMode: WorkflowSkillMode = input.skillMode ?? "replace";
  if (!WORKFLOW_SKILL_MODES.includes(skillMode)) {
    throw new WorkflowSkillError(
      "INVALID_SKILL_MODE",
      `skillMode「${String(skillMode)}」不合法，只能是 replace 或 append`,
    );
  }

  const payloadSkills = input.skills ?? {};
  if (typeof payloadSkills !== "object" || Array.isArray(payloadSkills) || payloadSkills === null) {
    throw new WorkflowSkillError("INVALID_SKILL_CONFIG", "skills 必须是按阶段划分的对象");
  }
  for (const key of Object.keys(payloadSkills)) {
    if (!WORKFLOW_SKILL_STAGES.includes(key as WorkflowStageId)) {
      throw new WorkflowSkillError(
        "INVALID_SKILL_STAGE",
        `skills 含未知阶段「${key}」，仅允许 ${WORKFLOW_SKILL_STAGES.join(" / ")}`,
      );
    }
  }

  const merged = {} as Record<WorkflowStageId, { required: string[]; available: string[] }>;
  for (const stage of WORKFLOW_SKILL_STAGES) {
    const fromProfile = normalizeStageTracks(
      input.profile.stages[stage]?.skills,
      `workflow-profiles.json 配置 ${input.profileName} 的 ${stage}.skills`,
    );
    const fromPayload = normalizeStageTracks(
      (payloadSkills as Record<string, unknown>)[stage],
      `payload.skills.${stage}`,
    );
    merged[stage] = {
      required:
        fromPayload.required === undefined
          ? [...(fromProfile.required ?? [])]
          : skillMode === "append"
            ? [...(fromProfile.required ?? []), ...fromPayload.required]
            : [...fromPayload.required],
      available:
        fromPayload.available === undefined
          ? [...(fromProfile.available ?? [])]
          : skillMode === "append"
            ? [...(fromProfile.available ?? []), ...fromPayload.available]
            : [...fromPayload.available],
    };
  }

  const hasAny = WORKFLOW_SKILL_STAGES.some(
    (s) => merged[s].required.length > 0 || merged[s].available.length > 0,
  );
  if (!hasAny) {
    return { skillMode, resolvedSkills: createEmptyResolvedSkills() };
  }

  const searchDirs = input.searchDirs ?? buildDefaultSkillSearchDirs(input.tedcubRoot);
  const resolvedProjectRoot = input.projectRoot
    ? realpathOrNull(input.projectRoot) ?? path.resolve(input.projectRoot)
    : null;
  let cachedRoots: string[] | null = null;
  const getRoots = () =>
    (cachedRoots ??= buildTrustedRoots(
      resolvedProjectRoot,
      searchDirs,
      input.allowedRoots ?? [],
    ));

  const resolvedSkills = createEmptyResolvedSkills();
  for (const stage of WORKFLOW_SKILL_STAGES) {
    const byPath = new Map<string, { ref: string; tier: WorkflowSkillTier }>();
    for (const tier of WORKFLOW_SKILL_TIERS) {
      const seenRefs = new Set<string>();
      const list: WorkflowResolvedSkill[] = [];
      merged[stage][tier].forEach((original, idx) => {
        const where = `${stage} 阶段 ${tier} `;
        if (/[\0\r\n]/.test(original) || original.trim() === "") {
          throw new WorkflowSkillError(
            "EMPTY_SKILL_REF",
            `${where}第 ${idx + 1} 项技能引用为空或含控制字符`,
          );
        }
        const ref = original.trim();
        if (ref.includes("\\") || ref.split("/").includes("..")) {
          throw new WorkflowSkillError(
            "SKILL_PATH_TRAVERSAL",
            `${where}技能「${ref}」含路径穿越或反斜杠`,
          );
        }
        if (seenRefs.has(ref)) {
          throw new WorkflowSkillError("DUPLICATE_SKILL", `${where}重复挂载技能「${ref}」`);
        }
        seenRefs.add(ref);

        const skill = resolveOneSkill(where, ref, {
          projectRoot: resolvedProjectRoot,
          searchDirs,
          getRoots,
        });
        const earlier = byPath.get(skill.path);
        // If a skill is already in `required`, silently omit it from `available`.
        if (earlier && earlier.tier === "required" && tier === "available") {
          return;
        }
        if (earlier) {
          throw new WorkflowSkillError(
            "DUPLICATE_SKILL",
            `${where}「${earlier.ref}」与「${ref}」指向同一个 ${skill.path}`,
          );
        }
        byPath.set(skill.path, { ref, tier });
        list.push({ ...skill, tier });
      });
      resolvedSkills[stage][tier] = list;
    }
  }

  return { skillMode, resolvedSkills };
}

function firstSentence(text: string): string {
  const s = (text.split(/(?<=[。！？!?]|\.\s)/)[0] ?? "").trim();
  return clip(s, 120);
}

export function needsFrontendStyleGuardrail(required: WorkflowResolvedSkill[] = []): boolean {
  return !required.some(
    (s) => VISUAL_REDESIGN_SKILLS.has(s.name) || VISUAL_REDESIGN_SKILLS.has(s.ref),
  );
}

export function renderStageSkillBlock(
  stage: WorkflowStageId,
  tracks?: { required?: WorkflowResolvedSkill[]; available?: WorkflowResolvedSkill[] },
): string {
  const required = tracks?.required ?? [];
  const available = tracks?.available ?? [];
  const parts: string[] = [];

  if (required.length > 0) {
    parts.push(
      [
        SKILL_BLOCK_HEADER,
        "本阶段强制挂载以下技能规范。开始具体工作前，你必须先按绝对路径读取下列每个 SKILL.md 全文并严格遵循（规范引用的同目录参考文档、模板或脚本按需一并读取）：",
        ...required.map((s, idx) =>
          [
            `${idx + 1}. ${s.name}`,
            `   - 简介：${s.description || "（无简介）"}`,
            `   - 规范路径：${s.path}`,
            `   - 校验指纹：sha256:${s.sha256.slice(0, 12)}`,
          ].join("\n"),
        ),
      ].join("\n"),
    );
  }

  if (available.length > 0) {
    parts.push(
      [
        AVAILABLE_BLOCK_HEADER,
        "以下是本阶段可以选用的技能。请结合当前任务自主判断是否需要、选哪几个：需要时先按绝对路径读取对应 SKILL.md 再按其规范执行，用不到就不必读取。清单之外的其他全局技能不要擅自套用。",
        ...available.map(
          (s, idx) =>
            `${idx + 1}. ${s.name}：${firstSentence(s.description) || "（无简介）"}\n   路径：${s.path}`,
        ),
      ].join("\n"),
    );
  }

  if (stage === "frontend" && needsFrontendStyleGuardrail(required)) {
    parts.push(FRONTEND_PRESERVE_STYLE_GUARDRAIL);
  }

  return parts.join("\n\n");
}

export function injectStageSkillBlock(brief: string, block: string): string {
  if (!block || !brief || brief.includes(block)) return brief;
  const lineEnd = brief.indexOf("\n");
  return lineEnd === -1
    ? `${brief}\n\n${block}`
    : `${brief.slice(0, lineEnd)}\n\n${block}\n${brief.slice(lineEnd)}`;
}

export function formatResolvedSkillsAudit(
  resolvedSkills?: WorkflowResolvedSkillsByStage,
): string {
  if (!resolvedSkills) return "";
  const fmt = (list: WorkflowResolvedSkill[]) =>
    list.map((s) => `${s.name}（${s.source}，sha256:${s.sha256.slice(0, 12)}）`).join("、");
  const lines: string[] = [];
  for (const stage of WORKFLOW_SKILL_STAGES) {
    const { required = [], available = [] } = resolvedSkills[stage] || {};
    if (required.length === 0 && available.length === 0) continue;
    lines.push(
      `- ${stage}：强制必读 ${required.length > 0 ? fmt(required) : "无"}；可选清单 ${available.length > 0 ? fmt(available) : "无"}`,
    );
  }
  return lines.length > 0 ? ["本轮阶段技能审计（强制必读与可选清单）：", ...lines].join("\n") : "";
}
