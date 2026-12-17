import assert from "node:assert/strict";
import test from "node:test";
import {
  computeQuotaPace,
  formatBalance,
  formatQuotaPaceTooltip,
  formatQuotaReadError,
  formatQuotaUsed,
  formatRelativeAgo,
  formatResetCardExpiry,
  formatResetCountdown,
  formatQuotaShort,
  groupQuotaOverview,
  isQuotaPlaceholder,
  isQuotaPoolDisabled,
  isQuotaWindowNotApplicable,
  parseQuotaSnapshot,
  parseQuotaWindowDurationMs,
  quotaAlertLevel,
  quotaEmptyState,
  quotaTone,
  resolveQuotaTarget,
  selectComposerQuotaItems,
} from "./quota-view";

const SAMPLE = {
  updatedAt: "2026-12-16T12:00:00Z",
  sources: [
    {
      id: "agy",
      label: "Antigravity",
      fetchedAt: "2026-12-16T12:00:00Z",
      items: [
        { id: "agy-gemini", provider: "agy", kind: "window", pool: "gemini", remainingPercent: 72, resetsAt: "2026-12-16T15:00:00Z" },
        { id: "agy-3p", provider: "agy", kind: "window", pool: "3P", usedPercent: 95 },
      ],
    },
    {
      id: "magpie",
      label: "Magpie",
      stale: true,
      readError: "timeout after 30s",
      items: [
        { id: "claude-5h", provider: "claude", window: "5h", usedPercent: 40 },
        { id: "claude-7d", provider: "claude", window: "7d", usedPercent: 85 },
        { id: "codex-w", provider: "codex", window: "weekly", remainingPercent: 0 },
        { id: "ds", provider: "deepseek", kind: "balance", balance: 12.5, currency: "CNY" },
        { id: "mimo", provider: "xiaomi", kind: "balance", balance: 3200, total: 10000, unit: "Credits" },
      ],
    },
    { label: "no id dropped", items: [] },
    "junk",
  ],
};

test("parseQuotaSnapshot flattens sources, normalizes percents and inherits stale/readError", () => {
  const snap = parseQuotaSnapshot(SAMPLE);
  assert.equal(snap.sources.length, 2);
  assert.equal(snap.items.length, 7);
  const threeP = snap.items.find((i) => i.key === "agy:agy-3p")!;
  assert.equal(threeP.remainingPercent, 5);
  assert.equal(threeP.pool, "3p");
  assert.equal(threeP.status, "low");
  const ds = snap.items.find((i) => i.provider === "deepseek")!;
  assert.equal(ds.kind, "balance");
  assert.equal(ds.remainingPercent, null);
  assert.equal(ds.stale, true);
  assert.equal(ds.readError, "timeout after 30s");
  assert.equal(snap.sources[1].ok, false);
  const mimo = snap.items.find((i) => i.provider === "xiaomi")!;
  assert.equal(mimo.remainingPercent, 32);
  assert.equal(snap.items.find((i) => i.provider === "codex")!.status, "exhausted");
});

test("parseQuotaSnapshot is safe on empty / malformed input", () => {
  assert.deepEqual(parseQuotaSnapshot(null).items, []);
  assert.deepEqual(parseQuotaSnapshot({ sources: "x" }).items, []);
  assert.equal(parseQuotaSnapshot({ items: [{ provider: "claude", usedPercent: 250 }] }).items[0].remainingPercent, 0);
});

