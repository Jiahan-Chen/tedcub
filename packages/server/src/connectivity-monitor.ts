import { execFile } from "node:child_process";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

export type ConnectivityProvider = "openai" | "anthropic" | "google";
export type ConnectivityStatus = "available" | "degraded" | "region_blocked" | "unreachable";

type CheckReason = "ok" | "auth_required" | "redirect" | "unexpected_redirect" |
  "region_blocked" | "cf_challenge" | "cf_access_denied" | "unexpected_http" |
  "proxy_error" | "timeout" | "network_error" | "transport_unavailable";

interface CheckResult {
  status: ConnectivityStatus;
  httpStatus: number | null;
  reason: CheckReason;
  latencyMs: number;
}

interface Egress {
  countryCode: string | null;
  colo: string | null;
  maskedIp: string | null;
}

export interface ConnectivityResult extends Egress {
  provider: ConnectivityProvider;
  status: ConnectivityStatus;
  api: CheckResult;
  web: CheckResult;
  latencyMs: number;
  hintZh: string | null;
  hintEn: string | null;
  checkedAt: string;
}

export interface ConnectivitySnapshot {
  checkedAt: string;
  providers: ConnectivityResult[];
}

export class ConnectivityCooldownError extends Error {
  constructor(readonly retryAfterMs: number) {
    super("Connectivity refresh is cooling down");
  }
}

const CACHE_TTL_MS = 90_000;
const COOLDOWN_MS = 5_000;
const PROBE_TIMEOUT_MS = 7_000;
const MAX_RESPONSE_BYTES = 128 * 1024;
const RESTRICTED_REGIONS = new Set(["CN", "HK", "MO", "RU", "BY", "KP", "IR", "SY", "CU"]);

interface ProbeTarget {
  readonly provider: ConnectivityProvider;
  readonly api: string;
  readonly web: readonly string[];
  readonly webChallengeFallback: string | null;
  readonly trace: string | null;
  readonly loginHosts: readonly string[];
}

const targets: readonly ProbeTarget[] = [
  {
    provider: "openai",
    api: "https://api.openai.com/v1/models",
    web: ["https://chatgpt.com/"],
    webChallengeFallback: null,
    trace: "https://chatgpt.com/cdn-cgi/trace",
    loginHosts: ["chatgpt.com", "auth.openai.com", "auth0.openai.com"],
  },
  {
    provider: "anthropic",
    api: "https://api.anthropic.com/v1/models",
    web: ["https://claude.ai/login"],
    webChallengeFallback: "https://claude.ai/robots.txt",
    trace: "https://claude.ai/cdn-cgi/trace",
    loginHosts: ["claude.ai", "www.claude.ai", "accounts.anthropic.com"],
  },
  {
    provider: "google",
    api: "https://generativelanguage.googleapis.com/v1beta/models",
    web: ["https://gemini.google.com/app", "https://aistudio.google.com/"],
    webChallengeFallback: null,
    trace: null,
    loginHosts: ["gemini.google.com", "aistudio.google.com", "accounts.google.com"],
  },
];

interface ProbeResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}
type ProbeRequest = (url: string, timeoutMs: number) => Promise<ProbeResponse>;
type TransportReason = Extract<CheckReason, "proxy_error" | "timeout" | "network_error" | "transport_unavailable">;

export class ConnectivityProbeError extends Error {
  constructor(readonly reason: TransportReason, readonly transient: boolean) {
    super(reason);
  }
}

// The first header block is the target response. CONNECT headers are suppressed;
// a 1xx interim response, if present, is followed by the actual response.
function parseResponse(output: Buffer): ProbeResponse | null {
  let remaining = output.toString("utf8");
  while (remaining.startsWith("HTTP/")) {
    const split = remaining.indexOf("\r\n\r\n");
    if (split < 0) return null;
    const [line, ...fields] = remaining.slice(0, split).split("\r\n");
    const status = Number(line.match(/^HTTP\/\S+ (\d{3})(?: |$)/)?.[1]);
    remaining = remaining.slice(split + 4);
    if (!status) return null;
    if (status < 200) continue;
    const headers: Record<string, string> = Object.create(null);
    for (const field of fields) {
      const colon = field.indexOf(":");
      if (colon > 0) headers[field.slice(0, colon).toLowerCase()] = field.slice(colon + 1).trim();
    }
    return { status, headers, body: remaining };
  }
  return null;
}

