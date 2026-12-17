import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { ConnectivityMonitor, ConnectivityProbeError, maskConnectivityIp } from "./connectivity-monitor.js";
import { createConnectivityRoutes } from "./connectivity-routes.js";

const GPT_API = "https://api.openai.com/v1/models";
const CLAUDE_API = "https://api.anthropic.com/v1/models";
const GEMINI_API = "https://generativelanguage.googleapis.com/v1beta/models";
const GPT_WEB = "https://chatgpt.com/";
const CLAUDE_WEB = "https://claude.ai/login";
const CLAUDE_ROBOTS = "https://claude.ai/robots.txt";
const GEMINI_WEB = "https://gemini.google.com/app";
const STUDIO_WEB = "https://aistudio.google.com/";

const http = (status: number, body = "", headers: Record<string, string> = {}) => ({ status, body, headers });
const trace = (region: string, ip: string, colo: string) => http(200, `fl=123\nip=${ip}\nloc=${region}\ncolo=${colo}\n`);
const errorBody = (error: object) => JSON.stringify({ error });

const responses = {
  [GPT_API]: http(401, errorBody({ type: "invalid_request_error", message: "Missing bearer authentication" })),
  [CLAUDE_API]: http(401, errorBody({ type: "authentication_error" })),
  [GEMINI_API]: http(403, errorBody({ status: "PERMISSION_DENIED", message: "API key required" })),
  [GPT_WEB]: http(200),
  [CLAUDE_WEB]: http(302, "", { location: "/login?next=%2Fnew" }),
  [CLAUDE_ROBOTS]: http(200, "User-Agent: *\nAllow: /login\n", { "content-type": "text/plain" }),
  [GEMINI_WEB]: http(302, "", { location: "https://accounts.google.com/ServiceLogin" }),
  [STUDIO_WEB]: http(200),
  "https://chatgpt.com/cdn-cgi/trace": trace("SG", "203.0.113.19", "SIN"),
  "https://claude.ai/cdn-cgi/trace": trace("JP", "2001:db8:fedc::123", "NRT"),
};

function stub(overrides: Record<string, ReturnType<typeof http>> = {}) {
  const fixtures: Record<string, ReturnType<typeof http>> = { ...responses, ...overrides };
  return async (url: string) => {
    assert.ok(fixtures[url], `Unexpected probe: ${url}`);
    return fixtures[url];
  };
}

test("reports independent provider egress and marks Gemini available without an official region trace", async () => {
  const snapshot = await new ConnectivityMonitor(stub()).get();
  assert.deepEqual(snapshot.providers.map(({ provider, status, countryCode, colo, maskedIp, api, web, hintZh, hintEn }) =>
    [provider, status, countryCode, colo, maskedIp, api.httpStatus, api.reason, web.reason, hintZh, hintEn]), [
    ["openai", "available", "SG", "SIN", "203.0.*.*", 401, "auth_required", "ok", null, null],
    ["anthropic", "available", "JP", "NRT", "2001:*:*:*", 401, "auth_required", "redirect", null, null],
    ["google", "available", null, null, null, 403, "auth_required", "redirect", null, null],
  ]);
  assert.doesNotMatch(JSON.stringify(snapshot), /203\.0\.113\.19|2001:db8:fedc::123/);
});

test("does not promote generic 401, 403, proxy HTML, or unknown redirects to available", async () => {
  const { providers } = await new ConnectivityMonitor(stub({
    [GPT_API]: http(401, "proxy authentication required"),
    [CLAUDE_API]: http(200, "<html>Sign in to the proxy</html>"),
    [GEMINI_API]: http(403, errorBody({ status: "FAILED_PRECONDITION", message: "Account setup is incomplete" })),
    [STUDIO_WEB]: http(302, "", { location: "http://192.0.2.81/login" }),
  })).get();
  assert.deepEqual(providers.map(entry => [entry.status, entry.api.reason]), [
    ["degraded", "unexpected_http"], ["degraded", "unexpected_http"], ["degraded", "unexpected_http"],
  ]);
  assert.equal(providers[2].web.reason, "unexpected_redirect");
  assert.doesNotMatch(JSON.stringify(providers), /192\.0\.2\.81/);
});

