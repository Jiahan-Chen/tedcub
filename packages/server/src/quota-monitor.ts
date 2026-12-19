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
const DEBOUNCE_MS = 6_000;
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

export interface QuotaResetCard {
  until?: string;
}

export interface QuotaResets {
  count: number;
  until?: string;
  cards: QuotaResetCard[];
}

export interface QuotaResetResult {
  ok: true;
  message: string;
  snapshot: ReturnType<QuotaMonitor["snapshot"]>;
}

export type QuotaResetErrorCode =
  | "invalid_target"
  | "invalid_card_index"
  | "reset_in_progress"
  | "not_found"
  | "no_reset_cards"
  | "missing_account"
  | "timeout"
  | "unavailable"
  | "reset_failed";

export class QuotaResetError extends Error {
  constructor(
    public readonly code: QuotaResetErrorCode,
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "QuotaResetError";
  }
}

interface QuotaEntry {
  id: string;
  source: QuotaSource;
  kind: "subscription" | "balance" | "plan";
  plan?: string;
  account?: string;
  pin?: string;
  windows: QuotaWindow[];
  resets?: QuotaResets;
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

function pinValue(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,48}(?:\/[a-z0-9_-]{1,64})?$/i.test(value)
    ? value : undefined;
}

function resetsFrom(raw: unknown): QuotaResets | undefined {
  const row = record(raw);
  const rawCards = Array.isArray(row.each) ? row.each : Array.isArray(row.cards) ? row.cards : [];
  const cards: QuotaResetCard[] = rawCards.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const card = record(item);
    const until = date(card.until ?? card.expiresAt ?? card.expires_at);
    return until ? [{ until }] : [{}];
  });
  const rawCount = finite(row.count);
  const count = rawCount !== undefined ? Math.floor(rawCount) : cards.length;
  if (count <= 0) return rawCount !== undefined ? { count: 0, cards: [] } : undefined;
  const until = date(row.until ?? row.expiresAt ?? row.expires_at) ?? cards.find((c) => c.until)?.until;
  return { count, ...(until ? { until } : {}), cards };
}

function hasWindowMetrics(window: QuotaWindow): boolean {
  return window.remainingPercent !== undefined || window.amount !== undefined || window.disabled === true;
}

function hasQuotaPayload(entry: QuotaEntry): boolean {
  return entry.balance !== undefined || entry.windows.some(hasWindowMetrics) || entry.resets !== undefined;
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
    pin: pinValue(row.pin),
    windows: Array.isArray(row.windows) ? row.windows.flatMap((w) => windowFrom(w) ?? []) : [],
    resets: resetsFrom(row.resets),
    balance, asOf: date(row.asOf ?? row.readAt ?? row.lastServedAt), readError, stale: Boolean(readError || row.stale),
  };
}

export function parseMagpieQuotas(stdout: string): QuotaEntry[] {
  const raw = decodeLines(stdout, "[") as unknown[];
  const entries = raw.flatMap((value) => {
    const entry = entryFrom(value, "magpie");
    if (!entry) return [];
    if (entry.readError || entry.windows.length > 0 || entry.balance !== undefined || entry.resets !== undefined) return entry;
    const row = record(value);
    // OpenCode Zen Free is a known subscription without quota windows.
    const knownFreeSubscription = entry.id === "opencode-zen-free" && entry.kind === "subscription";
    return knownFreeSubscription && Array.isArray(row.windows) && row.windows.length === 0 && row.balance === undefined
      ? entry : staleEntry(entry, "invalid_response");
  });
  if (raw.length && !entries.length) throw new SyntaxError("Unexpected Magpie quota schema");
  return entries;
}

interface MagpieResetTarget {
  provider: string;
  account?: string;
  ambiguousProvider?: boolean;
  codexCardCount?: number;
}

