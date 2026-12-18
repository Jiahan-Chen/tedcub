/**
 * Sensory Membrane Dehydrator & Frame-to-Frame Delta Filter (`SensoryMembraneFilter`)
 *
 * Adapted for desktop GUI (AX Tree), browser DOM (`read_page` / `tabs_context`), and verbose
 * telemetry tool responses. Compresses noisy raw snapshots into a high-SNR 1-line capsule
 * plus an explicit delta against the previous observation on the same scope, highlighting
 * `UNCHANGED_STATE` immediately when an action produced zero observable UI/DOM change.
 *
 * Strict scope boundary: ONLY targets high-noise observation/snapshot tools; NEVER alters
 * source-code or file reading tools (`read_file`, etc.).
 */

const HIGH_NOISE_OBSERVATION_TOOL_RE =
  /^(?:read_page|get_window_state|get_desktop_state|get_browser_state|tabs_context|list_windows|read_console_messages|read_network_requests|agentlimb:(?:read_page|tabs_context|read_console_messages|read_network_requests)|cua-driver:(?:get_window_state|get_desktop_state|get_browser_state|list_windows))$/i;

const INTERACTIVE_ROLE_RE =
  /^(?:button|link|textfield|textbox|input|textarea|checkbox|radio|combobox|select|menuitem|tab|switch|slider|searchbox|option|axbutton|axtextfield|axtextarea|axcheckbox|axpopupbutton|axmenuitem|axlink|axtab)$/i;

export interface DehydratedElementSummary {
  key: string;
  token?: string;
  role: string;
  label: string;
  value?: string;
}

export interface SensoryDelta {
  hasPrevious: boolean;
  unchanged: boolean;
  added: string[];
  removed: string[];
  changed: string[];
  summary: string;
}

export interface SensoryCapsuleResult {
  toolName: string;
  scopeKey: string;
  capsule: string;
  compactBody: string;
  delta: SensoryDelta;
  metrics: {
    rawChars: number;
    dehydratedChars: number;
    savedChars: number;
    reductionPct: number;
    estimatedTokensSaved: number;
    totalNodes: number;
    interactiveNodes: number;
  };
}

interface StoredFrame {
  title: string;
  url: string;
  app: string;
  focused: string;
  totalNodes: number;
  interactiveCount: number;
  alertCount: number;
  elementKeys: Set<string>;
  elementValues: Map<string, string>;
  bodyHash: string;
}

