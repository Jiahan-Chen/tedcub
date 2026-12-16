import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMagpieQuotas, parseAgyQuotas, QuotaMonitor } from "./quota-monitor.js";

const magpie = '12:00 [info] read quota\n[{"provider":"codex","windows":[{"name":"7 days","used":29,"remaining":71}],"apiKey":"SECRET"}]';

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
