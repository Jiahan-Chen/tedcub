import assert from "node:assert/strict";
import test from "node:test";
import { api } from "../api";
import { createConnectivityStore } from "./connectivity-store";
import {
  connectivityHint,
  connectivityStatusMeta,
  connectivitySubStatusMeta,
  formatCountryLabel,
  formatLatencyMs,
  formatProbeTooltip,
  formatProviderRegionLabel,
  parseConnectivitySnapshot,
  sanitizeMaskedIp,
} from "./connectivity-view";

test("parseConnectivitySnapshot parses standard 3-provider payload and enforces GPT -> Claude -> Gemini order", () => {
  const snapshot = parseConnectivitySnapshot({
    checkedAt: "2026-12-17T08:00:00.000Z",
    cached: true,
    providers: [
      {
        provider: "google",
        status: "region_blocked",
        countryCode: "hk",
        maskedIp: "198.51.*.*",
        latencyMs: 245,
        api: { status: "blocked", httpStatus: 403, reason: "FAILED_PRECONDITION: User location is not supported" },
        web: { status: "blocked", httpStatus: 302, reason: "redirected to available-regions" },
        hintZh: "当前出口位于 HK，建议切换至新加坡/日本/美国节点。",
        hintEn: "Exit is in HK; switch to SG/JP/US.",
      },
      {
        provider: "anthropic",
        status: "degraded",
        countryCode: "us",
        colo: "sjc",
        maskedIp: "203.0.*.*",
        latencyMs: 312.6,
        api: { status: "ok", httpStatus: 401 },
        web: { status: "challenge", httpStatus: 403, reason: "cf-mitigated: challenge" },
      },
      {
        provider: "openai",
        status: "available",
        countryCode: "SG",
        colo: "SIN",
        maskedIp: "192.0.*.*",
        latencyMs: 142,
        api: { status: "ok", httpStatus: 401, latencyMs: 142 },
        web: { status: "ok", httpStatus: 200, latencyMs: 168 },
      },
    ],
  });

  assert.equal(snapshot.checkedAt, "2026-12-17T08:00:00.000Z");
  assert.equal(snapshot.cached, true);
  assert.deepEqual(
    snapshot.providers.map((p) => p.provider),
    ["openai", "anthropic", "google"],
  );

  const [gpt, claude, gemini] = snapshot.providers;
  assert.equal(gpt.label, "GPT");
  assert.equal(gpt.logoMode, "codex-cli");
  assert.equal(gpt.status, "available");
  assert.equal(gpt.countryCode, "SG");
  assert.equal(gpt.colo, "SIN");
  assert.equal(gpt.maskedIp, "192.0.*.*");
  assert.equal(gpt.latencyMs, 142);
  assert.equal(gpt.api.status, "ok");
  assert.equal(gpt.api.httpStatus, 401);
  assert.equal(gpt.web.status, "ok");

  assert.equal(claude.status, "degraded");
  assert.equal(claude.countryCode, "US");
  assert.equal(claude.colo, "SJC");
  assert.equal(claude.latencyMs, 313);
  assert.equal(claude.web.status, "degraded");

  assert.equal(gemini.status, "region_blocked");
  assert.equal(gemini.countryCode, "HK");
  assert.equal(gemini.api.status, "blocked");
  assert.equal(gemini.web.status, "blocked");
  assert.equal(gemini.hintZh, "当前出口位于 HK，建议切换至新加坡/日本/美国节点。");
});

test("parseConnectivitySnapshot tolerates wrapped envelopes, object maps, nested checks, and Gemini sub-probes", () => {
  const snapshot = parseConnectivitySnapshot({
    ok: true,
    snapshot: {
      updatedAt: "2026-12-17T08:10:00Z",
      services: {
        gpt: {
          status: "available",
          trace: { loc: "JP", colo: "NRT", ip: "203.0.113.42" },
          checks: {
            api: { ok: true, statusCode: 401, durationMs: 95 },
            web: { ok: true, statusCode: 200 },
          },
        },
        claude: {
          checks: {
            api: { status: "timeout", reason: "ETIMEDOUT" },
            web: { status: "unreachable" },
          },
        },
        gemini: {
          status: "available",
          country: "SG",
          checks: {
            api: { status: "ok", httpStatus: 403, reason: "PERMISSION_DENIED (no key)" },
            geminiApp: { status: "ok", httpStatus: 200 },
            aistudio: { status: "degraded", httpStatus: 429 },
          },
        },
      },
    },
  });

  assert.equal(snapshot.checkedAt, "2026-12-17T08:10:00Z");
  assert.equal(snapshot.providers.length, 3);
  // Defense-in-depth masks raw IPv4 if upstream ever emits one.
  assert.equal(snapshot.providers[0].maskedIp, "203.0.*.*");
  assert.equal(snapshot.providers[0].countryCode, "JP");
  assert.equal(snapshot.providers[0].colo, "NRT");
  assert.equal(snapshot.providers[0].latencyMs, 95);

  // Derived overall status when backend omits top-level status.
  assert.equal(snapshot.providers[1].status, "unreachable");

  // Gemini combines geminiApp + aistudio into web sub-check (taking worse severity).
  assert.equal(snapshot.providers[2].api.status, "ok");
  assert.equal(snapshot.providers[2].web.status, "degraded");
});