test("resolveQuotaTarget maps composer modes/models to quota providers and agy pools", () => {
  assert.deepEqual(resolveQuotaTarget("gemini-cli", "gemini-4-neon"), { provider: "agy", pool: "gemini" });
  assert.deepEqual(resolveQuotaTarget("gemini-cli", "claude-opus-5-5"), { provider: "agy", pool: "3p" });
  assert.deepEqual(resolveQuotaTarget("claude-cli", "opus"), { provider: "claude", pool: null });
  assert.deepEqual(resolveQuotaTarget("codex-cli", "gpt-5.5"), { provider: "codex", pool: null });
  assert.deepEqual(resolveQuotaTarget("openai-compatible", "deepseek/deepseek-flash"), { provider: "deepseek", pool: null });
  assert.deepEqual(resolveQuotaTarget("openai-compatible", "xiaomi/mimo-v2.6-flash"), { provider: "xiaomi", pool: null });
  assert.equal(resolveQuotaTarget("ollama", "qwen3:8b"), null);
  assert.equal(resolveQuotaTarget("openai-compatible", "local-model"), null);
});

test("selectComposerQuotaItems picks matching pool and sorts most constrained first", () => {
  const { items } = parseQuotaSnapshot(SAMPLE);
  assert.deepEqual(
    selectComposerQuotaItems(items, "gemini-cli", "gemini-4-neon").map((i) => i.key),
    ["agy:agy-gemini"],
  );
  assert.deepEqual(
    selectComposerQuotaItems(items, "claude-cli", "opus").map((i) => i.window),
    ["7d", "5h"],
  );
  assert.deepEqual(selectComposerQuotaItems(items, "ollama", "x"), []);
});

test("quotaTone and quotaAlertLevel classify by proposal thresholds (<20% warn, <10% low, 0%/disabled exhausted)", () => {
  assert.equal(quotaTone({ status: "ok", remainingPercent: 80 }), "ok");
  assert.equal(quotaTone({ status: "ok", remainingPercent: 20 }), "ok");
  assert.equal(quotaTone({ status: "ok", remainingPercent: 19.9 }), "warn");
  assert.equal(quotaTone({ status: "ok", remainingPercent: 10 }), "warn");
  assert.equal(quotaTone({ status: "ok", remainingPercent: 9.9 }), "low");
  assert.equal(quotaTone({ status: "ok", remainingPercent: 0 }), "exhausted");
  assert.equal(quotaTone({ status: "ok", remainingPercent: 50, disabled: true }), "exhausted");
  assert.equal(quotaTone({ status: "unknown", remainingPercent: null }), "neutral");
  const { items } = parseQuotaSnapshot(SAMPLE);
  assert.equal(quotaAlertLevel(items), "exhausted");
  assert.equal(quotaAlertLevel(items.filter((i) => i.provider !== "codex")), "low");
  assert.equal(quotaAlertLevel([]), null);
});

test("formatResetCountdown handles past, minutes, hours, days and bad input", () => {
  const now = Date.parse("2026-12-16T12:00:00Z");
  assert.equal(formatResetCountdown("2026-12-16T11:00:00Z", now, true), "即将重置");
  assert.equal(formatResetCountdown("2026-12-16T12:05:00Z", now, false), "resets in 5m");
  assert.equal(formatResetCountdown("2026-12-16T14:30:00Z", now, false), "resets in 2h 30m");
  assert.equal(formatResetCountdown("2026-12-18T13:00:00Z", now, true), "2天1小时后重置");
  assert.equal(formatResetCountdown("nope", now, true), null);
  assert.equal(formatResetCountdown(null, now, true), null);
});

test("formatBalance / formatQuotaShort render currencies with 2 decimals, credits and windows", () => {
  assert.equal(formatBalance({ balance: 12.5, currency: "CNY", unit: null }), "¥12.50");
  assert.equal(formatBalance({ balance: 99.99, currency: "CNY", unit: null }), "¥99.99");
  assert.equal(formatBalance({ balance: 100.01, currency: "CNY", unit: null }), "¥100.01");
  assert.equal(formatBalance({ balance: 142.5, currency: "CNY", unit: null }), "¥142.50");
  assert.equal(formatBalance({ balance: 1234.56, currency: "USD", unit: null }), "$1234.56");
  assert.equal(formatBalance({ balance: 3200, currency: null, unit: "Credits" }), "3,200 Credits");
  assert.equal(formatBalance({ balance: null, currency: "USD", unit: null }), "--");
  const { items } = parseQuotaSnapshot(SAMPLE);
  assert.equal(formatQuotaShort(items.find((i) => i.key === "agy:agy-gemini")!), "72%");
  assert.equal(formatQuotaShort(items.find((i) => i.provider === "xiaomi")!), "32%");
});

