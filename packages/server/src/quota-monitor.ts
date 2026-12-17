import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { findAgyCliBinary } from "@chat-sop/harness-pi";

export type QuotaSource = "magpie" | "agy";
type QuotaError = "timeout" | "unavailable" | "invalid_response" | "provider_error";
const SOURCES = ["magpie", "agy"] as const;
const TTL_MS = 5 * 60_000;
const TTL_CHECK_MS = 15_000;
const DEBOUNCE_MS = 20_000;
const exec = promisify(execFile);

interface QuotaWindow {
  name: string;
  windowKey: string;
  usedPercent?: number;
  remainingPercent?: number;
  resetsAt?: string;
  amount?: number;
  limit?: number;
  unit?: string;
  disabled?: boolean;
  asOf?: string;
  stale?: boolean;
}

interface QuotaEntry {
  id: string;
  source: QuotaSource;
  kind: "subscription" | "balance" | "plan";
  plan?: string;
  account?: string;
  windows: QuotaWindow[];
  balance?: string | number;
  asOf?: string;
  readError: QuotaError | null;
  stale: boolean;
}

interface SourceState {
  asOf: string | null;
  readError: QuotaError | null;
  stale: boolean;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function percent(value: unknown): number | undefined {
  const n = finite(value);
  return n === undefined ? undefined : Math.min(100, n);
}

function date(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d[T ]/.test(value)) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function label(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 64 && /^[\p{L}\p{N} ._+:/()-]+$/u.test(value)
    && !/(bearer|\bsk-|token[: ])/i.test(value) ? value : undefined;
}

function windowFrom(raw: unknown): QuotaWindow | undefined {
  const row = record(raw);
  const name = label(row.name ?? row.label ?? row.display_name ?? row.windowKey ?? row.title ?? row.window);
  if (!name) return undefined;
  const key = label(row.windowKey ?? row.window) ?? name;
  const windowKey = /five hour|5\s*(?:h|hour)/i.test(key) ? "5h"
    : /weekly|7\s*(?:d|day)/i.test(key) ? "weekly" : /credits/i.test(key) ? "credits" : key;
  const metadata = {
    name, windowKey,
    resetsAt: date(row.resetsAt ?? row.reset_time),
    asOf: date(row.asOf),
    stale: typeof row.stale === "boolean" ? row.stale : undefined,
  };
  if (row.disabled === true && windowKey !== "disabled") return { ...metadata, disabled: true };

  const remainingFraction = finite(row.remaining_fraction);
  const used = percent(row.usedPercent ?? row.used);
  const remaining = percent(row.remainingPercent ?? row.remaining
    ?? (remainingFraction === undefined ? undefined : remainingFraction * 100));
  const amount = finite(row.amount);
  const limit = finite(row.limit);
  return {
    ...metadata,
    usedPercent: used ?? (remaining === undefined ? undefined : 100 - remaining),
    remainingPercent: remaining ?? (used === undefined ? undefined : 100 - used),
    amount, limit, unit: label(row.unit),
    disabled: row.disabled === true || undefined,
  };
}

function hasWindowMetrics(window: QuotaWindow): boolean {
  return window.remainingPercent !== undefined || window.amount !== undefined || window.disabled === true;
}

function hasQuotaPayload(entry: QuotaEntry): boolean {
  return entry.balance !== undefined || entry.windows.some(hasWindowMetrics);
}

function staleEntry(entry: QuotaEntry, readError: QuotaError): QuotaEntry {
  return {
    ...entry, readError, stale: true,
    windows: entry.windows.map((window) => window.stale === false ? { ...window, stale: true } : window),
  };
}

function isDisabledPoolWindow(window: QuotaWindow): boolean {
  return window.windowKey === "disabled" && window.disabled === true;
}

function decodeLines(stdout: string, opening: "[" | "{"): unknown {
  const clean = stdout.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trim();
  for (const match of clean.matchAll(/^[\t ]*[\[{]/gm)) {
    const candidate = clean.slice(match.index).trimStart();
    if (!candidate.startsWith(opening)) continue;
    try { return JSON.parse(candidate); } catch { /* CLI log line */ }
  }
  throw new SyntaxError("Quota response does not contain JSON");
}

function entryFrom(raw: unknown, source: QuotaSource): QuotaEntry | undefined {
  const row = record(raw);
  const id = label(row.id ?? row.provider ?? row.providerId);
  if (!id || !/^[a-z0-9][a-z0-9_-]{0,48}$/.test(id)) return undefined;
  const kind = row.kind === "balance" || row.kind === "plan" ? row.kind : "subscription";
  // Keep only numeric/currency balance strings and a masked account identifier.
  const balance = typeof row.balance === "string" && /^(?:[A-Z]{3}\s*)?[¥￥$€£]?\s*\d[\d,.]{0,24}(?:\s*[A-Z]{3})?$/.test(row.balance)
    ? row.balance : finite(row.balance);
  const readError = (row.readError || row.error)
    ? (["timeout", "unavailable", "invalid_response", "provider_error"] as unknown[]).includes(row.readError)
      ? row.readError as QuotaError : "provider_error"
    : null;
  return {
    id, source, kind, plan: label(row.plan),
    account: typeof (row.account ?? row.user) === "string" && (row.account ?? row.user) ? "••••" : undefined,
    windows: Array.isArray(row.windows) ? row.windows.flatMap((w) => windowFrom(w) ?? []) : [],
    balance, asOf: date(row.asOf ?? row.readAt ?? row.lastServedAt), readError, stale: Boolean(readError || row.stale),
  };
}

export function parseMagpieQuotas(stdout: string): QuotaEntry[] {
  const raw = decodeLines(stdout, "[") as unknown[];
  const entries = raw.flatMap((value) => {
    const entry = entryFrom(value, "magpie");
    if (!entry) return [];
    if (entry.readError || entry.windows.length > 0 || entry.balance !== undefined) return entry;
    const row = record(value);
    // OpenCode Zen Free is a known subscription without quota windows.
    const knownFreeSubscription = entry.id === "opencode-zen-free" && entry.kind === "subscription";
    return knownFreeSubscription && Array.isArray(row.windows) && row.windows.length === 0 && row.balance === undefined
      ? entry : staleEntry(entry, "invalid_response");
  });
  if (raw.length && !entries.length) throw new SyntaxError("Unexpected Magpie quota schema");
  return entries;
}

export function parseAgyQuotas(stdout: string): QuotaEntry[] {
  const groups = record(record(record(decodeLines(stdout, "{")).command).data).groups;
  if (!Array.isArray(groups)) throw new SyntaxError("Unexpected Antigravity quota schema");
  return groups.flatMap((value) => {
    const group = record(value);
    const rawName = group.name ?? group.title ?? group.label ?? group.display_name;
    const name = typeof rawName === "string" ? rawName.trim().replace(/\s+/g, " ").toLowerCase() : "";
    const id = name === "gemini models" ? "agy-gemini" : name === "claude and gpt models" ? "agy-3p" : null;
    if (!id) return [];
    const rows = group.buckets ?? group.limits ?? group.windows ?? group.items ?? group.quotas ?? group.entries;
    const windows = group.disabled === true
      ? [{ name: "Disabled", windowKey: "disabled", disabled: true, remainingPercent: 0 }]
      : Array.isArray(rows) ? rows.flatMap((value) => windowFrom(value) ?? []) : [];
    return [{ id, source: "agy", kind: "subscription", windows, readError: null, stale: false }];
  });
}

async function readQuota(source: QuotaSource, signal: AbortSignal): Promise<string> {
  const { stdout } = await exec(source === "magpie" ? "magpie" : findAgyCliBinary(),
    source === "magpie" ? ["quota", "--json"] : ["usage", "--json"], {
      timeout: source === "magpie" ? 30_000 : 15_000,
      signal, maxBuffer: 2 * 1024 * 1024, windowsHide: true,
    });
  return stdout;
}

export class QuotaMonitor {
  private entries: QuotaEntry[] = [];
  private sources: Record<QuotaSource, SourceState> = {
    magpie: { asOf: null, stale: true, readError: null },
    agy: { asOf: null, stale: true, readError: null },
  };
  private pending = new Map<QuotaSource, Promise<void>>();
  private lastAttempt: Partial<Record<QuotaSource, number>> = {};
  private debounce = new Map<QuotaSource, NodeJS.Timeout>();
  private controller = new AbortController();
  private timer?: NodeJS.Timeout;
  private write = Promise.resolve();

  constructor(private file: string, private collect = readQuota) {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8"));
      this.entries = Array.isArray(raw.entries) ? raw.entries.flatMap((value: unknown) => {
        const source = record(value).source;
        return source === "agy" || source === "magpie" ? entryFrom(value, source) ?? [] : [];
      }) : [];
      for (const source of SOURCES) {
        const state = record(raw.sources?.[source]);
        const asOf = date(state.asOf) ?? null;
        const stale = !asOf || Date.now() - Date.parse(asOf) >= TTL_MS || state.stale === true;
        const error = state.readError;
        this.sources[source] = {
          asOf, stale,
          readError: error === "timeout" || error === "unavailable" || error === "invalid_response" ? error : null,
        };
      }
    } catch { /* empty or unreadable snapshot */ }
  }

  snapshot() {
    const sources = { ...this.sources };
    for (const source of SOURCES) {
      const state = sources[source];
      if (state.asOf && Date.now() - Date.parse(state.asOf) >= TTL_MS) sources[source] = { ...state, stale: true };
    }
    return {
      entries: this.entries.map((entry) => sources[entry.source].stale ? { ...entry, stale: true } : entry),
      sources,
      refreshing: this.pending.size > 0,
      refreshingSources: [...this.pending.keys()],
      ttlMs: TTL_MS,
    };
  }

  start() {
    if (this.timer || this.controller.signal.aborted) return;
    const tick = () => {
      for (const source of SOURCES) {
        const asOf = this.sources[source].asOf;
        const last = this.lastAttempt[source] ?? (asOf ? Date.parse(asOf) : 0);
        if (Date.now() - last >= TTL_MS) void this.refresh(source);
      }
    };
    this.timer = setInterval(tick, TTL_CHECK_MS);
    this.timer.unref();
    tick();
  }

  schedule(source: QuotaSource) {
    if (this.controller.signal.aborted) return;
    clearTimeout(this.debounce.get(source));
    this.debounce.set(source, setTimeout(() => {
      this.debounce.delete(source);
      void this.refresh(source);
    }, DEBOUNCE_MS).unref());
  }

  async refresh(source?: QuotaSource) {
    if (!this.controller.signal.aborted) {
      await Promise.all((source ? [source] : SOURCES).map((id) => {
        const existing = this.pending.get(id);
        if (existing) return existing;
        this.lastAttempt[id] = Date.now();
        const run = this.refreshSource(id).finally(() => this.pending.delete(id));
        this.pending.set(id, run);
        return run;
      }));
    }
    return this.snapshot();
  }

  private async refreshSource(source: QuotaSource) {
    const old = this.entries.filter((entry) => entry.source === source);
    let entries: QuotaEntry[];
    try {
      const stdout = await this.collect(source, this.controller.signal);
      const parsed = source === "agy" ? parseAgyQuotas(stdout) : parseMagpieQuotas(stdout);
      if (this.controller.signal.aborted) return;
      const now = new Date().toISOString();
      if (parsed.length === 0 && old.length > 0) {
        this.sources[source] = { ...this.sources[source], readError: "invalid_response", stale: true };
        entries = old.map((entry) => staleEntry(entry, "invalid_response"));
      } else {
        const seenIds = new Set<string>();
        entries = parsed.map((entry) => {
          seenIds.add(entry.id);
          const previous = old.find((item) => item.id === entry.id);
          const emptyQuota = source === "magpie" && entry.windows.length === 0 && !entry.stale
            && (!previous || !hasQuotaPayload(previous));
          if (entry.readError || (!hasQuotaPayload(entry) && !emptyQuota)) {
            return staleEntry(previous ?? entry, entry.readError ?? "invalid_response");
          }
          if (source === "agy" && entry.windows.length === 1 && isDisabledPoolWindow(entry.windows[0])) {
            return { ...entry, asOf: entry.asOf ?? now };
          }
          if (entry.windows.length > 0) {
            let degraded = false;
            const previousWindows = previous?.windows ?? [];
            const reusableWindows = source === "agy"
              ? previousWindows.filter((window) => !isDisabledPoolWindow(window))
              : previousWindows;
            const prevByKey = new Map(reusableWindows.map((w) => [w.windowKey, w]));
            const seenWin = new Set<string>();
            const mergedWindows = entry.windows.map((w) => {
              seenWin.add(w.windowKey);
              const prevW = prevByKey.get(w.windowKey);
              if (hasWindowMetrics(w)) return { ...w, stale: false };
              degraded = true;
              return prevW && hasWindowMetrics(prevW)
                ? { ...prevW, asOf: prevW.asOf ?? previous?.asOf, stale: true }
                : { ...w, stale: true };
            });
            for (const prevW of prevByKey.values()) {
              if (!seenWin.has(prevW.windowKey) && hasWindowMetrics(prevW)) {
                degraded = true;
                mergedWindows.push({ ...prevW, asOf: prevW.asOf ?? previous?.asOf, stale: true });
              }
            }
            if (degraded) {
              return {
                ...entry,
                windows: mergedWindows,
                asOf: entry.asOf ?? now,
                readError: "invalid_response",
                stale: true,
              };
            }
          }
          return { ...entry, asOf: entry.asOf ?? now };
        });
        for (const previous of old) {
          if (!seenIds.has(previous.id)) {
            entries.push(staleEntry(previous, previous.readError ?? "provider_error"));
          }
        }
        this.sources[source] = { asOf: now, stale: false, readError: null };
      }
    } catch (error) {
      if (this.controller.signal.aborted) return;
      const readError = error instanceof SyntaxError ? "invalid_response"
        : record(error).killed === true ? "timeout" : "unavailable";
      this.sources[source] = { ...this.sources[source], readError, stale: true };
      entries = old.map((entry) => staleEntry(entry, readError));
    }
    this.entries = [...this.entries.filter((entry) => entry.source !== source), ...entries];
    this.entries.sort((a, b) => a.id.localeCompare(b.id));
    this.write = this.write.then(async () => {
      const temporary = `${this.file}.${randomUUID()}.tmp`;
      try {
        await mkdir(dirname(this.file), { recursive: true });
        await writeFile(temporary, JSON.stringify({ entries: this.entries, sources: this.sources }), { mode: 0o600, flag: "wx" });
        await rename(temporary, this.file);
      } catch {
        console.warn("[quota] snapshot persistence unavailable");
      } finally {
        await rm(temporary, { force: true }).catch(() => {});
      }
    });
    await this.write;
  }

  close() {
    this.controller.abort();
    clearInterval(this.timer);
    for (const timer of this.debounce.values()) clearTimeout(timer);
    this.debounce.clear();
  }
}
