import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { groupQuotaOverview, parseQuotaSnapshot } from "../../web-chat/src/utils/quota-view.js";
import { parseMagpieQuotas, parseAgyQuotas, QuotaMonitor, QuotaResetError } from "./quota-monitor.js";

const magpie = '12:00 [info] read quota\n[{"provider":"codex","windows":[{"name":"7 days","used":29,"remaining":71}],"apiKey":"SECRET"}]';
const agyGroups = [
  {
    name: "Gemini Models",
    buckets: [
      { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.48, reset_time: "2026-12-20T08:00:00Z" },
      { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.98 },
    ],
  },
  {
    name: "Claude and GPT models",
    buckets: [
      { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0 },
      { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", disabled: true, remaining_fraction: 1, reset_time: "2026-12-17T10:00:00Z" },
    ],
  },
];

function agyUsage(groups: unknown[]) {
  return JSON.stringify({ command: { data: { groups } } });
}

test("reads structured data after CLI logs and ignores credentials", () => {
  const [entry] = parseMagpieQuotas(magpie);
  assert.equal(entry.id, "codex");
  assert.equal(entry.windows[0].windowKey, "weekly");
  assert.equal(entry.windows[0].remainingPercent, 71);
  assert.doesNotMatch(JSON.stringify(entry), /SECRET/);
  assert.throws(() => parseMagpieQuotas("[info] no payload"));
  const [pool] = parseAgyQuotas(JSON.stringify({ command: { data: { groups: [
    { name: "Gemini Models", limits: [{ name: "Five Hour Limit Remaining", remaining_fraction: 0.73 }] },
  ] } } }));
  assert.equal(pool.windows[0].remainingPercent, 73);
});

test("Antigravity uses bucket windows and normalizes known pool names", () => {
  const pools = parseAgyQuotas(agyUsage([
    {
      name: "  GEMINI\t Models ",
      buckets: [{ name: "Session quota", window: "5h", remaining_fraction: 0.98 }],
      limits: [{ name: "Weekly Limit Remaining", remaining_fraction: 0.99 }],
    },
    {
      name: " Claude  AND gPT MODELS ",
      buckets: [{ windowKey: "weekly", window: "5h", remaining_fraction: 0 }],
    },
    { name: "Other Gemini Models", buckets: agyGroups[0].buckets },
  ]));

  assert.deepEqual(pools.map((pool) => [pool.id, pool.windows.map((window) => window.windowKey)]), [
    ["agy-gemini", ["5h"]],
    ["agy-3p", ["weekly"]],
  ]);
});

test("Antigravity refresh persists both pools without quota metrics for the disabled 5h bucket", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tedcub-quota-buckets-"));
  const file = join(dir, "snapshot.json");
  const monitor = new QuotaMonitor(file, async () => agyUsage(agyGroups));

  try {
    const { entries, sources } = await monitor.refresh("agy");
    assert.equal(sources.agy.stale, false);
    assert.equal(sources.agy.readError, null);
    assert.deepEqual(entries.map(({ id, stale, readError, windows }) => ({
      id, stale, readError,
      windows: windows.map(({ windowKey, usedPercent, remainingPercent, disabled, resetsAt }) => ({
        windowKey, usedPercent, remainingPercent, disabled, resetsAt,
      })),
    })), [
      {
        id: "agy-3p", stale: false, readError: null,
        windows: [
          { windowKey: "weekly", usedPercent: 100, remainingPercent: 0, disabled: undefined, resetsAt: undefined },
          { windowKey: "5h", usedPercent: undefined, remainingPercent: undefined, disabled: true, resetsAt: "2026-12-17T10:00:00.000Z" },
        ],
      },
      {
        id: "agy-gemini", stale: false, readError: null,
        windows: [
          { windowKey: "weekly", usedPercent: 52, remainingPercent: 48, disabled: undefined, resetsAt: "2026-12-20T08:00:00.000Z" },
          { windowKey: "5h", usedPercent: 2, remainingPercent: 98, disabled: undefined, resetsAt: undefined },
        ],
      },
    ]);
    const restored = new QuotaMonitor(file);
    assert.deepEqual(JSON.parse(JSON.stringify(restored.snapshot().entries)), JSON.parse(JSON.stringify(entries)));
    restored.close();

    // Simulate the persisted placeholder values written by older builds.
    const oldSnapshot = JSON.parse(JSON.stringify({ entries, sources }));
    Object.assign(oldSnapshot.entries[0].windows[1], { usedPercent: 0, remainingPercent: 100 });
    await writeFile(file, JSON.stringify(oldSnapshot));
    const legacy = new QuotaMonitor(file);
    const disabled = legacy.snapshot().entries[0].windows[1];
    assert.equal(disabled.usedPercent, undefined);
    assert.equal(disabled.remainingPercent, undefined);
    assert.equal(disabled.disabled, true);
    legacy.close();
  } finally {
    monitor.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Magpie accepts known free quotas and flags missing readings until they recover", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tedcub-quota-free-"));
  const file = join(dir, "snapshot.json");
  const free = { provider: "opencode-zen-free", plan: "OpenCode Zen Free", kind: "subscription", windows: [] };
  const emptyEntries = [
    { provider: "codex", kind: "subscription", windows: [] },
    { provider: "deepseek", kind: "balance", windows: [] },
    { provider: "xiaomi", kind: "plan", windows: [] },
  ];
  const readings = [
    { provider: "codex", windows: [{ name: "7 days", remaining: 70 }] },
    { provider: "deepseek", kind: "balance", balance: 0, windows: [] },
    { provider: "xiaomi", kind: "plan", windows: [{ name: "Credits", amount: 40 }] },
  ];
  let payload: unknown[] = [free, ...emptyEntries];
  const monitor = new QuotaMonitor(file, async () => JSON.stringify(payload));

  try {
    const initial = await monitor.refresh("magpie");
    const freeEntry = initial.entries.find((entry) => entry.id === free.provider)!;
    assert.deepEqual(freeEntry.windows, []);
    assert.equal(freeEntry.balance, undefined);
    assert.equal(freeEntry.readError, null);
    assert.equal(freeEntry.stale, false);
    assert.ok(freeEntry.asOf);
    for (const { provider } of emptyEntries) {
      const entry = initial.entries.find((item) => item.id === provider)!;
      assert.equal(entry.readError, "invalid_response", provider);
      assert.equal(entry.stale, true, provider);
    }

    payload = [free, ...readings];
    const valid = await monitor.refresh("magpie");
    assert.equal(valid.entries.find((entry) => entry.id === "deepseek")?.balance, 0);
    assert.ok(valid.entries.every((entry) => entry.readError === null && !entry.stale));

    payload = [
      free,
      ...emptyEntries,
      { provider: "malformed", windows: [null] },
      { provider: "provider-error", windows: [], error: "private provider detail" },
    ];
    const { entries } = await monitor.refresh("magpie");
    assert.equal(entries.find((entry) => entry.id === free.provider)?.readError, null);
    for (const previous of valid.entries.filter((entry) => entry.id !== free.provider)) {
      assert.deepEqual(entries.find((entry) => entry.id === previous.id), {
        ...previous, stale: true, readError: "invalid_response",
      });
    }
    assert.equal(entries.find((entry) => entry.id === "malformed")?.readError, "invalid_response");
    assert.equal(entries.find((entry) => entry.id === "provider-error")?.readError, "provider_error");

    payload = [free, ...readings.map((entry) => entry.provider === "deepseek"
      ? { ...entry, balance: "¥12.50" } : entry)];
    const recovered = await monitor.refresh("magpie");
    const balance = recovered.entries.find((entry) => entry.id === "deepseek")!;
    assert.equal(balance.balance, "¥12.50");
    for (const { provider } of emptyEntries) {
      const entry = recovered.entries.find((item) => item.id === provider)!;
      assert.equal(entry.readError, null, provider);
      assert.equal(entry.stale, false, provider);
    }
  } finally {
    monitor.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("concurrent refresh shares reads and timeout retains last known value across restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tedcub-quota-test-"));
  let calls = 0;
  let timeout = false;
  let providerError = false;
  const file = join(dir, "snapshot.json");
  const monitor = new QuotaMonitor(file, async (source) => {
    if (source === "agy") return '{"command":{"data":{"groups":[]}}}';
    calls++;
    if (timeout) throw Object.assign(new Error("private stderr"), { killed: true });
    if (providerError) return JSON.stringify([
      { provider: "codex", error: "private provider detail" },
      { provider: "deepseek", kind: "balance", balance: "¥42.50" },
    ]);
    return magpie;
  });
  try {
    await Promise.all([monitor.refresh(), monitor.refresh("magpie"), monitor.refresh("magpie")]);
    assert.equal(calls, 1);
    timeout = true;
    const snap = await monitor.refresh("magpie");
    assert.equal(snap.entries[0].windows[0].remainingPercent, 71);
    assert.equal(snap.entries[0].stale, true);
    assert.equal(snap.entries[0].readError, "timeout");
    assert.equal(snap.sources.agy.readError, null);
    assert.ok(snap.sources.agy.asOf);
    const restored = new QuotaMonitor(file);
    assert.deepEqual(restored.snapshot().entries, snap.entries);

    timeout = false;
    providerError = true;
    const partial = await monitor.refresh("magpie");
    assert.equal(partial.sources.magpie.readError, null);
    assert.equal(partial.entries[0].windows[0].remainingPercent, 71);
    assert.equal(partial.entries[0].readError, "provider_error");
    assert.equal(partial.entries[1].balance, "¥42.50");
    assert.doesNotMatch(JSON.stringify(partial), /private/);
  } finally {
    monitor.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("partial provider omission and anomalous empty arrays retain prior valid entries and recover", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tedcub-quota-omit-"));
  const file = join(dir, "snapshot.json");
  let mode: "both" | "codex-only" | "empty" | "recovered" = "both";
  const monitor = new QuotaMonitor(file, async (source) => {
    if (source === "agy") return '{"command":{"data":{"groups":[]}}}';
    if (mode === "both") {
      return JSON.stringify([
        { provider: "codex", windows: [{ name: "7 days", used: 30, remaining: 70 }] },
        { provider: "deepseek", kind: "balance", balance: "¥42.50" },
      ]);
    }
    if (mode === "codex-only") {
      return JSON.stringify([
        { provider: "codex", windows: [{ name: "7 days", used: 40, remaining: 60 }] },
      ]);
    }
    if (mode === "empty") return "[]";
    return JSON.stringify([
      { provider: "codex", windows: [{ name: "7 days", used: 45, remaining: 55 }] },
      { provider: "deepseek", kind: "balance", balance: "¥39.00" },
    ]);
  });
  try {
    const initial = await monitor.refresh("magpie");
    assert.equal(initial.entries.length, 2);

    mode = "codex-only";
    const omitted = await monitor.refresh("magpie");
    assert.equal(omitted.sources.magpie.readError, null);
    const codex1 = omitted.entries.find((e) => e.id === "codex")!;
    const ds1 = omitted.entries.find((e) => e.id === "deepseek")!;
    assert.equal(codex1.windows[0].remainingPercent, 60);
    assert.equal(codex1.stale, false);
    assert.equal(ds1.balance, "¥42.50");
    assert.equal(ds1.stale, true);
    assert.equal(ds1.readError, "provider_error");

    mode = "empty";
    const emptyRes = await monitor.refresh("magpie");
    assert.equal(emptyRes.sources.magpie.readError, "invalid_response");
    assert.equal(emptyRes.sources.magpie.stale, true);
    assert.equal(emptyRes.entries.length, 2);
    assert.equal(emptyRes.entries.find((e) => e.id === "codex")?.windows[0].remainingPercent, 60);
    assert.equal(emptyRes.entries.find((e) => e.id === "deepseek")?.balance, "¥42.50");
    assert.ok(emptyRes.entries.every((e) => e.stale && e.readError === "invalid_response"));

    mode = "recovered";
    const recovered = await monitor.refresh("magpie");
    assert.equal(recovered.sources.magpie.readError, null);
    assert.equal(recovered.sources.magpie.stale, false);
    assert.equal(recovered.entries.find((e) => e.id === "codex")?.windows[0].remainingPercent, 55);
    assert.equal(recovered.entries.find((e) => e.id === "deepseek")?.balance, "¥39.00");
    assert.ok(recovered.entries.every((e) => !e.stale && e.readError === null));
  } finally {
    monitor.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("partial window metric loss retains prior window value and marks entry stale", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tedcub-quota-win-"));
  const file = join(dir, "snapshot.json");
  let step = 0;
  const monitor = new QuotaMonitor(file, async (source) => {
    if (source === "agy") return '{"command":{"data":{"groups":[]}}}';
    step += 1;
    if (step === 1) {
      return JSON.stringify([
        {
          provider: "claude",
          plan: "Pro",
          windows: [
            { name: "5 hours", used: 88, remaining: 12 },
            { name: "7 days", used: 20, remaining: 80 },
          ],
        },
      ]);
    }
    return JSON.stringify([
      {
        provider: "claude",
        plan: "Pro",
        asOf: step === 2 ? "2026-12-16T12:05:00Z" : "2026-12-16T12:10:00Z",
        windows: [
          step === 2 ? { name: "Session limit", windowKey: "5h" } : { name: "5 hours", used: 65, remaining: 35 },
          { name: "7 days", used: 25, remaining: 75 },
        ],
      },
    ]);
  });
  try {
    const [initial] = (await monitor.refresh("magpie")).entries;
    const degraded = await monitor.refresh("magpie");
    const claude = degraded.entries.find((e) => e.id === "claude")!;
    assert.equal(claude.stale, true);
    assert.equal(claude.readError, "invalid_response");
    assert.equal(claude.windows.find((w) => w.windowKey === "5h")?.remainingPercent, 12);
    assert.equal(claude.windows.find((w) => w.windowKey === "weekly")?.remainingPercent, 75);
    assert.equal(claude.windows[0].stale, true);
    assert.equal(claude.windows[0].asOf, initial.asOf);
    assert.equal(claude.windows[1].stale, false);
    assert.deepEqual(new QuotaMonitor(file).snapshot().entries, degraded.entries);

    const [recovered] = (await monitor.refresh("magpie")).entries;
    assert.equal(recovered.stale, false);
    assert.equal(recovered.readError, null);
    assert.equal(recovered.windows[0].remainingPercent, 35);
    assert.ok(recovered.windows.every((window) => !window.stale));
  } finally {
    monitor.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Antigravity pool disablement and active windows replace each other across refresh and restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tedcub-quota-pool-"));
  const file = join(dir, "snapshot.json");
  const limits = [
    { name: "Five Hour Limit Remaining", remaining_fraction: 0.85 },
    { name: "Weekly Limit Remaining", remaining_fraction: 0.95 },
  ];
  let group = { name: "Claude and GPT models", disabled: true, limits: [] as typeof limits };
  const collect = async () => JSON.stringify({ command: { data: { groups: [group] } } });
  const monitor = new QuotaMonitor(file, collect);
  const readPool = async (instance: QuotaMonitor) => {
    const [entry] = (await instance.refresh("agy")).entries;
    assert.equal(entry.id, "agy-3p");
    assert.equal(entry.stale, false);
    assert.equal(entry.readError, null);
    return entry.windows.map((window) => [window.windowKey, window.remainingPercent, Boolean(window.disabled)]);
  };
  let restored: QuotaMonitor | undefined;
  try {
    assert.deepEqual(await readPool(monitor), [["disabled", 0, true]]);
    monitor.close();
    restored = new QuotaMonitor(file, collect);
    assert.equal(restored.snapshot().entries[0].windows[0].disabled, true);

    group = { ...group, disabled: false, limits };
    const available = [["5h", 85, false], ["weekly", 95, false]];
    assert.deepEqual(await readPool(restored), available);
    assert.deepEqual(await readPool(restored), available);
    const reloaded = new QuotaMonitor(file);
    assert.deepEqual(reloaded.snapshot().entries[0].windows, restored.snapshot().entries[0].windows);
    assert.equal(reloaded.snapshot().entries[0].stale, false);
    reloaded.close();

    group = { ...group, disabled: true, limits: limits.slice(0, 1) };
    assert.deepEqual(await readPool(restored), [["disabled", 0, true]]);
    assert.deepEqual(await readPool(restored), [["disabled", 0, true]]);
    group = { ...group, disabled: false, limits };
    assert.deepEqual(await readPool(restored), available);
  } finally {
    monitor.close();
    restored?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("windows without usage do not replace a valid snapshot", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tedcub-quota-incomplete-"));
  const file = join(dir, "snapshot.json");
  let payload: unknown = [
    { provider: "codex", windows: [{ name: "7 days", remaining: 70 }] },
  ];
  const monitor = new QuotaMonitor(file, async () => JSON.stringify(payload));
  try {
    const initial = await monitor.refresh("magpie");
    const [previous] = initial.entries;

    payload = [
      { provider: "codex", windows: [{ name: "7 days" }] },
      { provider: "xiaomi", windows: [{ name: "Credits" }] },
    ];
    const incomplete = await monitor.refresh("magpie");
    const [codex, xiaomi] = incomplete.entries;
    assert.deepEqual(codex, { ...previous, stale: true, readError: "invalid_response" });
    assert.equal(xiaomi.stale, true);
    assert.equal(xiaomi.readError, "invalid_response");
    assert.equal(xiaomi.asOf, undefined);
    assert.deepEqual(new QuotaMonitor(file).snapshot().entries, incomplete.entries);

    payload = [
      { provider: "codex", windows: [{ name: "7 days", remaining: 0 }] },
      { provider: "xiaomi", windows: [{ name: "Credits", disabled: true }] },
    ];
    const recovered = await monitor.refresh("magpie");
    assert.equal(recovered.entries[0].windows[0].remainingPercent, 0);
    assert.equal(recovered.entries[1].windows[0].disabled, true);
    assert.ok(recovered.entries.every((entry) => !entry.stale && entry.readError === null));
  } finally {
    monitor.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("parseMagpieQuotas preserves reset cards and pin without leaking raw user or internal credit ids", () => {
  const stdout = JSON.stringify([
    {
      provider: "codex",
      plan: "prolite",
      user: "secret-owner@example.com",
      pin: "codex/dc4d7b2a31d88942",
      windows: [{ name: "7 days", used: 55, remaining: 45, resetsAt: "2026-12-22T08:35:41Z" }],
      resets: {
        count: 2,
        until: "2026-12-26T06:28:40Z",
        each: [
          { until: "2026-12-26T06:28:40Z", id: "RateLimitResetCredit_secret_1" },
          { id: "RateLimitResetCredit_secret_2" },
        ],
      },
    },
  ]);
  const [entry] = parseMagpieQuotas(stdout);
  assert.equal(entry.pin, "codex/dc4d7b2a31d88942");
  assert.equal(entry.account, "••••");
  assert.deepEqual(entry.resets, {
    count: 2,
    until: "2026-12-26T06:28:40.000Z",
    cards: [{ until: "2026-12-26T06:28:40.000Z" }, {}],
  });
  const serialized = JSON.stringify(entry);
  assert.doesNotMatch(serialized, /secret-owner@example\.com/);
  assert.doesNotMatch(serialized, /RateLimitResetCredit_secret/);
});

test("QuotaMonitor.useResetCard redeems a card, refreshes snapshot, and blocks concurrent or invalid requests", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tedcub-quota-reset-"));
  const file = join(dir, "snapshot.json");
  let cardsLeft = 2;
  const resetCalls: string[][] = [];
  let releaseFirstReset!: () => void;
  const firstResetGate = new Promise<void>((resolve) => { releaseFirstReset = resolve; });

  const collect = async (source: "magpie" | "agy") => {
    if (source === "agy") return '{"command":{"data":{"groups":[]}}}';
    return JSON.stringify([
      {
        provider: "codex",
        plan: "prolite",
        user: "owner@example.com",
        pin: "codex/dc4d7b2a31d88942",
        windows: [{ name: "7 days", used: cardsLeft === 2 ? 90 : 0, remaining: cardsLeft === 2 ? 10 : 100 }],
        ...(cardsLeft > 0
          ? {
              resets: {
                count: cardsLeft,
                until: "2026-12-26T06:28:40Z",
                each: Array.from({ length: cardsLeft }, () => ({ until: "2026-12-26T06:28:40Z" })),
              },
            }
          : {}),
      },
    ]);
  };

  const runReset = async (args: string[]) => {
    resetCalls.push(args);
    if (resetCalls.length === 1) await firstResetGate;
    cardsLeft = Math.max(0, cardsLeft - 1);
    return "Reset spent for owner@example.com";
  };

  const monitor = new QuotaMonitor(file, collect, runReset);
  try {
    await monitor.refresh("magpie");

    // Start first redemption and verify concurrent call is rejected with 409.
    const inflight = monitor.useResetCard({ targetKey: "codex/dc4d7b2a31d88942", cardIndex: 2 });
    await assert.rejects(
      monitor.useResetCard({ targetKey: "codex/dc4d7b2a31d88942" }),
      (err: unknown) => err instanceof QuotaResetError && err.code === "reset_in_progress" && err.status === 409,
    );
    releaseFirstReset();
    const res = await inflight;
    assert.equal(res.ok, true);
    assert.doesNotMatch(res.message, /owner@example\.com/);
    assert.deepEqual(resetCalls, [["quota", "reset", "owner@example.com", "--card", "2", "--yes"]]);
    assert.equal(res.snapshot.entries[0].resets?.count, 1);
    assert.equal(res.snapshot.entries[0].windows[0].remainingPercent, 100);

    // Out-of-range card index is rejected.
    await assert.rejects(
      monitor.useResetCard({ targetKey: "codex/dc4d7b2a31d88942", cardIndex: 2 }),
      (err: unknown) => err instanceof QuotaResetError && err.code === "invalid_card_index" && err.status === 400,
    );

    // Invalid targetKey syntax is rejected.
    await assert.rejects(
      monitor.useResetCard({ targetKey: "codex; rm -rf /" }),
      (err: unknown) => err instanceof QuotaResetError && err.code === "invalid_target" && err.status === 400,
    );

    // Cold-boot monitor restored from disk refreshes Magpie first to resolve target account.
    const cold = new QuotaMonitor(file, collect, runReset);
    try {
      const res2 = await cold.useResetCard({ targetKey: "codex/dc4d7b2a31d88942", cardIndex: 1 });
      assert.equal(res2.ok, true);
      assert.deepEqual(resetCalls[1], ["quota", "reset", "owner@example.com", "--card", "1", "--yes"]);
      assert.equal(res2.snapshot.entries[0].resets, undefined);
      await assert.rejects(
        cold.useResetCard({ targetKey: "codex/dc4d7b2a31d88942" }),
        (err: unknown) => err instanceof QuotaResetError && err.code === "no_reset_cards" && err.status === 400,
      );
    } finally {
      cold.close();
    }
  } finally {
    monitor.close();
    await rm(dir, { recursive: true, force: true });
  }
});

const resetArgCases = [
  { name: "Codex account with no card index", provider: "codex", user: "owner@example.com",
    expected: ["owner@example.com"] },
  { name: "single Codex entry without an account", provider: "codex", cardIndex: 1,
    expected: ["--card", "1"] },
  { name: "single Codex entry with a flag-like account", provider: "codex", user: "  --help", cardIndex: 1,
    expected: ["--card", "1"] },
  { name: "plugin account with the first card", provider: "minimax-code", user: "alice@example.com", cardIndex: 1,
    expected: ["minimax-code/alice@example.com"] },
  { name: "plugin account with the second card", provider: "minimax-code", user: "alice@example.com", cardIndex: 2,
    expected: ["minimax-code/alice@example.com", "--card", "2"] },
  { name: "plugin without an account with the first card", provider: "minimax-code", cardIndex: 1,
    expected: ["minimax-code"] },
  { name: "plugin without an account with the second card", provider: "minimax-code", cardIndex: 2,
    expected: ["minimax-code", "--card", "2"] },
];

for (const { name, provider, user, cardIndex, expected } of resetArgCases) {
  test(`QuotaMonitor.useResetCard builds CLI arguments for ${name}`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "tedcub-quota-reset-"));
    const collect = async () => JSON.stringify([{ provider, user, resets: { count: 2 } }]);
    const runReset = t.mock.fn(async (_args: string[]) => "Reset spent");
    const monitor = new QuotaMonitor(join(dir, "snapshot.json"), collect, runReset);
    t.after(async () => {
      monitor.close();
      await rm(dir, { recursive: true, force: true });
    });

    const result = await monitor.useResetCard({ targetKey: provider, cardIndex });
    assert.equal(result.ok, true);
    assert.deepEqual(runReset.mock.calls.map((call) => call.arguments[0]), [
      ["quota", "reset", ...expected, "--yes"],
    ]);
  });
}

test("QuotaMonitor.useResetCard requires an unambiguous target for multiple Codex accounts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tedcub-quota-reset-"));
  const collect = async () => JSON.stringify([
    { provider: "codex", pin: "codex/first", user: "first@example.com", resets: { count: 1 } },
    { provider: "codex", pin: "codex/missing", resets: { count: 1 } },
    { provider: "codex", pin: "codex/flag", user: "-x", resets: { count: 1 } },
    { provider: "codex", pin: "codex/other", user: "other@example.com", resets: { count: 1 } },
  ]);
  const runReset = t.mock.fn(async (_args: string[]) => "Reset spent");
  const monitor = new QuotaMonitor(join(dir, "snapshot.json"), collect, runReset);
  t.after(async () => {
    monitor.close();
    await rm(dir, { recursive: true, force: true });
  });

  for (const targetKey of ["codex", "codex/missing", "codex/flag"]) {
    await assert.rejects(
      monitor.useResetCard({ targetKey, cardIndex: 1 }),
      (err: unknown) => err instanceof QuotaResetError && err.code === "missing_account" && err.status === 400,
      targetKey,
    );
    assert.equal(runReset.mock.callCount(), 0);
  }

  await monitor.useResetCard({ targetKey: "codex/other", cardIndex: 1 });
  assert.deepEqual(runReset.mock.calls.map((call) => call.arguments[0]), [
    ["quota", "reset", "other@example.com", "--card", "1", "--yes"],
  ]);
});

for (const [pin, coldStart] of [
  ["codex/a", false],
  ["codex/a", true],
  [undefined, false],
  [undefined, true],
] as const) {
  for (const readError of [undefined, "provider_error"]) {
    for (const user of [undefined, "b@example.com"]) {
      const mode = coldStart ? "cold start" : "warm refresh";
      const quota = readError ? "failed quota" : "empty quota";
      const account = user ? "with an account" : "without an account";
      const targetKey = pin ?? "codex";
      test(`QuotaMonitor.useResetCard rejects stale Codex target ${targetKey} after ${mode} with ${quota} ${account}`, async (t) => {
        const dir = await mkdtemp(join(tmpdir(), "tedcub-quota-reset-"));
        const file = join(dir, "snapshot.json");
        const a = {
          provider: "codex", pin, user: "a@example.com", resets: { count: 1 },
          windows: [{ name: "7 days", remaining: 42 }],
        };
        const b = { provider: "codex", pin: "codex/b", user, readError };
        const recovered = { ...a, pin: b.pin, user: "b@example.com" };
        let payload: Array<typeof a | typeof b | typeof recovered> = [a];
        const collect = t.mock.fn(async () => JSON.stringify(payload));
        const runReset = t.mock.fn(async (_args: string[]) => "Reset spent");
        let monitor = new QuotaMonitor(file, collect, runReset);
        t.after(async () => {
          monitor.close();
          await rm(dir, { recursive: true, force: true });
        });

        const fresh = await monitor.refresh("magpie");
        assert.deepEqual(
          groupQuotaOverview(parseQuotaSnapshot(fresh).items).windows.flatMap((group) =>
            group.resets.map((resets) => [resets.targetKey, resets.count])),
          [[targetKey, 1]],
        );
        payload = [b];
        if (coldStart) {
          monitor.close();
          monitor = new QuotaMonitor(file, collect, runReset);
        } else {
          await monitor.refresh("magpie");
        }

        const readsBeforeReset = collect.mock.callCount();
        await assert.rejects(
          monitor.useResetCard({ targetKey, cardIndex: 1 }),
          (err: unknown) => err instanceof QuotaResetError && err.code === "not_found" && err.status === 404,
        );
        assert.equal(collect.mock.callCount(), readsBeforeReset + 1);
        assert.equal(runReset.mock.callCount(), 0);
        const snapshot = monitor.snapshot();
        const [cached] = snapshot.entries;
        assert.equal(cached.pin, a.pin);
        assert.equal(cached.stale, true);
        assert.equal(cached.windows[0].remainingPercent, 42);
        assert.equal(cached.resets, undefined);
        assert.deepEqual(groupQuotaOverview(parseQuotaSnapshot(snapshot).items).windows.flatMap((group) => group.resets), []);

        const recoveredTarget = pin ? b.pin : targetKey;
        payload = [{ ...recovered, resets: { count: 0 } }];
        await monitor.refresh("magpie");
        await assert.rejects(
          monitor.useResetCard({ targetKey: recoveredTarget, cardIndex: 1 }),
          (err: unknown) => err instanceof QuotaResetError && err.code === "no_reset_cards" && err.status === 400,
        );
        assert.equal(runReset.mock.callCount(), 0);

        payload = [recovered];
        await monitor.refresh("magpie");
        const result = await monitor.useResetCard({ targetKey: recoveredTarget, cardIndex: 1 });
        assert.equal(result.ok, true);
        assert.deepEqual(runReset.mock.calls.map((call) => call.arguments[0]), [
          ["quota", "reset", "b@example.com", "--card", "1", "--yes"],
        ]);
      });
    }
  }
}

test("missing old windows do not degrade entry and preserve reset cards in snapshot", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tedcub-quota-missing-win-"));
  const file = join(dir, "snapshot.json");
  let step = 0;
  const monitor = new QuotaMonitor(file, async (source) => {
    if (source === "agy") return '{"command":{"data":{"groups":[]}}}';
    step += 1;
    if (step === 1) {
      return JSON.stringify([
        {
          provider: "codex", pin: "codex/abc", user: "owner@example.com",
          windows: [
            { name: "5 hours", used: 88, remaining: 12 },
            { name: "7 days", used: 20, remaining: 80 },
          ],
          resets: { count: 1, until: "2026-12-26T06:28:40Z", each: [{ until: "2026-12-26T06:28:40Z" }] },
        },
      ]);
    }
    return JSON.stringify([
      {
        provider: "codex", pin: "codex/abc", user: "owner@example.com",
        windows: [{ name: "7 days", used: 25, remaining: 75 }],
        resets: { count: 2, until: "2026-12-26T06:28:40Z", each: [{ until: "2026-12-26T06:28:40Z" }, {}] },
      },
    ]);
  });
  try {
    const initial = await monitor.refresh("magpie");
    assert.equal(initial.entries[0].stale, false);
    assert.equal(initial.entries[0].resets?.count, 1);

    const updated = await monitor.refresh("magpie");
    const codex = updated.entries.find((e) => e.id === "codex")!;
    assert.equal(codex.stale, false, "entry should not degrade when old windows are merely absent");
    assert.equal(codex.readError, null);
    assert.equal(codex.resets?.count, 2, "reset cards must survive partial window loss");
    assert.equal(codex.windows.find((w) => w.windowKey === "weekly")?.remainingPercent, 75);
    assert.ok(!codex.windows.find((w) => w.windowKey === "weekly")?.stale);
    const snap = monitor.snapshot();
    assert.equal(snap.entries[0].resets?.count, 2, "snapshot must show reset cards");
  } finally {
    monitor.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("explicit zero reset cards without quota payload returns 400 not 404", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tedcub-quota-zero-cards-"));
  const file = join(dir, "snapshot.json");
  const collect = async (source: "magpie" | "agy") => {
    if (source === "agy") return '{"command":{"data":{"groups":[]}}}';
    return JSON.stringify([
      { provider: "codex", user: "owner@example.com", resets: { count: 0 } },
    ]);
  };
  const runReset = async () => "Reset spent";
  const monitor = new QuotaMonitor(file, collect, runReset);
  try {
    await monitor.refresh("magpie");
    const entry = monitor.snapshot().entries.find((e) => e.id === "codex")!;
    assert.equal(entry.stale, false, "zero-card entry should be valid");
    assert.equal(entry.readError, null);

    await assert.rejects(
      monitor.useResetCard({ targetKey: "codex", cardIndex: 1 }),
      (err: unknown) => err instanceof QuotaResetError && err.code === "no_reset_cards" && err.status === 400,
    );

    const cold = new QuotaMonitor(file, collect, runReset);
    try {
      await assert.rejects(
        cold.useResetCard({ targetKey: "codex", cardIndex: 1 }),
        (err: unknown) => err instanceof QuotaResetError && err.code === "no_reset_cards" && err.status === 400,
      );
    } finally {
      cold.close();
    }
  } finally {
    monitor.close();
    await rm(dir, { recursive: true, force: true });
  }
});