function requestWithCurl(url: string, timeoutMs: number): Promise<ProbeResponse> {
  // -q must come first so that user curl config cannot add credentials or redirects.
  const vars = process.env;
  const env = {
    PATH: vars.PATH,
    SystemRoot: vars.SystemRoot,
    https_proxy: vars.https_proxy || vars.HTTPS_PROXY || vars.all_proxy || vars.ALL_PROXY ||
      vars.http_proxy || vars.HTTP_PROXY,
    no_proxy: vars.no_proxy || vars.NO_PROXY,
  };
  const args = [
    "-q", "--silent", "--include", "--suppress-connect-headers",
    "--proto", "=https", "--max-time", String(timeoutMs / 1000),
    "--header", "Accept-Language: en-US,en;q=0.8",
  ];
  if (url === targets[1].api) args.push("--header", "anthropic-version: 2023-06-01");
  args.push("--url", url);
  return new Promise((resolve, reject) => {
    execFile(process.platform === "win32" ? "curl.exe" : "curl", args, {
      env, encoding: "buffer", maxBuffer: MAX_RESPONSE_BYTES, timeout: timeoutMs + 500, windowsHide: true,
    }, (error, stdout) => {
      if (!error || error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        const response = parseResponse(stdout);
        if (response) return resolve(response);
      }
      if (error?.code === "ENOENT") return reject(new ConnectivityProbeError("transport_unavailable", false));
      if (error?.code === 28 || error?.killed) return reject(new ConnectivityProbeError("timeout", true));
      // libcurl transient DNS/connect/TLS/transfer errors. Certificate trust
      // failures are not retried and TLS verification always stays enabled.
      const transient = typeof error?.code === "number" && [5, 6, 7, 18, 35, 52, 55, 56, 92].includes(error.code);
      reject(new ConnectivityProbeError(error?.code === 5 || error?.code === 97 ? "proxy_error" : "network_error", transient));
    });
  });
}

function jsonRecord(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* non-JSON provider response */ }
  return {};
}