test("distinguishes provider region errors from normal API authentication", async () => {
  const { providers } = await new ConnectivityMonitor(stub({
    [GPT_API]: http(403, errorBody({ code: "unsupported_country_region_territory" })),
    [CLAUDE_API]: http(403, errorBody({ message: "Service is not available in your region" })),
    [GEMINI_API]: http(400, errorBody({ status: "FAILED_PRECONDITION", message: "User location is not supported for the API use" })),
  })).get();
  assert.deepEqual(providers.map(entry => [entry.status, entry.api.reason]), [
    ["region_blocked", "region_blocked"], ["region_blocked", "region_blocked"], ["region_blocked", "region_blocked"],
  ]);
});

test("applies Cloudflare challenge and error 1020 ahead of region heuristics", async () => {
  const { providers: [gpt, claude] } = await new ConnectivityMonitor(stub({
    [GPT_WEB]: http(403, "Your country is not supported", { "cf-mitigated": "challenge" }),
    [CLAUDE_WEB]: http(403, "<title>Error 1020: Access denied</title>", { "cf-mitigated": "challenge" }),
    "https://chatgpt.com/cdn-cgi/trace": trace("HK", "203.0.113.19", "HKG"),
  })).get();
  assert.deepEqual([gpt.status, gpt.web.reason, claude.status, claude.web.reason],
    ["degraded", "cf_challenge", "degraded", "cf_access_denied"]);
});

test("verifies Claude JS challenge via same-origin robots.txt and trace, while blocking restricted regions, 1020, and HTML proxies", async () => {
  const ok = await new ConnectivityMonitor(stub({
    [CLAUDE_WEB]: http(403, "<title>Just a moment...</title>", { "cf-mitigated": "challenge" }),
    "https://claude.ai/cdn-cgi/trace": trace("SG", "2001:db8:fedc::123", "SIN"),
  })).get();
  assert.deepEqual(
    [ok.providers[1].status, ok.providers[1].web.status, ok.providers[1].web.reason, ok.providers[1].web.httpStatus, ok.providers[1].hintZh],
    ["available", "available", "ok", 200, null],
  );

  const restrictedTrace = await new ConnectivityMonitor(stub({
    [CLAUDE_WEB]: http(403, "<title>Just a moment...</title>", { "cf-mitigated": "challenge" }),
    "https://claude.ai/cdn-cgi/trace": trace("HK", "2001:db8:fedc::123", "HKG"),
  })).get();
  assert.deepEqual([restrictedTrace.providers[1].status, restrictedTrace.providers[1].web.reason], ["degraded", "cf_challenge"]);

  const missingTrace = await new ConnectivityMonitor(stub({
    [CLAUDE_WEB]: http(403, "<title>Just a moment...</title>", { "cf-mitigated": "challenge" }),
    "https://claude.ai/cdn-cgi/trace": http(503),
  })).get();
  assert.deepEqual([missingTrace.providers[1].status, missingTrace.providers[1].web.reason], ["degraded", "cf_challenge"]);

  const fallback1020 = await new ConnectivityMonitor(stub({
    [CLAUDE_WEB]: http(403, "<title>Just a moment...</title>", { "cf-mitigated": "challenge" }),
    [CLAUDE_ROBOTS]: http(403, "<title>Error 1020: Access denied</title>"),
  })).get();
  assert.deepEqual([fallback1020.providers[1].status, fallback1020.providers[1].web.reason], ["degraded", "cf_access_denied"]);

  const fallbackRegion = await new ConnectivityMonitor(stub({
    [CLAUDE_WEB]: http(403, "<title>Just a moment...</title>", { "cf-mitigated": "challenge" }),
    [CLAUDE_ROBOTS]: http(302, "", { location: "/unavailable" }),
  })).get();
  assert.deepEqual([fallbackRegion.providers[1].status, fallbackRegion.providers[1].web.reason], ["region_blocked", "region_blocked"]);

  const fallbackHtmlProxy = await new ConnectivityMonitor(stub({
    [CLAUDE_WEB]: http(403, "<title>Just a moment...</title>", { "cf-mitigated": "challenge" }),
    [CLAUDE_ROBOTS]: http(200, "<html><body>Proxy login</body></html>", { "content-type": "text/html" }),
  })).get();
  assert.deepEqual([fallbackHtmlProxy.providers[1].status, fallbackHtmlProxy.providers[1].web.reason], ["degraded", "cf_challenge"]);
});