function shortHash(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function estimateTokensApprox(chars: number): number {
  return Math.max(0, Math.ceil(chars / 3.5));
}

export function isHighNoiseObservationTool(toolName: string): boolean {
  return HIGH_NOISE_OBSERVATION_TOOL_RE.test(toolName.trim());
}

function tryParseJson(raw: string): unknown | null {
  const trimmed = raw.trim();
  if (!trimmed || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function extractElementsFromJson(parsed: unknown): {
  title: string;
  url: string;
  app: string;
  focused: string;
  totalNodes: number;
  alerts: string[];
  interactive: DehydratedElementSummary[];
} {
  let title = "";
  let url = "";
  let app = "";
  let focused = "";
  let totalNodes = 0;
  const alerts: string[] = [];
  const interactive: DehydratedElementSummary[] = [];

  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    title = String(obj.title ?? obj.window_title ?? obj.windowTitle ?? obj.pageTitle ?? "").trim();
    url = String(obj.url ?? obj.href ?? obj.currentUrl ?? "").trim();
    app = String(obj.app ?? obj.app_name ?? obj.appName ?? obj.process ?? "").trim();
    focused = String(obj.focused ?? obj.focused_element ?? obj.activeElement ?? "").trim();
  }

  const visit = (node: unknown, depth: number) => {
    if (depth > 14 || node == null) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    if (typeof node !== "object") return;
    const rec = node as Record<string, unknown>;
    totalNodes += 1;

    // Detect error/alert rows (console errors, failed network requests, banners)
    const level = String(rec.level ?? rec.type ?? rec.severity ?? "").toLowerCase();
    const status = typeof rec.status === "number" ? rec.status : NaN;
    if (level === "error" || level === "alert" || (!Number.isNaN(status) && status >= 400)) {
      const msg = String(rec.message ?? rec.text ?? rec.url ?? rec.error ?? `status=${status}`).slice(0, 90);
      if (alerts.length < 8) alerts.push(msg);
    }

    const role = String(rec.role ?? rec.tag ?? rec.type ?? "").trim();
    const token = String(
      rec.element_token ?? rec.ref ?? rec.id ?? rec.tabId ?? rec.window_id ?? "",
    ).trim();
    const label = String(
      rec.label ?? rec.title ?? rec.name ?? rec.text ?? rec.ariaLabel ?? rec.placeholder ?? "",
    )
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 64);
    const value =
      rec.value !== undefined && rec.value !== null && String(rec.value).trim()
        ? String(rec.value).replace(/\s+/g, " ").trim().slice(0, 48)
        : undefined;

    const isInteractive =
      Boolean(token && (role || label)) &&
      (INTERACTIVE_ROLE_RE.test(role) ||
        rec.interactive === true ||
        rec.clickable === true ||
        rec.enabled === true ||
        rec.ref !== undefined ||
        rec.element_token !== undefined ||
        rec.tabId !== undefined ||
        rec.window_id !== undefined);

    if (isInteractive && interactive.length < 80) {
      const cleanRole = role || "node";
      const key = token ? `${token}:${cleanRole}:${label}` : `${cleanRole}:${label}`;
      interactive.push({ key, token: token || undefined, role: cleanRole, label, value });
    }

    for (const childKey of ["elements", "children", "nodes", "items", "tabs", "windows", "rows", "requests", "messages", "tree"]) {
      if (rec[childKey] !== undefined) {
        visit(rec[childKey], depth + 1);
      }
    }
  };

  visit(parsed, 0);
  return { title, url, app, focused, totalNodes, alerts, interactive };
}

function extractElementsFromText(raw: string): {
  title: string;
  url: string;
  app: string;
  focused: string;
  totalNodes: number;
  alerts: string[];
  interactive: DehydratedElementSummary[];
} {
  const lines = raw.split(/\r?\n/);
  let title = "";
  let url = "";
  let app = "";
  const alerts: string[] = [];
  const interactive: DehydratedElementSummary[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!url) {
      const mUrl = line.match(/\bhttps?:\/\/[^\s"'<>]+/i);
      if (mUrl) url = mUrl[0].slice(0, 120);
    }
    if (!title) {
      const mTitle = line.match(/^(?:title|page|window)\s*[:=]\s*(.+)$/i);
      if (mTitle) title = mTitle[1].trim().slice(0, 80);
    }
    if (!app) {
      const mApp = line.match(/^(?:app|application)\s*[:=]\s*(.+)$/i);
      if (mApp) app = mApp[1].trim().slice(0, 60);
    }
    if (/\b(?:error|exception|failed|403|404|429|500|502|503|captcha)\b/i.test(line) && alerts.length < 8) {
      alerts.push(line.slice(0, 90));
    }
    // Match `[ref=109] button "Submit"` or `12:4 AXButton "Save"` or `[109] link "Docs"`
    const mEl =
      line.match(/(?:\[?(?:ref=)?(\d+(?::\d+)?)\]?)\s+([A-Za-z_][A-Za-z0-9_-]{1,24})\s+["']?([^"'\n]{1,64})["']?/) ||
      line.match(/\b(button|link|input|textbox|textfield|tab|menuitem|checkbox|AXButton|AXTextField)\b[^A-Za-z0-9]{1,6}["']?([^"'\n]{1,64})["']?/i);
    if (mEl && interactive.length < 80) {
      if (mEl.length >= 4 && mEl[3] !== undefined) {
        const token = mEl[1];
        const role = mEl[2];
        const label = mEl[3].trim();
        interactive.push({ key: `${token}:${role}:${label}`, token, role, label });
      } else {
        const role = mEl[1];
        const label = (mEl[2] || "").trim();
        interactive.push({ key: `${role}:${label}`, role, label });
      }
    }
  }

  return {
    title,
    url,
    app,
    focused: "",
    totalNodes: lines.filter((l) => l.trim().length > 0).length,
    alerts,
    interactive,
  };
}

export class SensoryMembraneFilter {
  private readonly lastFrames = new Map<string, StoredFrame>();
  private readonly maxScopes: number;

  constructor(maxScopes = 64) {
    this.maxScopes = Math.max(8, maxScopes);
  }

  reset(scopeKey?: string): void {
    if (scopeKey) {
      this.lastFrames.delete(scopeKey);
    } else {
      this.lastFrames.clear();
    }
  }

  /**
   * Dehydrate a raw browser/desktop/telemetry observation into a compact capsule + delta diff.
   */
  dehydrate(params: {
    toolName: string;
    rawObservation: string | Record<string, unknown> | unknown[];
    scopeKey?: string;
    maxInteractiveListed?: number;
  }): SensoryCapsuleResult {
    const toolName = params.toolName.trim() || "observation";
    const scopeKey = (params.scopeKey || toolName).trim();
    const maxListed = Math.max(4, params.maxInteractiveListed ?? 24);
    const rawText =
      typeof params.rawObservation === "string"
        ? params.rawObservation
        : JSON.stringify(params.rawObservation);
    const rawChars = rawText.length;

    const parsed =
      typeof params.rawObservation === "string" ? tryParseJson(rawText) : params.rawObservation;
    const extracted = parsed ? extractElementsFromJson(parsed) : extractElementsFromText(rawText);

    const elementKeys = new Set<string>();
    const elementValues = new Map<string, string>();
    for (const el of extracted.interactive) {
      elementKeys.add(el.key);
      if (el.value !== undefined) elementValues.set(el.key, el.value);
    }

    const curFrame: StoredFrame = {
      title: extracted.title,
      url: extracted.url,
      app: extracted.app,
      focused: extracted.focused,
      totalNodes: extracted.totalNodes,
      interactiveCount: extracted.interactive.length,
      alertCount: extracted.alerts.length,
      elementKeys,
      elementValues,
      bodyHash: shortHash(rawText),
    };

    const prev = this.lastFrames.get(scopeKey);
    const added: string[] = [];
    const removed: string[] = [];
    const changed: string[] = [];

    if (prev) {
      if (prev.url !== curFrame.url && (prev.url || curFrame.url)) {
        changed.push(`url: "${prev.url || "-"}" -> "${curFrame.url || "-"}"`);
      }
      if (prev.title !== curFrame.title && (prev.title || curFrame.title)) {
        changed.push(`title: "${prev.title || "-"}" -> "${curFrame.title || "-"}"`);
      }
      if (prev.focused !== curFrame.focused && (prev.focused || curFrame.focused)) {
        changed.push(`focus: "${prev.focused || "-"}" -> "${curFrame.focused || "-"}"`);
      }
      if (prev.alertCount !== curFrame.alertCount) {
        changed.push(`alerts: ${prev.alertCount} -> ${curFrame.alertCount}`);
      }
      for (const k of curFrame.elementKeys) {
        if (!prev.elementKeys.has(k) && added.length < 16) added.push(k);
      }
      for (const k of prev.elementKeys) {
        if (!curFrame.elementKeys.has(k) && removed.length < 16) removed.push(k);
      }
      for (const [k, val] of curFrame.elementValues.entries()) {
        const oldVal = prev.elementValues.get(k);
        if (oldVal !== undefined && oldVal !== val && changed.length < 16) {
          changed.push(`${k}: "${oldVal}" -> "${val}"`);
        }
      }
    }

    const unchanged = Boolean(
      prev &&
        added.length === 0 &&
        removed.length === 0 &&
        changed.length === 0 &&
        prev.totalNodes === curFrame.totalNodes &&
        prev.bodyHash === curFrame.bodyHash,
    );

    if (this.lastFrames.size >= this.maxScopes && !this.lastFrames.has(scopeKey)) {
      const oldestKey = this.lastFrames.keys().next().value;
      if (oldestKey) this.lastFrames.delete(oldestKey);
    }
    this.lastFrames.set(scopeKey, curFrame);

    let deltaSummary = "initial_frame";
    if (prev) {
      if (unchanged) {
        deltaSummary = "UNCHANGED_STATE (no DOM/UI delta detected since previous observation)";
      } else {
        const bits: string[] = [];
        if (changed.length > 0) bits.push(`~changed(${changed.length}): ${changed.slice(0, 4).join("; ")}`);
        if (added.length > 0) bits.push(`+added(${added.length}): ${added.slice(0, 4).join(", ")}`);
        if (removed.length > 0) bits.push(`-removed(${removed.length}): ${removed.slice(0, 4).join(", ")}`);
        if (bits.length === 0) {
          bits.push(`nodes:${prev.totalNodes}->${curFrame.totalNodes}`);
        }
        deltaSummary = bits.join(" | ");
      }
    }

    const capsuleBits = [`tool=${toolName}`];
    if (curFrame.app) capsuleBits.push(`app=${curFrame.app}`);
    if (curFrame.title) capsuleBits.push(`title="${curFrame.title}"`);
    if (curFrame.url) capsuleBits.push(`url=${curFrame.url}`);
    capsuleBits.push(`nodes=${curFrame.totalNodes}(interactive=${curFrame.interactiveCount})`);
    if (curFrame.focused) capsuleBits.push(`focus=${curFrame.focused}`);
    if (curFrame.alertCount > 0) capsuleBits.push(`ALERTS=${curFrame.alertCount}`);
    capsuleBits.push(`delta=[${deltaSummary}]`);

    const capsule = `[Membrane] ${capsuleBits.join(" | ")}`;
    const bodyLines = [capsule];
    if (extracted.alerts.length > 0) {
      bodyLines.push(`Alerts: ${extracted.alerts.join(" ; ")}`);
    }
    if (extracted.interactive.length > 0) {
      const compactControls = extracted.interactive
        .slice(0, maxListed)
        .map((el) => {
          const valPart = el.value ? `="${el.value}"` : "";
          return el.token ? `${el.token} ${el.role} "${el.label}"${valPart}` : `${el.role} "${el.label}"${valPart}`;
        })
        .join(" ; ");
      const omitted = Math.max(0, extracted.interactive.length - maxListed);
      bodyLines.push(`Controls: ${compactControls}${omitted > 0 ? ` (+${omitted} more)` : ""}`);
    }
    const compactBody = bodyLines.join("\n");
    const dehydratedChars = compactBody.length;
    const savedChars = Math.max(0, rawChars - dehydratedChars);
    const reductionPct = rawChars > 0 ? Math.round((savedChars / rawChars) * 1000) / 10 : 0;

    return {
      toolName,
      scopeKey,
      capsule,
      compactBody,
      delta: {
        hasPrevious: Boolean(prev),
        unchanged,
        added,
        removed,
        changed,
        summary: deltaSummary,
      },
      metrics: {
        rawChars,
        dehydratedChars,
        savedChars,
        reductionPct,
        estimatedTokensSaved: estimateTokensApprox(savedChars),
        totalNodes: curFrame.totalNodes,
        interactiveNodes: curFrame.interactiveCount,
      },
    };
  }
}