test("empty snapshots distinguish collection, source failures, and a successful empty result", () => {
  const timeout = { asOf: null, stale: true, readError: "timeout" };
  const success = { asOf: "2026-12-16T13:00:00Z", stale: false, readError: null };
  const snapshot = parseQuotaSnapshot({ entries: [], sources: { magpie: timeout, agy: timeout } });
  assert.deepEqual(snapshot.items, []);
  assert.deepEqual(snapshot.sources.map((source) => source.label), ["Magpie", "Antigravity"]);
  assert.equal(quotaEmptyState(snapshot, false, null), "failed");
  assert.equal(quotaEmptyState({ ...snapshot, refreshing: true }, false, null), "collecting");
  assert.equal(quotaEmptyState(snapshot, true, null), "collecting");
  assert.equal(quotaEmptyState(parseQuotaSnapshot({ entries: [], sources: { magpie: success, agy: success } }), false, null), "empty");
  assert.equal(formatQuotaReadError(timeout.readError, true), "采集超时");
  assert.equal(formatQuotaReadError(timeout.readError, false), "Collection timed out");
});

test("quota cards keep their own update time, reported usage and masked account", () => {
  const fresh = "2026-12-16T13:00:00Z";
  const old = "2026-12-16T12:55:00Z";
  const snapshot = {
    entries: [{
      id: "claude", source: "magpie", kind: "subscription", asOf: fresh,
      plan: "Pro", account: "••••", stale: true, readError: "invalid_response",
      windows: [
        { name: "5 hours", remainingPercent: 12, usedPercent: 88, stale: true, asOf: old },
        { name: "7 days", remainingPercent: 75, usedPercent: 24, stale: false },
      ],
    }],
    sources: { magpie: { asOf: fresh, stale: false } },
  };
  const items = parseQuotaSnapshot(snapshot).items;
  const [short, weekly] = items;
  assert.deepEqual(items.map((item) => [item.plan, item.account]), [["Pro", "••••"], ["Pro", "••••"]]);
  assert.equal(short.stale, true);
  assert.equal(short.readError, "invalid_response");
  assert.equal(weekly.stale, false);
  assert.equal(weekly.readError, null);
  assert.equal(short.fetchedAt, old);
  assert.equal(weekly.fetchedAt, fresh);
  assert.equal(formatQuotaUsed(short, true), "已用 88%");
  assert.equal(formatQuotaUsed(weekly, false), "24% used");
  assert.equal(formatRelativeAgo(short.fetchedAt, Date.parse(fresh), true), "5 分钟前");
  assert.equal(formatRelativeAgo(weekly.fetchedAt, Date.parse(fresh), false), "just now");
  const sourceFailed = parseQuotaSnapshot({
    ...snapshot,
    sources: { magpie: { asOf: fresh, stale: true, readError: "timeout" } },
  });
  assert.ok(sourceFailed.items.every((item) => item.stale));
  assert.equal(sourceFailed.items[1].readError, "timeout");
  assert.equal(sourceFailed.items[0].fetchedAt, old);

  const [legacy] = parseQuotaSnapshot({ items: [{
    id: "old", usedPercent: 50, plan: "Pro", account: "user@example.com", fetchedAt: old,
  }] }).items;
  assert.equal(legacy.account, "••••");
  assert.equal(legacy.fetchedAt, old);
  assert.equal(formatQuotaUsed(legacy, false), "50% used");
});