test("recognizes region redirects and a Google region body even when the paired web entry succeeds", async () => {
  for (const studio of [
    http(302, "", { location: "https://aistudio.google.com/docs/available-regions" }),
    http(200, "<h1>AI Studio is not available in your region</h1>"),
  ]) {
    const { providers: [, claude, google] } = await new ConnectivityMonitor(stub({
      [CLAUDE_WEB]: http(302, "", { location: "/unavailable" }),
      [STUDIO_WEB]: studio,
    })).get();
    assert.equal(claude.web.status, "region_blocked");
    assert.equal(google.web.status, "region_blocked");
    assert.equal(google.status, "region_blocked");
  }
});

const geminiRegionDenials = [
  "Gemini is not yet available in your country",
  "Gemini isn’t supported in your area",
];

for (const message of geminiRegionDenials) {
  test(`reports a Gemini App 200 region denial: ${message}`, async () => {
    const { providers: [, , google] } = await new ConnectivityMonitor(stub({
      [GEMINI_WEB]: http(200, `<h1>${message}</h1>`),
    })).get();
    assert.equal(google.countryCode, null);
    assert.equal(google.api.reason, "auth_required");
    assert.equal(google.web.httpStatus, 200);
    assert.equal(google.web.status, "region_blocked");
    assert.equal(google.status, "region_blocked");
    assert.match(google.hintZh ?? "", /地区限制/);
    assert.match(google.hintEn ?? "", /region restriction/);
  });
}

test("keeps Gemini available when region denial text appears only in scripts and styles", async () => {
  const { providers: [, , google] } = await new ConnectivityMonitor(stub({
    [GEMINI_WEB]: http(200, `<h1>Welcome to Gemini</h1>
      <script>const fallback = "${geminiRegionDenials[0]}";</script>
      <style>aside::before { content: "${geminiRegionDenials[1]}"; }</style>`),
  })).get();
  assert.equal(google.web.status, "available");
  assert.equal(google.status, "available");
  assert.equal(google.hintZh, null);
  assert.equal(google.hintEn, null);
});

test("cross-checks HK and CN and degrades traced providers when their official trace is missing", async () => {
  const { providers: [gpt, claude, google] } = await new ConnectivityMonitor(stub({
    "https://chatgpt.com/cdn-cgi/trace": trace("HK", "203.0.113.19", "HKG"),
    "https://claude.ai/cdn-cgi/trace": trace("CN", "2001:db8:fedc::123", "HKG"),
  })).get();
  assert.deepEqual([gpt.status, claude.status, google.status], ["degraded", "degraded", "available"]);
  assert.match(gpt.hintZh ?? "", /HK/);
  assert.match(claude.hintEn ?? "", /CN/);
  assert.equal(google.countryCode, null);
  assert.equal(google.maskedIp, null);
  assert.equal(google.hintEn, null);

  const missingTrace = await new ConnectivityMonitor(stub({
    "https://chatgpt.com/cdn-cgi/trace": http(503),
  })).get();
  assert.equal(missingTrace.providers[0].countryCode, null);
  assert.equal(missingTrace.providers[0].status, "degraded");
  assert.match(missingTrace.providers[0].hintEn ?? "", /could not be confirmed/);
});