function buildMagpieResetArgs(target: MagpieResetTarget, cardIndex?: number): string[] {
  const args = ["quota", "reset"];
  const { provider, account, ambiguousProvider } = target;
  if (provider === "codex") {
    if (!account && ambiguousProvider) {
      throw new QuotaResetError(
        "missing_account", 400, "Codex account identifier is required when multiple accounts exist",
      );
    }
    if (account) args.push(account);
  } else {
    args.push(account ? `${provider}/${account}` : provider);
  }
  if (cardIndex !== undefined && (provider === "codex" || cardIndex > 1)) {
    args.push("--card", String(cardIndex));
  }
  args.push("--yes");
  return args;
}

function extractMagpieResetTargets(stdout: string): Map<string, MagpieResetTarget> {
  const targets = new Map<string, MagpieResetTarget>();
  let raw: unknown;
  try {
    raw = decodeLines(stdout, "[");
  } catch {
    return targets;
  }
  if (!Array.isArray(raw)) return targets;
  const providerCounts = new Map<string, number>();
  const parsedRows: Array<MagpieResetTarget & { pin?: string }> = [];
  for (const value of raw) {
    const row = record(value);
    const provider = label(row.id ?? row.provider ?? row.providerId);
    if (!provider || !/^[a-z0-9][a-z0-9_-]{0,48}$/.test(provider)) continue;
    const pin = pinValue(row.pin);
    const rawUser = typeof (row.user ?? row.account) === "string" ? String(row.user ?? row.account).trim() : "";
    // Exclude placeholders, masked accounts, control characters and CLI options.
    const account = rawUser && rawUser !== "Signed in" && !/^[•*]+$/.test(rawUser)
      && !/[\r\n\0]/.test(rawUser) && !/^-/.test(rawUser) && rawUser.length <= 128
      ? rawUser : undefined;
    // Bind the card count to the CLI row before cached quota data can be merged in.
    const quota = provider === "codex" ? entryFrom(row, "magpie") : undefined;
    const codexCardCount = quota && !quota.stale && hasQuotaPayload(quota) ? quota.resets?.count ?? 0 : undefined;
    providerCounts.set(provider, (providerCounts.get(provider) ?? 0) + 1);
    parsedRows.push({ provider, pin, account, codexCardCount });
  }
  for (const { pin, ...item } of parsedRows) {
    const ambiguousProvider = (providerCounts.get(item.provider) ?? 0) > 1;
    const target = { ...item, ambiguousProvider };
    if (pin) targets.set(pin, target);
    if (!ambiguousProvider) targets.set(item.provider, target);
  }
  if ((providerCounts.get("codex") ?? 0) > 1) {
    // Reject the bare provider key before it can fall back to the first entry's pin.
    targets.set("codex", { provider: "codex", ambiguousProvider: true });
  }
  return targets;
}

function sanitizeResetOutput(raw: string): string {
  const cleaned = raw
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "••••")
    .trim();
  const lines = cleaned.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !/^\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}:\d{2}\s+plugin:/i.test(line));
  const summary = lines.slice(-3).join(" ").trim();
  return summary.length > 240 ? `${summary.slice(0, 240)}…` : summary;
}