test("parseConnectivitySnapshot is safe on null, primitive, or empty payloads", () => {
  for (const input of [null, undefined, "bad", 42, {}, { providers: [] }]) {
    const snap = parseConnectivitySnapshot(input);
    assert.deepEqual(snap.providers, []);
    assert.equal(snap.checkedAt, null);
  }
});

test("sanitizeMaskedIp never exposes plaintext IPv4 or IPv6 addresses", () => {
  assert.equal(sanitizeMaskedIp("203.0.*.*"), "203.0.*.*");
  assert.equal(sanitizeMaskedIp("203.0.x.x"), "203.0.x.x");
  assert.equal(sanitizeMaskedIp("203.0.113.42"), "203.0.*.*");
  assert.equal(sanitizeMaskedIp("2001:db8:85a3:0:0:8a2e:370:7334"), "2001:db8:*:*");
  assert.equal(sanitizeMaskedIp("2001:db8::*"), "2001:db8::*");
  assert.equal(sanitizeMaskedIp(""), null);
  assert.equal(sanitizeMaskedIp(null), null);
});

test("formatting and status helpers cover all 4 statuses and bilingual fallbacks", () => {
  assert.equal(formatCountryLabel("SG", true), "SG 新加坡");
  assert.equal(formatCountryLabel("SG", false), "SG · Singapore");
  assert.equal(formatCountryLabel("ZZ", true), "ZZ");
  assert.equal(formatCountryLabel(null, true), null);

  assert.equal(formatProviderRegionLabel({ provider: "openai", status: "available", countryCode: "SG" }, true), "SG 新加坡");
  assert.equal(formatProviderRegionLabel({ provider: "google", status: "available", countryCode: null }, true), "未公布地区");
  assert.equal(formatProviderRegionLabel({ provider: "google", status: "available", countryCode: null }, false), "Region not disclosed");
  assert.equal(formatProviderRegionLabel({ provider: "google", status: "region_blocked", countryCode: null }, true), "未公布地区");
  assert.equal(formatProviderRegionLabel({ provider: "openai", status: "unreachable", countryCode: null }, true), "地区未知");
  assert.equal(formatProviderRegionLabel({ provider: "anthropic", status: "degraded", countryCode: null }, false), "Unknown region");

  assert.equal(formatLatencyMs(128.4), "128 ms");
  assert.equal(formatLatencyMs(0), "0 ms");
  assert.equal(formatLatencyMs(null), "--");
  assert.equal(formatLatencyMs(-5), "--");

  assert.equal(connectivityStatusMeta("available", true).label, "可用");
  assert.equal(connectivityStatusMeta("degraded", true).label, "部分受限");
  assert.equal(connectivityStatusMeta("region_blocked", true).label, "地区封锁");
  assert.equal(connectivityStatusMeta("unreachable", true).label, "网络不通");
  assert.equal(connectivityStatusMeta("region_blocked", false).label, "Region blocked");

  assert.equal(connectivitySubStatusMeta("ok", true).label, "正常");
  assert.equal(connectivitySubStatusMeta("blocked", false).label, "Blocked");

  const tooltip = formatProbeTooltip(
    "API",
    { status: "ok", httpStatus: 401, latencyMs: 120, reason: "invalid_request_error" },
    true,
  );
  assert.equal(tooltip, "API: 正常 · HTTP 401 · 120 ms · invalid_request_error");

  const snap = parseConnectivitySnapshot({
    providers: [
      { provider: "openai", status: "available" },
      { provider: "anthropic", status: "degraded" },
      { provider: "google", status: "region_blocked", countryCode: "HK" },
    ],
  });
  assert.equal(connectivityHint(snap.providers[0], true), null);
  assert.match(connectivityHint(snap.providers[1], true) ?? "", /风控|节点/);
  assert.match(connectivityHint(snap.providers[2], true) ?? "", /HK/);
  assert.match(connectivityHint(snap.providers[2], false) ?? "", /HK/);
});

