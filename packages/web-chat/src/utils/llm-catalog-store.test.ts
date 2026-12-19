import assert from "node:assert/strict";
import test from "node:test";
import { api } from "../api";
import {
  getLlmCatalogSnapshot,
  loadLlmCatalog,
  resetLlmCatalogStoreForTest,
  useLlmCatalog,
  type LlmCatalogState,
} from "./llm-catalog-store";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeCatalogPayload(modelId: string, displayName: string, stale = false) {
  return {
    modules: [
      {
        mode: "gemini-cli",
        defaultModel: modelId,
        source: "live",
        stale,
        models: [
          {
            id: modelId,
            displayName,
            rawModelId: `${modelId}-medium`,
            supportsReasoning: true,
            effortLevels: ["low", "medium", "high", "xhigh"],
            defaultEffort: "medium",
            effortModelMap: {
              low: `${modelId}-low`,
              medium: `${modelId}-medium`,
              high: `${modelId}-high`,
              xhigh: `${modelId}-xhigh`,
            },
            providerGroup: "agy-gemini",
          },
        ],
      },
    ],
  };
}

/**
 * Strict fetch mock for GET /api/llm/catalog:
 * - Validates HTTP method === "GET"
 * - Validates pathname === "/api/llm/catalog"
 * - Rejects unknown query keys (e.g. offset/cursor/foo) and invalid refresh values with 400
 */
function createStrictCatalogFetch(
  handler: (req: { url: string; refresh: boolean; seq: number }) => Promise<Response>,
) {
  const calls: Array<{ url: string; method: string; refresh: boolean }> = [];
  let seq = 0;

  const mockFetch: typeof fetch = async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || "GET").toUpperCase();
    const parsed = new URL(rawUrl, "http://127.0.0.1:3789");

    if (method !== "GET") {
      return makeJsonResponse({ error: `Method ${method} not allowed` }, 405);
    }
    if (parsed.pathname !== "/api/llm/catalog") {
      return makeJsonResponse({ error: `Unexpected path: ${parsed.pathname}` }, 404);
    }

    const allowedKeys = new Set(["refresh"]);
    for (const [k, v] of parsed.searchParams.entries()) {
      if (!allowedKeys.has(k)) {
        return makeJsonResponse({ error: `Unknown query parameter: ${k}` }, 400);
      }
      if (k === "refresh" && v !== "1") {
        return makeJsonResponse({ error: `Invalid refresh parameter value: ${v}` }, 400);
      }
    }

    const refresh = parsed.searchParams.get("refresh") === "1";
    calls.push({ url: rawUrl, method, refresh });
    seq += 1;
    return handler({ url: rawUrl, refresh, seq });
  };

  return { mockFetch, calls };
}

test("strict catalog mock rejects unknown query params and accepts valid refresh=1", async () => {
  const { mockFetch } = createStrictCatalogFetch(async ({ refresh }) =>
    makeJsonResponse(makeCatalogPayload(refresh ? "gemini-helium" : "gemini-4-neon", "Gemini")),
  );

  const okRes = await mockFetch("/api/llm/catalog?refresh=1");
  assert.equal(okRes.status, 200);

  const badOffset = await mockFetch("/api/llm/catalog?offset=10");
  assert.equal(badOffset.status, 400);

  const badCursor = await mockFetch("/api/llm/catalog?cursor=abc");
  assert.equal(badCursor.status, 400);

  const badRefreshValue = await mockFetch("/api/llm/catalog?refresh=true");
  assert.equal(badRefreshValue.status, 400);

  const badMethod = await mockFetch("/api/llm/catalog", { method: "POST" });
  assert.equal(badMethod.status, 405);
});

test("loadLlmCatalog caches normal requests within TTL and bypasses cache on force=true", async () => {
  resetLlmCatalogStoreForTest();
  const prevFetch = globalThis.fetch;
  const { mockFetch, calls } = createStrictCatalogFetch(async ({ refresh }) =>
    makeJsonResponse(
      refresh
        ? makeCatalogPayload("gemini-helium", "Gemini Helium")
        : makeCatalogPayload("gemini-4-neon", "Gemini Neon"),
    ),
  );
  globalThis.fetch = mockFetch;

  try {
    await loadLlmCatalog(false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "/api/llm/catalog");
    assert.equal(calls[0].refresh, false);

    // Second normal load within 5-minute TTL hits cache without network call
    await loadLlmCatalog(false);
    assert.equal(calls.length, 1);

    // Force refresh bypasses TTL and requests ?refresh=1
    await loadLlmCatalog(true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, "/api/llm/catalog?refresh=1");
    assert.equal(calls[1].refresh, true);

    // Verify parsed catalog through api + store without relying on private internals
    const rawCheck = await api.getLlmCatalog({ refresh: true });
    assert.ok(rawCheck);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].url, "/api/llm/catalog?refresh=1");
  } finally {
    globalThis.fetch = prevFetch;
    resetLlmCatalogStoreForTest();
  }
});