test("retries a transient timeout once, leaves HTTP responses alone and reports a fully unreachable provider", async () => {
  const seen = new Map<string, number>();
  const monitor = new ConnectivityMonitor(async (url, timeoutMs) => {
    assert.equal(timeoutMs, 7_000);
    const attempt = (seen.get(url) ?? 0) + 1;
    seen.set(url, attempt);
    if (url === GPT_WEB || (url === CLAUDE_API && attempt === 1)) throw new ConnectivityProbeError("timeout", true);
    if (url === GPT_API) throw new ConnectivityProbeError("network_error", false);
    return stub()(url);
  });
  const { providers: [gpt, claude] } = await monitor.get();
  assert.deepEqual([gpt.status, gpt.api.httpStatus, gpt.web.reason, claude.status],
    ["unreachable", null, "timeout", "available"]);
  assert.deepEqual([seen.get(GPT_WEB), seen.get(GPT_API), seen.get(CLAUDE_API), seen.get(GEMINI_API)], [2, 1, 2, 1]);
});

test("preserves partial Google Web failure without marking both web entries unreachable", async () => {
  const { providers } = await new ConnectivityMonitor(async url => {
    if (url === STUDIO_WEB) throw new ConnectivityProbeError("network_error", false);
    return stub()(url);
  }).get();
  assert.deepEqual([providers[2].status, providers[2].web.status, providers[2].web.reason],
    ["degraded", "degraded", "network_error"]);
});

test("masks strict IPv4 and IPv6 literals and drops malformed values", () => {
  assert.equal(maskConnectivityIp("203.0.113.19"), "203.0.*.*");
  assert.equal(maskConnectivityIp("2001:DB8:0:1::f"), "2001:*:*:*");
  assert.equal(maskConnectivityIp("::ffff:203.0.113.19"), "IPv6:*");
  assert.equal(maskConnectivityIp("fe80::1%eth0"), null);
  assert.equal(maskConnectivityIp("203.0.113.19 injected"), null);
  assert.equal(maskConnectivityIp("999.0.113.19"), null);
});

test("routes share one in-flight round, enforce cooldown, and expire cached observations", async () => {
  let now = 1_000_000;
  let calls = 0;
  let release: () => void = () => {};
  const wait = new Promise<void>(resolve => { release = resolve; });
  const monitor = new ConnectivityMonitor(async url => {
    calls++;
    await wait;
    return stub()(url);
  }, () => now);
  const app = new Hono().route("/api/connectivity", createConnectivityRoutes(monitor));
  const get = () => app.request("/api/connectivity");
  const refresh = () => app.request("/api/connectivity/refresh", { method: "POST" });
  const concurrent = [get(), refresh(), refresh(), get()];
  release();
  const first = await Promise.all(concurrent);
  assert.ok(first.every(response => response.status === 200));
  assert.ok(first.every(response => response.headers.get("Cache-Control") === "no-store"));
  const [snapshot, ...joined] = await Promise.all(first.map(response => response.json()));
  assert.ok(joined.every(body => JSON.stringify(body) === JSON.stringify(snapshot)));
  assert.equal(calls, 9);

  now += 1_001;
  const limited = await refresh();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("Retry-After"), "4");
  assert.deepEqual(await limited.json(), {
    error: "Connectivity refresh is cooling down", code: "CONNECTIVITY_COOLDOWN", retryAfterMs: 3_999,
  });
  assert.deepEqual(await (await get()).json(), snapshot);
  assert.equal(calls, 9);

  now += 3_999;
  assert.equal((await refresh()).status, 200);
  now += 89_999;
  assert.equal((await get()).status, 200);
  assert.equal(calls, 18);
  now++;
  assert.equal((await get()).status, 200);
  assert.equal(calls, 27);
});

test("route does not expose internal error details", async () => {
  const monitor = new ConnectivityMonitor(stub(), () => { throw new Error("private 203.0.113.19"); });
  const app = new Hono().route("/api/connectivity", createConnectivityRoutes(monitor));
  const result = await app.request("/api/connectivity");
  assert.equal(result.status, 503);
  assert.deepEqual(await result.json(), { error: "Connectivity check failed", code: "CONNECTIVITY_CHECK_FAILED" });
});
