import fs from "node:fs";
import path from "node:path";
import type { WorkflowRunState } from "@chat-sop/sop-kernel";

/**
 * Deterministic, zero-dependency YAML serializer/parser tailored for `run.yaml` state files.
 * Produces clean, human-readable block YAML (YAML 1.2 compliant) and guarantees lossless
 * round-trips for nested objects, arrays, booleans, numbers, nulls, and multiline strings.
 */
function formatYamlScalar(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  if (typeof value === "string") {
    if (
      value === "" ||
      /^(true|false|null|~)$/i.test(value) ||
      /^-?\d+(\.\d+)?$/.test(value) ||
      /[\n\r\t:#\[\]{},&*!|>'"%@`?\\]/.test(value) ||
      /^\s|\s$/.test(value) ||
      value.startsWith("- ")
    ) {
      return JSON.stringify(value);
    }
    return value;
  }
  return JSON.stringify(value);
}

export function serializeYaml(value: unknown, indent = 0): string {
  const pad = " ".repeat(indent);
  if (value === null || value === undefined || typeof value !== "object") {
    return formatYamlScalar(value);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const lines: string[] = [];
    for (const item of value) {
      if (item !== null && typeof item === "object") {
        if (Array.isArray(item)) {
          if (item.length === 0) {
            lines.push(`${pad}- []`);
          } else {
            lines.push(`${pad}-`);
            lines.push(serializeYaml(item, indent + 2));
          }
        } else {
          const entries = Object.entries(item as Record<string, unknown>).filter(
            ([, v]) => v !== undefined,
          );
          if (entries.length === 0) {
            lines.push(`${pad}- {}`);
          } else {
            const [firstKey, firstVal] = entries[0];
            if (
              firstVal !== null &&
              typeof firstVal === "object" &&
              ((Array.isArray(firstVal) && firstVal.length > 0) ||
                (!Array.isArray(firstVal) &&
                  Object.values(firstVal as Record<string, unknown>).some((v) => v !== undefined)))
            ) {
              lines.push(`${pad}- ${firstKey}:`);
              lines.push(serializeYaml(firstVal, indent + 4));
            } else {
              lines.push(`${pad}- ${firstKey}: ${serializeYaml(firstVal, indent + 4)}`);
            }
            for (let i = 1; i < entries.length; i += 1) {
              const [k, v] = entries[i];
              if (
                v !== null &&
                typeof v === "object" &&
                ((Array.isArray(v) && v.length > 0) ||
                  (!Array.isArray(v) &&
                    Object.values(v as Record<string, unknown>).some((x) => x !== undefined)))
              ) {
                lines.push(`${pad}  ${k}:`);
                lines.push(serializeYaml(v, indent + 4));
              } else {
                lines.push(`${pad}  ${k}: ${serializeYaml(v, indent + 4)}`);
              }
            }
          }
        }
      } else {
        lines.push(`${pad}- ${formatYamlScalar(item)}`);
      }
    }
    return lines.join("\n");
  }

  const entries = Object.entries(value as Record<string, unknown>).filter(
    ([, v]) => v !== undefined,
  );
  if (entries.length === 0) return "{}";
  const lines: string[] = [];
  for (const [k, v] of entries) {
    if (
      v !== null &&
      typeof v === "object" &&
      ((Array.isArray(v) && v.length > 0) ||
        (!Array.isArray(v) &&
          Object.values(v as Record<string, unknown>).some((x) => x !== undefined)))
    ) {
      lines.push(`${pad}${k}:`);
      lines.push(serializeYaml(v, indent + 2));
    } else {
      lines.push(`${pad}${k}: ${serializeYaml(v, indent + 2)}`);
    }
  }
  return lines.join("\n");
}

function parseYamlScalar(raw: string): unknown {
  const s = raw.trim();
  if (s === "" || s === "null" || s === "~") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "[]") return [];
  if (s === "{}") return {};
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if ((s.startsWith("[") && s.endsWith("]")) || (s.startsWith("{") && s.endsWith("}"))) {
    try {
      return JSON.parse(s);
    } catch {
      // fall through
    }
  }
  if (/^-?\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return n;
  }
  return s;
}