test("createConnectivityStore handles initial load, single-flight dedupe, cooldown, error recovery, and 404", async () => {
  let getCalls = 0;
  let refreshCalls = 0;
  let resolveGet: ((v: unknown) => void) | null = null;

  const samplePayload = {
    checkedAt: "2026-12-17T08:15:00Z",
    providers: [
      { provider: "openai", status: "available", countryCode: "SG", latencyMs: 120 },
      { provider: "anthropic", status: "available", countryCode: "JP", latencyMs: 150 },
      { provider: "google", status: "available", countryCode: "US", latencyMs: 180 },
    ],
  };

  let refreshBehavior: () => Promise<{ payload: unknown; cooldown: boolean; retryAfterMs: number | null }> = async () => ({
    payload: samplePayload,
    cooldown: false,
    retryAfterMs: null,
  });

  const store = createConnectivityStore({
    getConnectivity: () => {
      getCalls += 1;
      return new Promise((resolve) => {
        resolveGet = resolve;
      });
    },
    refreshConnectivity: () => {
      refreshCalls += 1;
      return refreshBehavior();
    },
  });

  // Concurrent loadConnectivity calls coalesce into one request (single-flight).
  const p1 = store.loadConnectivity();
  const p2 = store.loadConnectivity();
  assert.equal(store.getSnapshot().loading, true);
  assert.equal(getCalls, 1);
  resolveGet!(samplePayload);
  await Promise.all([p1, p2]);

  assert.equal(store.getSnapshot().loading, false);
  assert.equal(store.getSnapshot().error, null);
  assert.equal(store.getSnapshot().snapshot?.providers.length, 3);

  // Cooldown 429 response keeps existing snapshot, sets cooldownRemainingMs, and clears error.
  refreshBehavior = async () => ({
    payload: { error: "Cooldown active" },
    cooldown: true,
    retryAfterMs: 3600,
  });
  await store.refreshConnectivity();
  assert.equal(refreshCalls, 1);
  assert.equal(store.getSnapshot().error, null);
  assert.equal(store.getSnapshot().cooldownRemainingMs, 3600);
  assert.equal(store.getSnapshot().snapshot?.providers.length, 3);

  store.dismissCooldown();
  assert.equal(store.getSnapshot().cooldownRemainingMs, null);

  // Refresh error keeps last good snapshot and records concise error.
  refreshBehavior = async () => {
    throw new Error("Upstream timeout\nstack line 2");
  };
  await store.refreshConnectivity();
  assert.equal(store.getSnapshot().error, "Upstream timeout");
  assert.equal(store.getSnapshot().unavailable, false);
  assert.equal(store.getSnapshot().snapshot?.providers.length, 3);

  // 404 marks endpoint unavailable.
  refreshBehavior = async () => {
    throw new Error("HTTP 404 Not Found");
  };
  await store.refreshConnectivity();
  assert.equal(store.getSnapshot().unavailable, true);
});

async function withMockFetch<T>(
  handler: (input: string | URL | Request, init?: RequestInit) => Promise<Response> | Response,
  fn: () => Promise<T>,
): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => handler(input, init)) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const HEALTHY_SNAPSHOT_JSON = JSON.stringify({
  checkedAt: "2026-12-17T08:30:00.000Z",
  providers: [
    { provider: "openai", status: "available", countryCode: "SG", latencyMs: 110 },
    { provider: "anthropic", status: "available", countryCode: "JP", latencyMs: 140 },
    { provider: "google", status: "available", countryCode: "US", latencyMs: 175 },
  ],
});

const UPDATED_SNAPSHOT_JSON = JSON.stringify({
  checkedAt: "2026-12-17T08:35:00.000Z",
  providers: [
    { provider: "openai", status: "available", countryCode: "JP", latencyMs: 98 },
    { provider: "anthropic", status: "degraded", countryCode: "US", latencyMs: 260 },
    { provider: "google", status: "available", countryCode: "SG", latencyMs: 152 },
  ],
});