test("parseQuotaSnapshot parses real backend QuotaMonitor.snapshot() entries[] + sources object contract", () => {
  const backendSnapshot = {
    entries: [
      {
        id: "agy-gemini",
        source: "agy",
        kind: "subscription",
        windows: [
          { name: "Five Hour Limit Remaining", windowKey: "5h", usedPercent: 88, remainingPercent: 12, resetsAt: "2026-12-16T18:00:00.000Z" },
          { name: "Weekly Limit Remaining", windowKey: "weekly", usedPercent: 25, remainingPercent: 75, resetsAt: "2026-12-22T00:00:00.000Z" },
        ],
        readError: null,
        stale: false,
      },
      {
        id: "agy-3p",
        source: "agy",
        kind: "subscription",
        windows: [{ name: "Disabled", windowKey: "disabled", disabled: true, remainingPercent: 0 }],
        readError: null,
        stale: false,
      },
      {
        id: "claude",
        source: "magpie",
        kind: "subscription",
        plan: "Pro",
        account: "••••",
        windows: [
          { name: "5 hours", windowKey: "5h", usedPercent: 40, remainingPercent: 60, resetsAt: "2026-12-16T17:00:00.000Z" },
          { name: "7 days", windowKey: "weekly", usedPercent: 85, remainingPercent: 15, resetsAt: "2026-12-21T00:00:00.000Z" },
        ],
        asOf: "2026-12-16T13:00:00.000Z",
        readError: null,
        stale: false,
      },
      {
        id: "codex",
        source: "magpie",
        kind: "subscription",
        plan: "ProLite",
        windows: [{ name: "7 days", windowKey: "weekly", usedPercent: 94, remainingPercent: 6, resetsAt: "2026-12-20T00:00:00.000Z" }],
        asOf: "2026-12-16T13:00:00.000Z",
        readError: null,
        stale: false,
      },
      {
        id: "deepseek",
        source: "magpie",
        kind: "balance",
        windows: [],
        balance: "¥42.50",
        asOf: "2026-12-16T13:00:00.000Z",
        readError: null,
        stale: false,
      },
      {
        id: "xiaomi",
        source: "magpie",
        kind: "plan",
        plan: "standard:year",
        windows: [
          { name: "Credits", windowKey: "credits", usedPercent: 68, remainingPercent: 32, amount: 3200, limit: 10000, unit: "Credits", resetsAt: "2027-01-01T00:00:00.000Z" },
        ],
        asOf: "2026-12-16T12:55:00.000Z",
        readError: "provider_error",
        stale: true,
      },
    ],
    sources: {
      magpie: { asOf: "2026-12-16T13:00:00.000Z", stale: false, readError: null },
      agy: { asOf: "2026-12-16T13:01:00.000Z", stale: false, readError: null },
    },
    refreshing: false,
    refreshingSources: [],
    ttlMs: 300000,
  };

  const snap = parseQuotaSnapshot(backendSnapshot);
  assert.equal(snap.sources.length, 2);
  assert.equal(snap.updatedAt, "2026-12-16T13:01:00.000Z");

  const codex = selectComposerQuotaItems(snap.items, "codex-cli", "gpt-6.3-astra");
  assert.equal(codex.length, 1);
  assert.equal(codex[0].remainingPercent, 6);
  assert.equal(codex[0].window, "7d");
  assert.equal(quotaTone(codex[0]), "low");

  const deepseek = selectComposerQuotaItems(snap.items, "openai-compatible", "deepseek/deepseek-flash");
  assert.equal(deepseek.length, 1);
  assert.equal(deepseek[0].kind, "balance");
  assert.equal(deepseek[0].balance, 42.5);
  assert.equal(deepseek[0].currency, "CNY");
  assert.equal(formatQuotaShort(deepseek[0]), "¥42.50");

  const agyGemini = selectComposerQuotaItems(snap.items, "gemini-cli", "gemini-4-neon");
  assert.equal(agyGemini.length, 2);
  assert.equal(agyGemini[0].remainingPercent, 12);
  assert.equal(agyGemini[0].window, "5h");
  assert.equal(quotaTone(agyGemini[0]), "warn");
  assert.equal(agyGemini[1].window, "7d");
  assert.equal(agyGemini[1].remainingPercent, 75);

  const agy3p = selectComposerQuotaItems(snap.items, "gemini-cli", "claude-opus-5-5");
  assert.equal(agy3p.length, 1);
  assert.equal(agy3p[0].disabled, true);
  assert.equal(quotaTone(agy3p[0]), "exhausted");
  assert.equal(formatQuotaShort(agy3p[0], true), "已停用");

  const mimo = selectComposerQuotaItems(snap.items, "openai-compatible", "xiaomi/mimo-v2.6-flash");
  assert.equal(mimo.length, 1);
  assert.equal(mimo[0].kind, "balance");
  assert.equal(mimo[0].balance, 3200);
  assert.equal(mimo[0].total, 10000);
  assert.equal(mimo[0].remainingPercent, 32);
  assert.equal(mimo[0].stale, true);
  assert.equal(mimo[0].readError, "provider_error");
  assert.equal(formatQuotaShort(mimo[0]), "32%");

  const claude = selectComposerQuotaItems(snap.items, "claude-cli", "claude-opus-5-5");
  assert.deepEqual(claude.map((c) => c.window), ["7d", "5h"]);
  assert.equal(claude[0].plan, "Pro");
  assert.equal(claude[0].account, "••••");

  assert.equal(quotaAlertLevel(snap.items), "exhausted");
  assert.equal(quotaAlertLevel(snap.items.filter((i) => !i.disabled)), "low");
});

