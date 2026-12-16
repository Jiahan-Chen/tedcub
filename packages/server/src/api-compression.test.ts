import assert from "node:assert/strict";
import test from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { apiCompression } from "./api-compression.js";
import { StaticCompressionCache } from "./static-compression.js";

function createApp() {
  const app = new Hono();
  app.use("/api/*", apiCompression);
  app.use("/api/*", cors({ origin: (origin) => origin, credentials: true }));
  return app;
}

const payload = { text: "会话".repeat(512) };

test("API negotiates quality, explicit exclusions and wildcard, preserving CORS and body bytes", async () => {
  const app = createApp();
  const raw = Buffer.from(JSON.stringify(payload));
  app.get("/api/data", (c) => {
    c.header("Content-Length", String(raw.length));
    c.header("Cache-Control", "no-store");
    return c.json(payload, 201);
  });
  for (const [accept, expected] of [
    ["", null],
    ["gzip;q=0", null],
    ["br;q=invalid, gzip;q=1.2", null],
    ["identity;q=1, gzip;q=0.3", null],
    ["br;q=0, gzip;q=0, *;q=1", null],
    ["deflate", null],
    ["gzip", "gzip"],
    ["br", "br"],
    ["gzip, br", "br"],
    ["br;q=0, *;q=1", "gzip"],
    ["gzip;q=0, BR;Q=0.8", "br"],
    ["br;q=0.2, gzip;q=0.9", "gzip"],
  ] as const) {
    const res = await app.request("/api/data", {
      headers: { Origin: "http://localhost", ...(accept && { "Accept-Encoding": accept }) },
    });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get("Cache-Control"), "no-store");
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), "http://localhost");
    assert.deepEqual(res.headers.get("Vary")?.toLowerCase().split(/,\s*/).sort(), ["accept-encoding", "origin"]);
    assert.equal(res.headers.get("Content-Encoding"), expected, accept);
    const bytes = Buffer.from(await res.arrayBuffer());
    const length = res.headers.get("Content-Length");
    if (length !== null) assert.equal(Number(length), bytes.length);
    if (expected) assert.ok(bytes.length < raw.length);
    assert.deepEqual(expected === "br" ? brotliDecompressSync(bytes) : expected ? gunzipSync(bytes) : bytes, raw);
  }
});

test("static assets still respect explicit opt-outs on cache hits", () => {
  const cache = new StaticCompressionCache();
  const content = Buffer.from(payload.text);
  const request = (acceptEncoding: string) =>
    cache.compress({ cacheKey: "index", ext: ".html", content, acceptEncoding });
  assert.equal(request("br, gzip").encoding, "br");
  assert.equal(request("br;q=0, gzip").encoding, "gzip");
  assert.equal(request("br;q=0, gzip;q=0").body, content);
  assert.deepEqual(brotliDecompressSync(request("br").body), content);
});

test("threshold is inclusive in UTF-8 bytes, even without Content-Length", async () => {
  const app = createApp();
  const below = "中".repeat(341);
  app.get("/api/below", (c) => c.text(below));
  app.get("/api/exact", (c) => c.text(below + "!"));
  app.get("/api/html", (c) => c.html("<p>" + below + "</p>"));
  app.get("/api/md", (c) => c.body(below + "!", 200, { "Content-Type": "text/markdown; charset=utf-8" }));
  app.get("/api/json", (c) => c.json(payload));
  app.get("/static", (c) => c.text(below + "!"));
  for (const path of ["/api/below", "/static", "/api/exact", "/api/html", "/api/md", "/api/json"]) {
    const res = await app.request(path, { headers: { "Accept-Encoding": "gzip" } });
    if (path === "/api/below" || path === "/static") {
      assert.equal(res.headers.get("Content-Encoding"), null);
      assert.equal(await res.text(), path === "/static" ? below + "!" : below);
    } else {
      assert.equal(res.headers.get("Content-Encoding"), "gzip", path);
      assert.ok(gunzipSync(Buffer.from(await res.arrayBuffer())).length >= 1024);
    }
  }
});