async function execMagpieReset(args: string[], signal: AbortSignal): Promise<string> {
  const { stdout, stderr } = await exec("magpie", args, {
    timeout: 30_000,
    signal,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
  return [stdout, stderr].filter(Boolean).join("\n");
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
  private resetTargets = new Map<string, MagpieResetTarget>();
  private resetPending = new Map<string, Promise<QuotaResetResult>>();
  private lastAttempt: Partial<Record<QuotaSource, number>> = {};
  private debounce = new Map<QuotaSource, NodeJS.Timeout>();
  private controller = new AbortController();
  private timer?: NodeJS.Timeout;
  private write = Promise.resolve();

  constructor(
    private file: string,
    private collect = readQuota,
    private runReset = execMagpieReset,
  ) {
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
      entries: this.entries.map((entry) => {
        const sourceStale = sources[entry.source].stale;
        if (entry.source === "magpie" && entry.id === "codex" && (entry.stale || sourceStale) && entry.resets) {
          return { ...entry, stale: true, resets: undefined };
        }
        return sourceStale ? { ...entry, stale: true } : entry;
      }),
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

  async useResetCard(options: { targetKey: string; cardIndex?: number }): Promise<QuotaResetResult> {
    const targetKey = pinValue(options.targetKey);
    if (!targetKey) {
      throw new QuotaResetError("invalid_target", 400, "Invalid reset target");
    }
    const cardIndex = options.cardIndex;
    if (cardIndex !== undefined && (!Number.isInteger(cardIndex) || cardIndex < 1 || cardIndex > 99)) {
      throw new QuotaResetError("invalid_card_index", 400, "Invalid reset card index");
    }
    if (this.resetPending.has(targetKey)) {
      throw new QuotaResetError("reset_in_progress", 409, "Reset card redemption is already in progress");
    }

    const task = (async (): Promise<QuotaResetResult> => {
      const findEntry = () =>
        this.entries.find((entry) => entry.source === "magpie" && (entry.pin === targetKey || entry.id === targetKey));
      const findTarget = (entry?: QuotaEntry) => {
        const target = this.resetTargets.get(targetKey);
        if (entry?.id === "codex") {
          if (target?.provider !== "codex") return undefined;
          if (target.ambiguousProvider && !target.account) return target;
          const { stale, asOf } = this.sources.magpie;
          if (stale || !asOf || Date.now() - Date.parse(asOf) >= TTL_MS) return undefined;
          return target.codexCardCount === undefined ? undefined : target;
        }
        return target ?? (entry?.pin ? this.resetTargets.get(entry.pin) : undefined)
          ?? (entry ? this.resetTargets.get(entry.id) : undefined);
      };

      let entry = findEntry();
      let target = findTarget(entry);

      // On cold boot from disk snapshot, refresh Magpie once so we have the real account target and live card count.
      if (!entry || !target) {
        await this.refresh("magpie");
        entry = findEntry();
        target = findTarget(entry);
      }

      if (!entry || !target) {
        throw new QuotaResetError("not_found", 404, "Subscription reset target not found");
      }
      const args = buildMagpieResetArgs(target, cardIndex);
      const cardCount = target.provider === "codex" ? target.codexCardCount : entry.resets?.count;
      if (!cardCount) {
        throw new QuotaResetError("no_reset_cards", 400, "No reset cards available for this subscription");
      }
      if (cardIndex !== undefined && cardIndex > cardCount) {
        throw new QuotaResetError("invalid_card_index", 400, "Requested reset card index exceeds available cards");
      }

      let output = "";
      try {
        output = await this.runReset(args, this.controller.signal);
      } catch (error) {
        const errRecord = record(error);
        if (errRecord.killed === true) {
          throw new QuotaResetError("timeout", 504, "Reset card request timed out");
        }
        if (errRecord.code === "ENOENT") {
          throw new QuotaResetError("unavailable", 503, "Magpie CLI is unavailable");
        }
        const detail = sanitizeResetOutput(
          [typeof errRecord.stderr === "string" ? errRecord.stderr : "", typeof errRecord.stdout === "string" ? errRecord.stdout : "", error instanceof Error ? error.message : ""]
            .filter(Boolean)
            .join("\n"),
        );
        throw new QuotaResetError("reset_failed", 502, detail || "Failed to redeem reset card");
      }

      await this.refresh("magpie").catch(() => {});
      return {
        ok: true,
        message: sanitizeResetOutput(output) || "Reset card redeemed",
        snapshot: this.snapshot(),
      };
    })();

    this.resetPending.set(targetKey, task);
    try {
      return await task;
    } finally {
      this.resetPending.delete(targetKey);
    }
  }

  private async refreshSource(source: QuotaSource) {
    const old = this.entries.filter((entry) => entry.source === source);
    let entries: QuotaEntry[];
    try {
      const stdout = await this.collect(source, this.controller.signal);
      const parsed = source === "agy" ? parseAgyQuotas(stdout) : parseMagpieQuotas(stdout);
      if (this.controller.signal.aborted) return;
      if (source === "magpie") {
        this.resetTargets = extractMagpieResetTargets(stdout);
      }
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