const THREE_P_5H = {
  name: "Five Hour Limit Remaining",
  windowKey: "5h",
  disabled: true,
  // Older snapshots retained these placeholder percentages on disabled windows.
  remainingPercent: 100,
  usedPercent: 0,
  resetsAt: "2026-12-17T10:00:00.000Z",
};

const DUAL_POOL_SNAPSHOT = {
  entries: [
    {
      id: "agy-3p",
      source: "agy",
      kind: "subscription",
      windows: [
        { name: "Weekly Limit Remaining", windowKey: "weekly", remainingPercent: 0, usedPercent: 100 },
        THREE_P_5H,
      ],
    },
    {
      id: "agy-gemini",
      source: "agy",
      kind: "subscription",
      windows: [
        { name: "Weekly Limit Remaining", windowKey: "weekly", remainingPercent: 48, usedPercent: 52 },
        { name: "Five Hour Limit Remaining", windowKey: "5h", remainingPercent: 98, usedPercent: 2 },
      ],
    },
  ],
};

test("Antigravity expands both model pools into distinct weekly and five-hour windows", () => {
  const { items } = parseQuotaSnapshot(DUAL_POOL_SNAPSHOT);
  assert.deepEqual(items.map(({ provider, pool, window, remainingPercent, usedPercent }) =>
    [provider, pool, window, remainingPercent, usedPercent]), [
    ["agy", "3p", "7d", 0, 100],
    ["agy", "3p", "5h", null, null],
    ["agy", "gemini", "7d", 48, 52],
    ["agy", "gemini", "5h", 98, 2],
  ]);
  assert.equal(items.find((item) => item.pool === "3p" && item.window === "5h")?.resetsAt, THREE_P_5H.resetsAt);
});