test("real api + store: initial GET 502 HTML enters retryable error (not unavailable) and recovers on next GET", async () => {
  let attempt = 0;
  await withMockFetch(
    () => {
      attempt += 1;
      if (attempt === 1) {
        return new Response("<html><body><h1>502 Bad Gateway</h1></body></html>", {
          status: 502,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      return new Response(HEALTHY_SNAPSHOT_JSON, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    async () => {
      const store = createConnectivityStore({
        getConnectivity: () => api.getConnectivity(),
        refreshConnectivity: () => api.refreshConnectivity(),
      });

      await store.loadConnectivity();
      assert.equal(store.getSnapshot().unavailable, false);
      assert.equal(store.getSnapshot().snapshot, null);
      assert.equal(store.getSnapshot().error, "HTTP 502");

      await store.loadConnectivity();
      assert.equal(store.getSnapshot().unavailable, false);
      assert.equal(store.getSnapshot().error, null);
      assert.equal(store.getSnapshot().snapshot?.providers.length, 3);
      assert.equal(store.getSnapshot().snapshot?.providers[0].countryCode, "SG");
    },
  );
});

test("real api + store: POST 502 HTML with existing snapshot keeps old cards, stays retryable, and recovers on retry", async () => {
  let postAttempt = 0;
  await withMockFetch(
    (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/connectivity" && (!init?.method || init.method === "GET")) {
        return new Response(HEALTHY_SNAPSHOT_JSON, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      postAttempt += 1;
      if (postAttempt === 1) {
        return new Response("<!doctype html><html><body>502 Bad Gateway</body></html>", {
          status: 502,
          headers: { "content-type": "text/html" },
        });
      }
      return new Response(UPDATED_SNAPSHOT_JSON, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    async () => {
      const store = createConnectivityStore({
        getConnectivity: () => api.getConnectivity(),
        refreshConnectivity: () => api.refreshConnectivity(),
      });

      await store.loadConnectivity();
      assert.equal(store.getSnapshot().snapshot?.providers[0].countryCode, "SG");

      await store.refreshConnectivity();
      assert.equal(store.getSnapshot().unavailable, false);
      assert.equal(store.getSnapshot().error, "HTTP 502");
      assert.equal(store.getSnapshot().snapshot?.providers.length, 3);
      assert.equal(store.getSnapshot().snapshot?.providers[0].countryCode, "SG");

      await store.refreshConnectivity();
      assert.equal(store.getSnapshot().unavailable, false);
      assert.equal(store.getSnapshot().error, null);
      assert.equal(store.getSnapshot().snapshot?.providers[0].countryCode, "JP");
      assert.equal(store.getSnapshot().snapshot?.providers[1].status, "degraded");
    },
  );
});

test("real api + store: genuine 404 and 200 SPA HTML fallback mark unavailable, while 503/malformed JSON stay retryable", async () => {
  // 1) Real HTTP 404 (HTML)
  await withMockFetch(
    () =>
      new Response("<html><body>404 Not Found</body></html>", {
        status: 404,
        headers: { "content-type": "text/html" },
      }),
    async () => {
      const store = createConnectivityStore({
        getConnectivity: () => api.getConnectivity(),
        refreshConnectivity: () => api.refreshConnectivity(),
      });
      await store.loadConnectivity();
      assert.equal(store.getSnapshot().unavailable, true);
    },
  );

  // 2) Real HTTP 404 (JSON)
  await withMockFetch(
    () =>
      new Response(JSON.stringify({ error: "Not found" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      }),
    async () => {
      const store = createConnectivityStore({
        getConnectivity: () => api.getConnectivity(),
        refreshConnectivity: () => api.refreshConnectivity(),
      });
      await store.loadConnectivity();
      assert.equal(store.getSnapshot().unavailable, true);
    },
  );

  // 3) Old server SPA fallback (HTTP 200 HTML)
  await withMockFetch(
    () =>
      new Response("<!doctype html><html><body><div id=\"root\"></div></body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
    async () => {
      const store = createConnectivityStore({
        getConnectivity: () => api.getConnectivity(),
        refreshConnectivity: () => api.refreshConnectivity(),
      });
      await store.loadConnectivity();
      assert.equal(store.getSnapshot().unavailable, true);
    },
  );

  // 4) Non-HTML malformed JSON on HTTP 200 stays retryable (unavailable === false)
  await withMockFetch(
    () =>
      new Response("{\"providers\": [", {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    async () => {
      const store = createConnectivityStore({
        getConnectivity: () => api.getConnectivity(),
        refreshConnectivity: () => api.refreshConnectivity(),
      });
      await store.loadConnectivity();
      assert.equal(store.getSnapshot().unavailable, false);
      assert.match(store.getSnapshot().error ?? "", /Invalid JSON/i);
    },
  );
});