test("force refresh queued behind in-flight normal request runs follow-up ?refresh=1 and coalesces duplicate force calls", async () => {
  resetLlmCatalogStoreForTest();
  const prevFetch = globalThis.fetch;
  const normalDeferred = createDeferred<Response>();
  const forceDeferred = createDeferred<Response>();

  const { mockFetch, calls } = createStrictCatalogFetch(async ({ refresh }) => {
    if (!refresh) return normalDeferred.promise;
    return forceDeferred.promise;
  });
  globalThis.fetch = mockFetch;

  try {
    const pNormal = loadLlmCatalog(false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "/api/llm/catalog");

    // While normal request is in flight, two force refreshes arrive
    const pForce1 = loadLlmCatalog(true);
    const pForce2 = loadLlmCatalog(true);
    assert.equal(pForce1, pForce2, "concurrent force refreshes must coalesce");

    // An ordinary load while force is queued reuses the force promise
    const pNormalDuringForce = loadLlmCatalog(false);
    assert.equal(pNormalDuringForce, pForce1);

    // Normal request has not finished yet, so ?refresh=1 has not fired yet
    assert.equal(calls.length, 1);

    // Resolve the normal request with stale data
    normalDeferred.resolve(makeJsonResponse(makeCatalogPayload("gemini-4-neon", "Gemini Neon", true)));
    await pNormal;

    // Wait one microtask for queued follow-up force refresh to dispatch
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(calls.length, 2, "must execute follow-up ?refresh=1 after normal request settles");
    assert.equal(calls[1].url, "/api/llm/catalog?refresh=1");
    assert.equal(calls[1].refresh, true);
    assert.equal(
      getLlmCatalogSnapshot().loading,
      true,
      "loading must stay true continuously until queued force refresh completes",
    );

    // Resolve follow-up force refresh with fresh Gemini Helium
    forceDeferred.resolve(makeJsonResponse(makeCatalogPayload("gemini-helium", "Gemini Helium", false)));
    await Promise.all([pForce1, pForce2, pNormalDuringForce]);

    // Still only 2 requests total (1 normal + 1 coalesced force) and final snapshot is fresh Helium
    assert.equal(calls.length, 2);
    const snap = getLlmCatalogSnapshot();
    assert.equal(snap.loading, false);
    assert.equal(snap.error, null);
    assert.equal(snap.catalog?.providers[0]?.models[0]?.id, "gemini-helium");
    assert.equal(snap.catalog?.providers[0]?.stale, false);
  } finally {
    globalThis.fetch = prevFetch;
    resetLlmCatalogStoreForTest();
  }
});

test("failed load does not poison TTL and failed refresh preserves previous catalog for immediate retry", async () => {
  resetLlmCatalogStoreForTest();
  const prevFetch = globalThis.fetch;

  let mode: "fail-initial" | "ok-initial" | "fail-refresh" | "ok-refresh" = "fail-initial";
  const { mockFetch, calls } = createStrictCatalogFetch(async ({ refresh }) => {
    if (mode === "fail-initial") {
      return makeJsonResponse({ error: "Backend temporarily unavailable" }, 503);
    }
    if (mode === "ok-initial") {
      return makeJsonResponse(makeCatalogPayload("gemini-4-neon", "Gemini Neon"));
    }
    if (mode === "fail-refresh") {
      assert.equal(refresh, true);
      return makeJsonResponse({ error: "Discovery failed" }, 500);
    }
    assert.equal(refresh, true);
    return makeJsonResponse(makeCatalogPayload("gemini-helium", "Gemini Helium"));
  });
  globalThis.fetch = mockFetch;

  // Verify hook type export stays intact
  const hookRef: (enabled?: boolean) => LlmCatalogState = useLlmCatalog;
  assert.equal(typeof hookRef, "function");

  try {
    // 1. Initial normal request fails -> loadedAt must NOT be set, so next normal load retries immediately
    await loadLlmCatalog(false);
    assert.equal(calls.length, 1);
    assert.equal(getLlmCatalogSnapshot().catalog, null);
    assert.match(getLlmCatalogSnapshot().error || "", /Backend temporarily unavailable/);

    mode = "ok-initial";
    await loadLlmCatalog(false);
    assert.equal(calls.length, 2, "failed initial load must not set 5-minute TTL");
    assert.equal(getLlmCatalogSnapshot().error, null);
    assert.equal(getLlmCatalogSnapshot().catalog?.providers[0]?.models[0]?.id, "gemini-4-neon");

    // 2. Force refresh fails -> preserves previous catalog and allows immediate retry
    mode = "fail-refresh";
    await loadLlmCatalog(true);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].url, "/api/llm/catalog?refresh=1");
    assert.equal(
      getLlmCatalogSnapshot().catalog?.providers[0]?.models[0]?.id,
      "gemini-4-neon",
      "failed refresh must preserve previous catalog",
    );
    assert.match(getLlmCatalogSnapshot().error || "", /Discovery failed/);

    mode = "ok-refresh";
    await loadLlmCatalog(true);
    assert.equal(calls.length, 4);
    assert.equal(calls[3].url, "/api/llm/catalog?refresh=1");
    assert.equal(getLlmCatalogSnapshot().error, null);
    assert.equal(getLlmCatalogSnapshot().catalog?.providers[0]?.models[0]?.id, "gemini-helium");
  } finally {
    globalThis.fetch = prevFetch;
    resetLlmCatalogStoreForTest();
  }
});