test("a disabled five-hour window has neutral text and leaves the alert to weekly exhaustion", () => {
  const { items } = parseQuotaSnapshot(DUAL_POOL_SNAPSHOT);
  const weekly = items.find((item) => item.pool === "3p" && item.window === "7d")!;
  const disabled = items.find((item) => item.pool === "3p" && item.window === "5h")!;
  const [legacy] = parseQuotaSnapshot({ items: [{
    ...THREE_P_5H, provider: "agy", pool: "3p", window: "5h", status: "exhausted",
  }] }).items;

  for (const item of [disabled, legacy]) {
    assert.equal(quotaAlertLevel([item]), null);
    assert.equal(quotaTone(item), "neutral");
    assert.equal(item.remainingPercent, null);
    assert.equal(item.usedPercent, null);
    assert.equal(isQuotaWindowNotApplicable(item), true);
    assert.equal(isQuotaPoolDisabled(item), false);
    assert.equal(formatQuotaShort(item, true), "暂不适用");
    assert.equal(formatQuotaShort(item, false), "N/A");
    assert.equal(formatQuotaUsed(item, true), null);
    assert.equal(formatQuotaUsed(item, false), null);
  }
  assert.equal(quotaAlertLevel([disabled, weekly]), "exhausted");
});

test("composer routes Orchestrator to Gemini and puts real weekly readings before five-hour readings", () => {
  const { items } = parseQuotaSnapshot(DUAL_POOL_SNAPSHOT);
  const reversed = [...items].reverse();
  for (const model of ["antigravity/Orchestrator-Neon", "antigravity/gemini-4-neon"]) {
    assert.deepEqual(resolveQuotaTarget("gemini-cli", model), { provider: "agy", pool: "gemini" });
    assert.deepEqual(selectComposerQuotaItems(reversed, "gemini-cli", model).map((item) =>
      [item.pool, item.window, formatQuotaShort(item, false)]), [
      ["gemini", "7d", "48%"],
      ["gemini", "5h", "98%"],
    ]);
  }
  for (const model of ["claude-opus-5-5", "gpt-5.5"]) {
    assert.deepEqual(resolveQuotaTarget("gemini-cli", model), { provider: "agy", pool: "3p" });
    assert.deepEqual(selectComposerQuotaItems(reversed, "gemini-cli", model).map((item) =>
      [item.pool, item.window, formatQuotaShort(item, true)]), [
      ["3p", "7d", "0%"],
      ["3p", "5h", "暂不适用"],
    ]);
  }
});

test("quota overview orders Gemini before Claude / GPT and five hours before seven days", () => {
  const { items } = parseQuotaSnapshot(DUAL_POOL_SNAPSHOT);
  const { windows } = groupQuotaOverview(items);
  assert.deepEqual(windows.map(({ label, items: groupItems }) =>
    [label, groupItems.map(({ window }) => window)]), [
    ["Antigravity · Gemini Models", ["5h", "7d"]],
    ["Antigravity · Claude / GPT Models", ["5h", "7d"]],
  ]);
});

test("overview and composer hide unmetered entries while retaining zero balances and collection errors", () => {
  const { items } = parseQuotaSnapshot({ entries: [
    { id: "opencode-zen-free", source: "magpie", kind: "subscription", windows: [] },
    { id: "deepseek", source: "magpie", kind: "balance", windows: [], balance: 0 },
    { id: "xiaomi", source: "magpie", kind: "plan", windows: [], readError: "invalid_response", stale: true },
  ] });
  const free = items.find((item) => item.provider === "opencode-zen-free")!;
  assert.equal(isQuotaPlaceholder(free), true);
  assert.deepEqual(selectComposerQuotaItems(items, "openai-compatible", "opencode-zen-free/example"), []);
  const { windows, balances } = groupQuotaOverview(items);
  assert.deepEqual(windows, []);
  assert.deepEqual(balances.map(({ provider, balance, readError }) => [provider, balance, readError]), [
    ["deepseek", 0, null],
    ["xiaomi", null, "invalid_response"],
  ]);
});