interface YamlLine {
  indent: number;
  text: string;
}

function splitKeyValue(text: string): { key: string; rest: string } | null {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\" && inDouble) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === ":" && !inSingle && !inDouble) {
      const next = text[i + 1];
      if (next === undefined || next === " ") {
        const key = text.slice(0, i).trim().replace(/^["']|["']$/g, "");
        const rest = text.slice(i + 1).trim();
        return { key, rest };
      }
    }
  }
  return null;
}

export function parseYaml(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // continue to block parser
    }
  }
  const lines: YamlLine[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const stripped = line.replace(/\s+$/, "");
    if (!stripped.trim() || stripped.trim().startsWith("#")) continue;
    const indent = stripped.length - stripped.trimStart().length;
    lines.push({ indent, text: stripped.trimStart() });
  }
  if (lines.length === 0) return null;

  const parseBlock = (startIdx: number, minIndent: number): { value: unknown; nextIdx: number } => {
    if (startIdx >= lines.length || lines[startIdx].indent < minIndent) {
      return { value: null, nextIdx: startIdx };
    }
    const baseIndent = lines[startIdx].indent;
    if (lines[startIdx].text === "-" || lines[startIdx].text.startsWith("- ")) {
      const arr: unknown[] = [];
      let i = startIdx;
      while (
        i < lines.length &&
        lines[i].indent === baseIndent &&
        (lines[i].text === "-" || lines[i].text.startsWith("- "))
      ) {
        const afterDash = lines[i].text === "-" ? "" : lines[i].text.slice(2).trim();
        if (!afterDash) {
          i += 1;
          const child = parseBlock(i, baseIndent + 1);
          arr.push(child.value);
          i = child.nextIdx;
          continue;
        }
        const kv = splitKeyValue(afterDash);
        if (kv) {
          const obj: Record<string, unknown> = {};
          const itemIndent = baseIndent + 2;
          if (kv.rest === "") {
            i += 1;
            if (i < lines.length && lines[i].indent > itemIndent) {
              const child = parseBlock(i, itemIndent + 1);
              obj[kv.key] = child.value;
              i = child.nextIdx;
            } else {
              obj[kv.key] = null;
            }
          } else {
            obj[kv.key] = parseYamlScalar(kv.rest);
            i += 1;
          }
          while (i < lines.length && lines[i].indent >= itemIndent) {
            if (lines[i].indent !== itemIndent) break;
            const subKv = splitKeyValue(lines[i].text);
            if (!subKv) break;
            if (subKv.rest === "") {
              i += 1;
              if (i < lines.length && lines[i].indent > itemIndent) {
                const child = parseBlock(i, itemIndent + 1);
                obj[subKv.key] = child.value;
                i = child.nextIdx;
              } else {
                obj[subKv.key] = null;
              }
            } else {
              obj[subKv.key] = parseYamlScalar(subKv.rest);
              i += 1;
            }
          }
          arr.push(obj);
        } else {
          arr.push(parseYamlScalar(afterDash));
          i += 1;
        }
      }
      return { value: arr, nextIdx: i };
    }

    const obj: Record<string, unknown> = {};
    let i = startIdx;
    while (i < lines.length && lines[i].indent === baseIndent) {
      if (lines[i].text === "-" || lines[i].text.startsWith("- ")) break;
      const kv = splitKeyValue(lines[i].text);
      if (!kv) {
        i += 1;
        continue;
      }
      if (kv.rest === "") {
        i += 1;
        if (i < lines.length && lines[i].indent > baseIndent) {
          const child = parseBlock(i, baseIndent + 1);
          obj[kv.key] = child.value;
          i = child.nextIdx;
        } else {
          obj[kv.key] = null;
        }
      } else {
        obj[kv.key] = parseYamlScalar(kv.rest);
        i += 1;
      }
    }
    return { value: obj, nextIdx: i };
  };

  return parseBlock(0, 0).value;
}