function classify(
  response: ProbeResponse,
  target: ProbeTarget,
  url: string,
): Pick<CheckResult, "status" | "reason"> {
  const { status, headers, body } = response;
  if (status === 403 && /\berror(?:\s+code)?\s*:?\s*1020\b/i.test(body)) {
    return { status: "degraded", reason: "cf_access_denied" };
  }
  if (headers["cf-mitigated"]?.toLowerCase() === "challenge") return { status: "degraded", reason: "cf_challenge" };
  if (status === 407) return { status: "unreachable", reason: "proxy_error" };

  const api = url === target.api;
  const payload = api ? jsonRecord(body) : {};
  const rawError = payload.error;
  const error = rawError && typeof rawError === "object" ? rawError as Record<string, unknown> : {};
  const code = error.code ?? payload.code;
  const type = error.type ?? payload.type;
  const message = typeof error.message === "string" ? error.message : "";
  const regionMessage = /\b(?:user location is not supported|(?:country|region|territory|location)(?: is| are)? not supported|(?:(?:not|isn['’]t) (?:(?:currently|yet) )?(?:available|supported)|unavailable|unsupported) in your (?:country|region|location|area)|unsupported (?:country|region|location))\b/i;

  let redirect: URL | undefined;
  if (status >= 300 && status < 400 && headers.location) {
    try { redirect = new URL(headers.location, url); } catch { /* malformed Location */ }
  }
  const regionRedirect = redirect && /\/(?:unavailable|unsupported(?:-region)?|available[-_]regions)(?:[/.]|$)/i.test(redirect.pathname);
  const regionPage = !api && regionMessage.test(body
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<[^>]*>/g, " ").replace(/\s+/g, " "));
  const regionError = api && status >= 400 && status < 500 && (
    code === "unsupported_country_region_territory" || type === "unsupported_country_region_territory" ||
    regionMessage.test(message) || (status === 403 && regionMessage.test(body)) ||
    (target.provider === "google" && error.status === "FAILED_PRECONDITION" &&
      /free tier (?:is )?not available in your country/i.test(message))
  );
  if (regionRedirect || regionPage || regionError) return { status: "region_blocked", reason: "region_blocked" };

  const modelList = target.provider === "google" ? payload.models : payload.data;
  if (status >= 200 && status < 300 && (!api || Array.isArray(modelList))) {
    return { status: "available", reason: "ok" };
  }
  if (api && (
    (target.provider === "openai" && status === 401 && (type === "invalid_request_error" || type === "authentication_error")) ||
    (target.provider === "anthropic" && status === 401 && type === "authentication_error") ||
    (target.provider === "google" && status === 403 && error.status === "PERMISSION_DENIED")
  )) return { status: "available", reason: "auth_required" };
  if (!api && redirect?.protocol === "https:" && target.loginHosts.some(host => host === redirect.hostname)) {
    return { status: "available", reason: "redirect" };
  }
  return { status: "degraded", reason: status >= 300 && status < 400 ? "unexpected_redirect" : "unexpected_http" };
}

function traceFields(body: string): URLSearchParams {
  return new URLSearchParams(body.trim().split(/\r?\n/).filter(line => /^[a-z]+=[\w:.]+$/i.test(line)).join("&"));
}

export function maskConnectivityIp(ip: string): string | null {
  if (isIP(ip) === 4) return ip.split(".").slice(0, 2).join(".") + ".*.*";
  const normalized = normalizeIp(ip);
  if (normalized) {
    if (normalized.startsWith("[::")) return "IPv6:*";
    return normalized.slice(1).split(":")[0] + ":*:*:*";
  }
  return null;
}

function normalizeIp(ip: string): string | null {
  if (isIP(ip) === 4) return ip;
  if (isIP(ip) === 6 && !ip.includes("%")) return new URL(`https://[${ip}]/`).hostname;
  return null;
}

function parseEgress(trace: ProbeResponse | null): Egress {
  if (!trace || trace.status !== 200) return { countryCode: null, colo: null, maskedIp: null };
  const fields = traceFields(trace.body);
  const ip = fields.get("ip") ?? "";
  const country = fields.get("loc") ?? "";
  const colo = fields.get("colo") ?? "";
  return {
    countryCode: /^[A-Z]{2}$/.test(country) && country !== "XX" ? country : null,
    colo: /^[A-Z]{3}$/.test(colo) ? colo : null,
    maskedIp: maskConnectivityIp(ip),
  };
}

function isPlainTextChallengeFallback(response: ProbeResponse): boolean {
  const contentType = response.headers["content-type"]?.toLowerCase() ?? "";
  if (contentType.includes("text/html")) return false;
  if (/^\s*(?:<!doctype\s+html|<html\b)/i.test(response.body)) return false;
  return true;
}

function webSummary(checks: CheckResult[]): CheckResult {
  const blocked = checks.find(check => check.status === "region_blocked");
  const degraded = checks.find(check => check.status === "degraded");
  const available = checks.find(check => check.status === "available");
  const unreachable = checks.find(check => check.status === "unreachable");
  const representative = blocked ?? degraded ?? unreachable ?? checks[0];
  return {
    ...representative,
    status: available && representative.status === "unreachable" ? "degraded" : representative.status,
    latencyMs: Math.max(...checks.map(check => check.latencyMs)),
  };
}

function providerStatus(
  api: CheckResult,
  web: CheckResult,
  country: string | null,
  requiresEgressCountry: boolean,
): ConnectivityStatus {
  if (api.status === "region_blocked" || web.status === "region_blocked") return "region_blocked";
  if (api.status === "unreachable" && web.status === "unreachable") return "unreachable";
  if (
    api.status !== "available" ||
    web.status !== "available" ||
    (requiresEgressCountry && !country) ||
    (country !== null && RESTRICTED_REGIONS.has(country))
  ) {
    return "degraded";
  }
  return "available";
}

function hints(status: ConnectivityStatus, country: string | null, api: CheckResult, web: CheckResult): Pick<ConnectivityResult, "hintZh" | "hintEn"> {
  if (status === "available") return { hintZh: null, hintEn: null };
  if (status === "region_blocked" || (country && RESTRICTED_REGIONS.has(country) && status === "degraded")) {
    return {
      hintZh: country ? `当前出口为 ${country}，请检查该服务的地区支持和代理分流规则。` : "服务报告地区限制，请检查该服务的地区支持和代理分流规则。",
      hintEn: country ? `Egress is in ${country}. Check the service’s supported regions and proxy routing.` : "The service reported a region restriction. Check its supported regions and proxy routing.",
    };
  }
  if ([api.reason, web.reason].includes("transport_unavailable")) {
    return { hintZh: "检测需要系统提供 curl，请确认服务进程可调用它。", hintEn: "This check requires curl. Verify that the server process can run it." };
  }
  if ([api.reason, web.reason].some(reason => reason === "cf_challenge" || reason === "cf_access_denied")) {
    return { hintZh: "入口触发了 Cloudflare 风控，请在浏览器打开该服务以确认访问状态。", hintEn: "Cloudflare challenged or blocked the request. Open the service in a browser to check access." };
  }
  if (status === "unreachable" || api.httpStatus === null || web.httpStatus === null) {
    return { hintZh: "部分或全部入口无法连接，请检查网络、DNS 和代理设置后重试。", hintEn: "One or more endpoints could not be reached. Check network, DNS and proxy settings before retrying." };
  }
  if (api.status === "available" && web.status === "available" && !country) {
    return { hintZh: "入口已有响应，暂时无法确认该服务的出口地区。", hintEn: "The endpoints responded, but the service’s egress region could not be confirmed." };
  }
  return { hintZh: "部分入口返回异常，请检查 API 或网页入口后重试。", hintEn: "An endpoint returned an unexpected response. Check API or web access before retrying." };
}

export class ConnectivityMonitor {
  private snapshot?: ConnectivitySnapshot;
  private completedAt = 0;
  private inFlight?: Promise<ConnectivitySnapshot>;

  constructor(
    private readonly request: ProbeRequest = requestWithCurl,
    private readonly now = Date.now,
  ) {}

  get(refresh = false): Promise<ConnectivitySnapshot> {
    const age = this.now() - this.completedAt;
    if (!refresh && this.snapshot && age < CACHE_TTL_MS) return Promise.resolve(this.snapshot);
    if (this.inFlight) return this.inFlight;
    if (refresh && this.snapshot && age < COOLDOWN_MS) {
      return Promise.reject(new ConnectivityCooldownError(COOLDOWN_MS - age));
    }

    this.inFlight = this.collect().finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }

  private async probe(url: string) {
    const started = performance.now();
    const tries = async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return { response: await this.request(url, PROBE_TIMEOUT_MS), reason: null };
        } catch (error) {
          const transport = error instanceof ConnectivityProbeError ? error : new ConnectivityProbeError("network_error", false);
          if (attempt > 0 || !transport.transient) return { response: null, reason: transport.reason };
          await delay(150);
        }
      }
    };
    return { ...await tries(), latencyMs: Math.round(performance.now() - started) };
  }

  private async collect(): Promise<ConnectivitySnapshot> {
    const providers = await Promise.all(targets.map(async target => {
      const check = async (url: string): Promise<CheckResult> => {
        const { response, reason, latencyMs } = await this.probe(url);
        if (response) return { ...classify(response, target, url), httpStatus: response.status, latencyMs };
        return { status: "unreachable", reason: reason ?? "network_error", httpStatus: null, latencyMs };
      };
      const [api, webChecks, trace] = await Promise.all([
        check(target.api),
        Promise.all(target.web.map(check)),
        target.trace ? this.probe(target.trace) : Promise.resolve(null),
      ]);
      const egress = parseEgress(trace?.response ?? null);
      let web = webSummary(webChecks);
      if (
        web.status === "degraded" &&
        web.reason === "cf_challenge" &&
        target.webChallengeFallback &&
        egress.countryCode !== null &&
        !RESTRICTED_REGIONS.has(egress.countryCode)
      ) {
        const fallbackProbe = await this.probe(target.webChallengeFallback);
        const latencyMs = Math.max(web.latencyMs, fallbackProbe.latencyMs);
        if (fallbackProbe.response) {
          const fallbackClassified = classify(fallbackProbe.response, target, target.webChallengeFallback);
          if (fallbackClassified.status === "region_blocked" || fallbackClassified.reason === "cf_access_denied") {
            web = { ...fallbackClassified, httpStatus: fallbackProbe.response.status, latencyMs };
          } else if (fallbackClassified.status === "available" && isPlainTextChallengeFallback(fallbackProbe.response)) {
            web = { status: "available", reason: "ok", httpStatus: fallbackProbe.response.status, latencyMs };
          } else {
            web = { ...web, latencyMs };
          }
        } else {
          web = { ...web, latencyMs };
        }
      }
      const status = providerStatus(api, web, egress.countryCode, target.trace !== null);
      return {
        provider: target.provider, status, ...egress, api, web,
        latencyMs: Math.max(api.latencyMs, web.latencyMs),
        ...hints(status, egress.countryCode, api, web),
        checkedAt: new Date(this.now()).toISOString(),
      };
    }));
    this.completedAt = this.now();
    return this.snapshot = { checkedAt: new Date(this.completedAt).toISOString(), providers };
  }
}