test("computeQuotaPace calculates reset-time tick position and slow/steady/fast pace", () => {
  const now = Date.parse("2026-12-17T00:00:00.000Z");
  assert.equal(parseQuotaWindowDurationMs("5h"), 5 * 3_600_000);
  assert.equal(parseQuotaWindowDurationMs("7d"), 7 * 86_400_000);
  assert.equal(parseQuotaWindowDurationMs("credits"), null);

  // 5h window: 2.5h left -> 50% time remaining
  const resetHalf5h = "2026-12-17T02:30:00.000Z";
  const slow = computeQuotaPace(
    { kind: "window", window: "5h", resetsAt: resetHalf5h, remainingPercent: 80, disabled: false },
    now,
  )!;
  assert.equal(Math.round(slow.remainingTimePercent), 50);
  assert.equal(Math.round(slow.elapsedTimePercent), 50);
  assert.equal(slow.pace, "slow");
  assert.match(formatQuotaPaceTooltip(slow, 80, true), /偏慢/);

  const steady = computeQuotaPace(
    { kind: "window", window: "5h", resetsAt: resetHalf5h, remainingPercent: 52, disabled: false },
    now,
  )!;
  assert.equal(steady.pace, "steady");

  // 7d window: 5.6d left -> 80% time remaining, but only 45% quota left -> fast
  const reset7d = new Date(now + 5.6 * 86_400_000).toISOString();
  const fast = computeQuotaPace(
    { kind: "window", window: "7d", resetsAt: reset7d, remainingPercent: 45, disabled: false },
    now,
  )!;
  assert.equal(Math.round(fast.remainingTimePercent), 80);
  assert.equal(Math.round(fast.elapsedTimePercent), 20);
  assert.equal(fast.pace, "fast");
  assert.match(formatQuotaPaceTooltip(fast, 45, true), /偏快/);

  // Edge cases return null: disabled, balance, past reset, reset beyond window duration
  assert.equal(
    computeQuotaPace({ kind: "window", window: "5h", resetsAt: resetHalf5h, remainingPercent: 50, disabled: true }, now),
    null,
  );
  assert.equal(
    computeQuotaPace({ kind: "balance", window: "5h", resetsAt: resetHalf5h, remainingPercent: 50, disabled: false }, now),
    null,
  );
  assert.equal(
    computeQuotaPace({ kind: "window", window: "5h", resetsAt: "2026-12-16T23:00:00.000Z", remainingPercent: 50, disabled: false }, now),
    null,
  );
  assert.equal(
    computeQuotaPace({ kind: "window", window: "5h", resetsAt: reset7d, remainingPercent: 50, disabled: false }, now),
    null,
  );
});

test("parseQuotaSnapshot and groupQuotaOverview parse and deduplicate subscription reset cards", () => {
  const snap = parseQuotaSnapshot({
    entries: [
      {
        id: "codex",
        source: "magpie",
        kind: "subscription",
        plan: "prolite",
        pin: "codex/dc4d7b2a31d88942",
        windows: [
          { name: "5 hours", windowKey: "5h", remainingPercent: 80, usedPercent: 20 },
          { name: "7 days", windowKey: "weekly", remainingPercent: 45, usedPercent: 55 },
        ],
        resets: {
          count: 2,
          until: "2026-12-26T06:28:40.000Z",
          cards: [{ until: "2026-12-26T06:28:40.000Z" }, {}],
        },
      },
    ],
  });
  const { windows } = groupQuotaOverview(snap.items);
  assert.equal(windows.length, 1);
  assert.equal(windows[0].items.length, 2);
  assert.equal(windows[0].resets.length, 1);
  assert.deepEqual(windows[0].resets[0], {
    targetKey: "codex/dc4d7b2a31d88942",
    count: 2,
    until: "2026-12-26T06:28:40.000Z",
    cards: [{ until: "2026-12-26T06:28:40.000Z" }, { until: null }],
  });

  const now = Date.parse("2026-12-17T00:00:00.000Z");
  assert.equal(formatResetCardExpiry("2026-12-26T06:00:00.000Z", now, true), "9天6小时后过期");
  assert.equal(formatResetCardExpiry("2026-12-17T03:30:00.000Z", now, false), "expires in 3h 30m");
  assert.equal(formatResetCardExpiry(null, now, true), "永不过期");
  assert.equal(formatResetCardExpiry("2026-12-16T00:00:00.000Z", now, true), "已过期");
});