export function sanitizeProjectSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "project";
}

export class WorkflowRunStore {
  private readonly rootDir: string;

  constructor(dataDir: string) {
    this.rootDir = path.join(dataDir, "workflow-runs");
  }

  getRootDir(): string {
    return this.rootDir;
  }

  getRunFilePath(projectSlug: string, runId: string): string {
    return path.join(this.rootDir, sanitizeProjectSlug(projectSlug), runId, "run.yaml");
  }

  saveRun(run: WorkflowRunState): string {
    const filePath = this.getRunFilePath(run.projectSlug, run.runId);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp`;
    const body = `${serializeYaml(run)}\n`;
    fs.writeFileSync(tmpPath, body, "utf8");
    fs.renameSync(tmpPath, filePath);
    return filePath;
  }

  loadRun(projectSlug: string, runId: string): WorkflowRunState | null {
    const filePath = this.getRunFilePath(projectSlug, runId);
    if (!fs.existsSync(filePath)) return null;
    try {
      const parsed = parseYaml(fs.readFileSync(filePath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      return parsed as WorkflowRunState;
    } catch {
      return null;
    }
  }

  /**
   * Scans `<dataDir>/workflow-runs/<projectSlug>/<runId>/run.yaml` on startup.
   * Any run interrupted while `status === "running"` or `"pending"` is transitioned to `paused`
   * with `pauseReason = "server_restarted_mid_stage"` and persisted atomically.
   * `waiting_gate`, `awaiting_final_review`, `paused`, and terminal runs are restored verbatim.
   */
  loadAllRunsForStartupRecovery(): {
    runs: WorkflowRunState[];
    interruptedRunIds: string[];
  } {
    const runs: WorkflowRunState[] = [];
    const interruptedRunIds: string[] = [];
    if (!fs.existsSync(this.rootDir)) {
      return { runs, interruptedRunIds };
    }

    const now = new Date().toISOString();
    let slugDirs: fs.Dirent[];
    try {
      slugDirs = fs.readdirSync(this.rootDir, { withFileTypes: true });
    } catch {
      return { runs, interruptedRunIds };
    }

    for (const slugEntry of slugDirs) {
      if (!slugEntry.isDirectory()) continue;
      const slugPath = path.join(this.rootDir, slugEntry.name);
      let runDirs: fs.Dirent[];
      try {
        runDirs = fs.readdirSync(slugPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const runEntry of runDirs) {
        if (!runEntry.isDirectory()) continue;
        const runFile = path.join(slugPath, runEntry.name, "run.yaml");
        if (!fs.existsSync(runFile)) continue;
        try {
          const parsed = parseYaml(fs.readFileSync(runFile, "utf8")) as WorkflowRunState | null;
          if (!parsed || typeof parsed !== "object" || !parsed.runId) continue;
          if (parsed.status === "running" || parsed.status === "pending") {
            parsed.status = "paused";
            parsed.pauseReason = "server_restarted_mid_stage";
            parsed.revision = (parsed.revision || 0) + 1;
            parsed.updatedAt = now;
            for (const stageKey of Object.keys(parsed.stages || {}) as Array<keyof WorkflowRunState["stages"]>) {
              const st = parsed.stages[stageKey];
              if (st && st.status === "running") {
                st.status = "pending";
                st.queueReason = null;
              }
              if (st && Array.isArray(st.attempts)) {
                for (const att of st.attempts) {
                  if (att && att.outcome === "running") {
                    att.outcome = "aborted";
                    att.failureCategory = "server_restarted";
                    att.error = att.error || "服务重启导致该次执行中断";
                    att.completedAt = now;
                  }
                }
              }
            }
            this.saveRun(parsed);
            interruptedRunIds.push(parsed.runId);
          }
          runs.push(parsed);
        } catch {
          // Ignore malformed run.yaml files without crashing server boot.
        }
      }
    }

    runs.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
    return { runs, interruptedRunIds };
  }
}