test("HEAD, empty, partial, encoded, download, no-transform and binary responses pass through", async () => {
  const app = createApp();
  app.get("/api/head", (c) => c.json(payload));
  app.get("/api/empty", (c) => c.body(null, 204));
  app.get("/api/cached", (c) => c.body(null, 304));
  app.get("/api/part", (c) => c.text(payload.text, 206));
  app.get("/api/encoded", (c) => c.text(payload.text, 200, { "Content-Encoding": "deflate" }));
  app.get("/api/export", (c) => c.json(payload, 200, { "Content-Disposition": "attachment; filename=a.json" }));
  app.get("/api/media", (c) => c.body(Buffer.alloc(4096), 200, { "Content-Type": "video/mp4" }));
  app.get("/api/raw", (c) => c.text(payload.text, 200, { "Accept-Ranges": "bytes" }));
  app.get("/api/protected", (c) => c.text(payload.text, 200, { "Cache-Control": "private, no-transform" }));
  app.get("/api/sse", (c) => c.body(payload.text, 200, { "Content-Type": "text/event-stream; charset=UTF-8" }));
  app.get("/api/stream", (c) => c.text(payload.text, 200, { "X-Accel-Buffering": "no" }));
  for (const path of ["head", "empty", "cached", "part", "encoded", "export", "media", "raw", "protected", "sse", "stream"]) {
    const res = await app.request("/api/" + path, {
      method: path === "head" ? "HEAD" : "GET",
      headers: { "Accept-Encoding": "br, gzip" },
    });
    const expectedStatus: Record<string, number> = { empty: 204, cached: 304, part: 206 };
    assert.equal(res.status, expectedStatus[path] ?? 200);
    assert.match(res.headers.get("Vary") ?? "", /(?:^|,\s*)Accept-Encoding(?:,|$)/i, path);
    assert.equal(res.headers.get("Content-Encoding"), path === "encoded" ? "deflate" : null, path);
    if (["head", "empty", "cached"].includes(path)) assert.equal(res.body, null);
    else if (path === "media") assert.deepEqual(Buffer.from(await res.arrayBuffer()), Buffer.alloc(4096));
    else assert.equal(await res.text(), path === "export" ? JSON.stringify(payload) : payload.text);
  }
});

test("CORS preflight and conditional responses preserve Vary tokens", async () => {
  const app = createApp();
  app.get("/api/data", (c) => c.body(null, 304, { Vary: "Accept-Language" }));
  const cached = await app.request("/api/data");
  assert.equal(cached.status, 304);
  assert.deepEqual(cached.headers.get("Vary")?.toLowerCase().split(/,\s*/).sort(),
    ["accept-encoding", "accept-language", "origin"]);

  const preflight = await app.request("/api/data", {
    method: "OPTIONS",
    headers: { Origin: "http://localhost", "Access-Control-Request-Method": "GET" },
  });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("Vary") ?? "", /(?:^|,\s*)Accept-Encoding(?:,|$)/i);
  assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), "http://localhost");
});

test("concurrent requests keep separate encodings, Vary tokens and abort state", async () => {
  const app = createApp();
  app.get("/api/data", async (c) => {
    await Promise.resolve();
    return c.json(payload, 200, { Vary: "Accept-Language, accept-encoding" });
  });
  const request = (encoding: string, signal?: AbortSignal) =>
    app.request("/api/data", { signal, headers: { "Accept-Encoding": encoding } });
  const results = await Promise.all([
    request("br"), request("gzip"), request("br", AbortSignal.abort()), request("gzip;q=0"),
  ]);
  assert.deepEqual(results.map((res) => res.headers.get("Content-Encoding")), ["br", "gzip", null, null]);
  for (const res of results) {
    assert.equal(res.headers.get("Vary")?.toLowerCase(), "accept-language, accept-encoding, origin");
    await res.body?.cancel();
  }
});

test("open SSE delivers the first event before close and propagates disconnect", { timeout: 2000 }, async () => {
  const app = createApp();
  let disconnected!: () => void;
  const aborted = new Promise<void>((resolve) => { disconnected = resolve; });
  app.get("/api/rooms/turn-events", (c) => streamSSE(c, async (stream) => {
    stream.onAbort(disconnected);
    await stream.writeSSE({ event: "ready", data: "connected" });
    await aborted;
  }));
  const res = await app.request("/api/rooms/turn-events", { headers: { "Accept-Encoding": "gzip" } });
  assert.equal(res.headers.get("Content-Encoding"), null);
  const reader = res.body!.getReader();
  try {
    assert.match(new TextDecoder().decode((await reader.read()).value), /event: ready\ndata: connected/);
  } finally {
    await reader.cancel();
  }
  await aborted;
});

test("unmarked text streams and SSE with a charset are never read by compression", { timeout: 2000 }, async () => {
  for (const type of ["text/plain", "text/event-stream; charset=utf-8"]) {
    const app = createApp();
    let pulls = 0;
    const stream = new ReadableStream({ pull() { pulls++; } }, { highWaterMark: 0 });
    app.get("/api/events", (c) => c.body(stream, 200, { "Content-Type": type }));
    const res = await app.request("/api/events", { headers: { "Accept-Encoding": "br" } });
    assert.equal(res.headers.get("Content-Encoding"), null);
    assert.equal(pulls, 0);
    await res.body!.cancel();
  }
});
