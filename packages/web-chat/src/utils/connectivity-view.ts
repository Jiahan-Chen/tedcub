/**
 * Exit connectivity & region availability view-model helpers (pure, unit-tested).
 *
 * Contract (frontend v1, tolerant parsing):
 *   GET  /api/connectivity          -> ConnectivitySnapshot (cached or initial probe)
 *   POST /api/connectivity/refresh  -> ConnectivitySnapshot (active re-check; single-flight + cooldown)
 *
 * Expected per-provider fields:
 *   provider: "openai" | "anthropic" | "google"
 *   status: "available" | "degraded" | "region_blocked" | "unreachable"
 *   countryCode?: string | null
 *   colo?: string | null
 *   maskedIp?: string | null
 *   latencyMs?: number | null
 *   api?: { status?: string; ok?: boolean; httpStatus?: number | null; latencyMs?: number | null; reason?: string | null }
 *   web?: { status?: string; ok?: boolean; httpStatus?: number | null; latencyMs?: number | null; reason?: string | null }
 *   hintZh?: string | null
 *   hintEn?: string | null
 *   checkedAt?: string | null
 */

export type ConnectivityProviderId = "openai" | "anthropic" | "google";

export type ConnectivityStatus = "available" | "degraded" | "region_blocked" | "unreachable";

export type ConnectivitySubStatus = "ok" | "degraded" | "blocked" | "unreachable" | "unknown";

export interface ConnectivityProbeView {
  status: ConnectivitySubStatus;
  httpStatus: number | null;
  latencyMs: number | null;
  reason: string | null;
}

export interface ConnectivityProviderView {
  provider: ConnectivityProviderId;
  label: string;
  vendorLabel: string;
  logoMode: "codex-cli" | "claude-cli" | "gemini-cli";
  status: ConnectivityStatus;
  countryCode: string | null;
  colo: string | null;
  maskedIp: string | null;
  latencyMs: number | null;
  api: ConnectivityProbeView;
  web: ConnectivityProbeView;
  hintZh: string | null;
  hintEn: string | null;
  checkedAt: string | null;
}

export interface ConnectivitySnapshotView {
  checkedAt: string | null;
  cached: boolean;
  refreshing: boolean;
  cooldownRemainingMs: number | null;
  providers: ConnectivityProviderView[];
}

export const CONNECTIVITY_PROVIDER_ORDER: readonly ConnectivityProviderId[] = [
  "openai",
  "anthropic",
  "google",
] as const;

const PROVIDER_META: Record<
  ConnectivityProviderId,
  { label: string; vendorLabel: string; logoMode: "codex-cli" | "claude-cli" | "gemini-cli" }
> = {
  openai: { label: "GPT", vendorLabel: "OpenAI", logoMode: "codex-cli" },
  anthropic: { label: "Claude", vendorLabel: "Anthropic", logoMode: "claude-cli" },
  google: { label: "Gemini", vendorLabel: "Google", logoMode: "gemini-cli" },
};

const COUNTRY_NAMES: Record<string, { zh: string; en: string }> = {
  US: { zh: "美国", en: "United States" },
  SG: { zh: "新加坡", en: "Singapore" },
  JP: { zh: "日本", en: "Japan" },
  TW: { zh: "台湾", en: "Taiwan" },
  KR: { zh: "韩国", en: "South Korea" },
  GB: { zh: "英国", en: "United Kingdom" },
  UK: { zh: "英国", en: "United Kingdom" },
  DE: { zh: "德国", en: "Germany" },
  NL: { zh: "荷兰", en: "Netherlands" },
  FR: { zh: "法国", en: "France" },
  CA: { zh: "加拿大", en: "Canada" },
  AU: { zh: "澳大利亚", en: "Australia" },
  IE: { zh: "爱尔兰", en: "Ireland" },
  CH: { zh: "瑞士", en: "Switzerland" },
  SE: { zh: "瑞典", en: "Sweden" },
  IN: { zh: "印度", en: "India" },
  MY: { zh: "马来西亚", en: "Malaysia" },
  HK: { zh: "香港", en: "Hong Kong" },
  MO: { zh: "澳门", en: "Macau" },
  CN: { zh: "中国大陆", en: "China" },
  RU: { zh: "俄罗斯", en: "Russia" },
  BY: { zh: "白俄罗斯", en: "Belarus" },
  IR: { zh: "伊朗", en: "Iran" },
  KP: { zh: "朝鲜", en: "North Korea" },
  SY: { zh: "叙利亚", en: "Syria" },
  CU: { zh: "古巴", en: "Cuba" },
};

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function num(v: unknown): number | null {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function normalizeProviderId(raw: unknown): ConnectivityProviderId | null {
  const s = str(raw)?.toLowerCase();
  if (!s) return null;
  if (s === "openai" || s === "gpt" || s === "chatgpt" || s === "codex") return "openai";
  if (s === "anthropic" || s === "claude") return "anthropic";
  if (s === "google" || s === "gemini" || s === "agy" || s === "antigravity") return "google";
  return null;
}

function normalizeStatus(raw: unknown): ConnectivityStatus | null {
  const s = str(raw)?.toLowerCase().replace(/[\s-]+/g, "_");
  if (!s) return null;
  if (s === "available" || s === "ok" || s === "healthy" || s === "pass" || s === "reachable") {
    return "available";
  }
  if (
    s === "degraded" ||
    s === "limited" ||
    s === "partial" ||
    s === "challenge" ||
    s === "cf_challenge" ||
    s === "cloudflare" ||
    s === "warn" ||
    s === "warning"
  ) {
    return "degraded";
  }
  if (
    s === "region_blocked" ||
    s === "blocked" ||
    s === "geo_blocked" ||
    s === "geoblocked" ||
    s === "unsupported_region" ||
    s === "forbidden_region"
  ) {
    return "region_blocked";
  }
  if (
    s === "unreachable" ||
    s === "offline" ||
    s === "timeout" ||
    s === "timed_out" ||
    s === "error" ||
    s === "failed" ||
    s === "down"
  ) {
    return "unreachable";
  }
  return null;
}

function normalizeSubStatus(raw: unknown): ConnectivitySubStatus {
  if (typeof raw === "boolean") return raw ? "ok" : "unreachable";
  const s = str(raw)?.toLowerCase().replace(/[\s-]+/g, "_");
  if (!s) return "unknown";
  if (s === "ok" || s === "available" || s === "pass" || s === "passed" || s === "reachable" || s === "healthy") {
    return "ok";
  }
  if (
    s === "degraded" ||
    s === "challenge" ||
    s === "cf_challenge" ||
    s === "cloudflare" ||
    s === "limited" ||
    s === "warn" ||
    s === "warning" ||
    s === "rate_limited"
  ) {
    return "degraded";
  }
  if (
    s === "region_blocked" ||
    s === "blocked" ||
    s === "geo_blocked" ||
    s === "geoblocked" ||
    s === "unsupported" ||
    s === "unsupported_region"
  ) {
    return "blocked";
  }
  if (
    s === "unreachable" ||
    s === "timeout" ||
    s === "timed_out" ||
    s === "error" ||
    s === "failed" ||
    s === "network_error" ||
    s === "down"
  ) {
    return "unreachable";
  }
  return "unknown";
}

/**
 * Defense-in-depth IP masker: guarantees the UI never renders a plaintext exit IP,
 * even if an upstream response accidentally passes an unmasked IPv4 or IPv6 address.
 */
export function sanitizeMaskedIp(raw: unknown): string | null {
  const s = str(raw);
  if (!s) return null;
  // Already contains masking characters (*, x, X, •).
  if (/[*•]|(?:\.x){1,}/i.test(s)) return s;
  // Plain IPv4: mask last two octets (e.g. 203.0.113.42 -> 203.0.*.*).
  const ipv4 = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    return `${ipv4[1]}.${ipv4[2]}.*.*`;
  }
  // Plain IPv6: keep at most first two hextets (e.g. 2001:db8:85a3::1 -> 2001:db8:*:*).
  if (s.includes(":") && /^[0-9a-f:]+$/i.test(s)) {
    const parts = s.split(":").filter(Boolean);
    if (parts.length >= 2) return `${parts[0]}:${parts[1]}:*:*`;
    if (parts.length === 1) return `${parts[0]}:*:*`;
    return "*:*";
  }
  return null;
}

function normalizeCountryCode(raw: unknown): string | null {
  const s = str(raw);
  if (!s) return null;
  const upper = s.toUpperCase();
  if (/^[A-Z]{2,3}$/.test(upper)) return upper;
  return null;
}

function parseProbe(
  raw: unknown,
  fallbackStatus?: unknown,
  fallbackHttpStatus?: unknown,
  fallbackLatency?: unknown,
  fallbackReason?: unknown,
): ConnectivityProbeView {
  if (isRecord(raw)) {
    const statusFromField = normalizeSubStatus(raw.status ?? raw.state ?? raw.result);
    const status =
      statusFromField !== "unknown"
        ? statusFromField
        : typeof raw.ok === "boolean"
          ? raw.ok
            ? "ok"
            : "unreachable"
          : normalizeSubStatus(fallbackStatus);
    const httpStatus = num(raw.httpStatus ?? raw.statusCode ?? raw.httpCode ?? raw.code ?? fallbackHttpStatus);
    const latencyMs = num(raw.latencyMs ?? raw.durationMs ?? raw.elapsedMs ?? fallbackLatency);
    const reason = str(raw.reason ?? raw.summary ?? raw.detail ?? raw.message ?? raw.error ?? fallbackReason);
    return {
      status,
      httpStatus: httpStatus !== null && httpStatus >= 100 && httpStatus <= 599 ? Math.round(httpStatus) : null,
      latencyMs: latencyMs !== null && latencyMs >= 0 ? Math.round(latencyMs) : null,
      reason,
    };
  }
  const status = normalizeSubStatus(raw ?? fallbackStatus);
  const httpStatus = num(fallbackHttpStatus);
  const latencyMs = num(fallbackLatency);
  return {
    status,
    httpStatus: httpStatus !== null && httpStatus >= 100 && httpStatus <= 599 ? Math.round(httpStatus) : null,
    latencyMs: latencyMs !== null && latencyMs >= 0 ? Math.round(latencyMs) : null,
    reason: str(fallbackReason),
  };
}

function combineWebProbes(a: ConnectivityProbeView, b: ConnectivityProbeView): ConnectivityProbeView {
  if (a.status === "unknown") return b;
  if (b.status === "unknown") return a;
  const severity: Record<ConnectivitySubStatus, number> = {
    unknown: 0,
    ok: 1,
    degraded: 2,
    unreachable: 3,
    blocked: 4,
  };
  const primary = severity[a.status] >= severity[b.status] ? a : b;
  return {
    status: primary.status,
    httpStatus: primary.httpStatus ?? (primary === a ? b.httpStatus : a.httpStatus),
    latencyMs: primary.latencyMs ?? (primary === a ? b.latencyMs : a.latencyMs),
    reason: primary.reason ?? (primary === a ? b.reason : a.reason),
  };
}

function deriveOverallStatus(api: ConnectivityProbeView, web: ConnectivityProbeView): ConnectivityStatus {
  if (api.status === "blocked" || web.status === "blocked") return "region_blocked";
  if (api.status === "unreachable" && (web.status === "unreachable" || web.status === "unknown")) {
    return "unreachable";
  }
  if (web.status === "unreachable" && api.status === "unknown") return "unreachable";
  if (api.status === "degraded" || web.status === "degraded" || api.status === "unreachable" || web.status === "unreachable") {
    return "degraded";
  }
  if (api.status === "ok" || web.status === "ok") return "available";
  return "unreachable";
}

function latestIso(values: Array<string | null | undefined>): string | null {
  let bestIso: string | null = null;
  let bestMs = -Infinity;
  for (const v of values) {
    if (!v) continue;
    const ms = Date.parse(v);
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
      bestIso = v;
    }
  }
  return bestIso;
}

function parseProviderEntry(
  raw: unknown,
  fallbackProvider?: ConnectivityProviderId,
  snapshotCheckedAt?: string | null,
): ConnectivityProviderView | null {
  if (!isRecord(raw)) return null;
  const provider = normalizeProviderId(raw.provider ?? raw.id ?? raw.service ?? raw.name) ?? fallbackProvider;
  if (!provider) return null;
  const meta = PROVIDER_META[provider];

  const checks = isRecord(raw.checks) ? raw.checks : isRecord(raw.probes) ? raw.probes : isRecord(raw.details) ? raw.details : null;
  const trace = isRecord(raw.trace) ? raw.trace : isRecord(raw.egress) ? raw.egress : isRecord(raw.exit) ? raw.exit : null;

  const api = parseProbe(
    raw.api ?? checks?.api,
    raw.apiStatus,
    raw.apiHttpStatus,
    raw.apiLatencyMs,
    raw.apiReason,
  );

  let web = parseProbe(
    raw.web ?? checks?.web,
    raw.webStatus,
    raw.webHttpStatus,
    raw.webLatencyMs,
    raw.webReason,
  );
  if (web.status === "unknown" && (checks?.geminiApp || checks?.aistudio || raw.geminiApp || raw.aistudio)) {
    const geminiApp = parseProbe(raw.geminiApp ?? checks?.geminiApp);
    const aistudio = parseProbe(raw.aistudio ?? checks?.aistudio);
    web = combineWebProbes(geminiApp, aistudio);
  }

  const status = normalizeStatus(raw.status ?? raw.verdict ?? raw.state) ?? deriveOverallStatus(api, web);

  const countryCode = normalizeCountryCode(
    raw.countryCode ??
      raw.country_code ??
      raw.country ??
      raw.loc ??
      raw.region ??
      raw.exitCountry ??
      trace?.countryCode ??
      trace?.country ??
      trace?.loc,
  );
  const colo = str(raw.colo ?? raw.edgeColo ?? raw.datacenter ?? trace?.colo)?.toUpperCase() ?? null;
  const maskedIp = sanitizeMaskedIp(raw.maskedIp ?? raw.masked_ip ?? raw.ip ?? raw.exitIp ?? trace?.maskedIp ?? trace?.ip);

  const latencyDirect = num(raw.latencyMs ?? raw.latency_ms ?? raw.durationMs);
  const latencyFallback = api.latencyMs ?? web.latencyMs;
  const latencyMs =
    latencyDirect !== null && latencyDirect >= 0
      ? Math.round(latencyDirect)
      : latencyFallback;

  const hintObj = isRecord(raw.hint) ? raw.hint : null;
  const hintZh = str(raw.hintZh ?? raw.hint_zh ?? hintObj?.zh ?? (typeof raw.hint === "string" ? raw.hint : null));
  const hintEn = str(raw.hintEn ?? raw.hint_en ?? hintObj?.en ?? (typeof raw.hint === "string" ? raw.hint : null));
  const checkedAt = str(raw.checkedAt ?? raw.checked_at ?? raw.updatedAt ?? raw.asOf) ?? snapshotCheckedAt ?? null;

  return {
    provider,
    label: meta.label,
    vendorLabel: meta.vendorLabel,
    logoMode: meta.logoMode,
    status,
    countryCode,
    colo,
    maskedIp,
    latencyMs,
    api,
    web,
    hintZh,
    hintEn,
    checkedAt,
  };
}

export function parseConnectivitySnapshot(raw: unknown): ConnectivitySnapshotView {
  let root: unknown = raw;
  if (isRecord(root)) {
    if (isRecord(root.snapshot)) root = root.snapshot;
    else if (isRecord(root.data) && !Array.isArray(root.providers) && !Array.isArray(root.services)) {
      root = root.data;
    }
  }

  if (Array.isArray(root)) {
    const parsed = root
      .map((entry) => parseProviderEntry(entry))
      .filter((entry): entry is ConnectivityProviderView => entry !== null);
    const ordered = sortAndDedupeProviders(parsed);
    return {
      checkedAt: latestIso(ordered.map((item) => item.checkedAt)),
      cached: false,
      refreshing: false,
      cooldownRemainingMs: null,
      providers: ordered,
    };
  }

  if (!isRecord(root)) {
    return { checkedAt: null, cached: false, refreshing: false, cooldownRemainingMs: null, providers: [] };
  }

  const topCheckedAt = str(root.checkedAt ?? root.checked_at ?? root.updatedAt ?? root.updated_at ?? root.asOf ?? root.timestamp);
  const rawList =
    Array.isArray(root.providers)
      ? root.providers
      : Array.isArray(root.services)
        ? root.services
        : Array.isArray(root.items)
          ? root.items
          : Array.isArray(root.results)
            ? root.results
            : null;

  const collected: ConnectivityProviderView[] = [];
  if (rawList) {
    for (const entry of rawList) {
      const parsed = parseProviderEntry(entry, undefined, topCheckedAt);
      if (parsed) collected.push(parsed);
    }
  } else {
    const mapSource = isRecord(root.providers)
      ? root.providers
      : isRecord(root.services)
        ? root.services
        : isRecord(root.results)
          ? root.results
          : root;
    for (const [key, val] of Object.entries(mapSource)) {
      const id = normalizeProviderId(key);
      if (!id) continue;
      const parsed = parseProviderEntry(val, id, topCheckedAt);
      if (parsed) collected.push(parsed);
    }
  }

  const providers = sortAndDedupeProviders(collected);
  const cooldownRaw = num(root.cooldownRemainingMs ?? root.retryAfterMs ?? root.cooldownMs);

  return {
    checkedAt: topCheckedAt ?? latestIso(providers.map((item) => item.checkedAt)),
    cached: root.cached === true || root.fromCache === true,
    refreshing: root.refreshing === true || root.probing === true,
    cooldownRemainingMs: cooldownRaw !== null && cooldownRaw > 0 ? Math.round(cooldownRaw) : null,
    providers,
  };
}

function sortAndDedupeProviders(items: ConnectivityProviderView[]): ConnectivityProviderView[] {
  const byId = new Map<ConnectivityProviderId, ConnectivityProviderView>();
  for (const item of items) {
    byId.set(item.provider, item);
  }
  const ordered: ConnectivityProviderView[] = [];
  for (const id of CONNECTIVITY_PROVIDER_ORDER) {
    const found = byId.get(id);
    if (found) ordered.push(found);
  }
  return ordered;
}

export function formatCountryLabel(countryCode: string | null, isZh: boolean): string | null {
  if (!countryCode) return null;
  const code = countryCode.toUpperCase();
  const named = COUNTRY_NAMES[code];
  if (!named) return code;
  return isZh ? `${code} ${named.zh}` : `${code} · ${named.en}`;
}

export function formatProviderRegionLabel(
  item: Pick<ConnectivityProviderView, "provider" | "status" | "countryCode">,
  isZh: boolean,
): string {
  const named = formatCountryLabel(item.countryCode, isZh);
  if (named) return named;
  if (item.provider === "google" || item.status === "available") {
    return isZh ? "未公布地区" : "Region not disclosed";
  }
  return isZh ? "地区未知" : "Unknown region";
}

export function formatLatencyMs(latencyMs: number | null): string {
  if (latencyMs === null || !Number.isFinite(latencyMs) || latencyMs < 0) return "--";
  return `${Math.round(latencyMs)} ms`;
}

export interface ConnectivityStatusMeta {
  label: string;
  badgeClass: string;
  dotClass: string;
  hintBoxClass: string;
}

export function connectivityStatusMeta(status: ConnectivityStatus, isZh: boolean): ConnectivityStatusMeta {
  switch (status) {
    case "available":
      return {
        label: isZh ? "可用" : "Available",
        badgeClass: "border-emerald-200/80 bg-emerald-50 text-emerald-700",
        dotClass: "bg-emerald-500",
        hintBoxClass: "border-emerald-200/70 bg-emerald-50/60 text-emerald-800",
      };
    case "degraded":
      return {
        label: isZh ? "部分受限" : "Degraded",
        badgeClass: "border-amber-200/80 bg-amber-50 text-amber-700",
        dotClass: "bg-amber-500",
        hintBoxClass: "border-amber-200/80 bg-amber-50/70 text-amber-800",
      };
    case "region_blocked":
      return {
        label: isZh ? "地区封锁" : "Region blocked",
        badgeClass: "border-rose-200/80 bg-rose-50 text-rose-700",
        dotClass: "bg-rose-500",
        hintBoxClass: "border-rose-200/80 bg-rose-50/70 text-rose-800",
      };
    case "unreachable":
      return {
        label: isZh ? "网络不通" : "Unreachable",
        badgeClass: "border-rose-200/60 bg-slate-100 text-rose-700",
        dotClass: "bg-rose-400",
        hintBoxClass: "border-slate-200/80 bg-slate-50 text-slate-700",
      };
  }
}

export function connectivitySubStatusMeta(
  status: ConnectivitySubStatus,
  isZh: boolean,
): { label: string; dotClass: string; textClass: string } {
  switch (status) {
    case "ok":
      return { label: isZh ? "正常" : "OK", dotClass: "bg-emerald-500", textClass: "text-slate-600" };
    case "degraded":
      return { label: isZh ? "受限" : "Limited", dotClass: "bg-amber-500", textClass: "text-amber-700" };
    case "blocked":
      return { label: isZh ? "封锁" : "Blocked", dotClass: "bg-rose-500", textClass: "text-rose-700" };
    case "unreachable":
      return { label: isZh ? "不通" : "Down", dotClass: "bg-rose-400", textClass: "text-rose-700" };
    default:
      return { label: "--", dotClass: "bg-slate-300", textClass: "text-slate-400" };
  }
}

export function formatProbeTooltip(
  kind: "API" | "Web",
  probe: ConnectivityProbeView,
  isZh: boolean,
): string {
  const parts: string[] = [`${kind}: ${connectivitySubStatusMeta(probe.status, isZh).label}`];
  if (probe.httpStatus !== null) parts.push(`HTTP ${probe.httpStatus}`);
  if (probe.latencyMs !== null) parts.push(`${probe.latencyMs} ms`);
  if (probe.reason) parts.push(probe.reason);
  return parts.join(" · ");
}

/**
 * Actionable one-line troubleshooting hint for non-available states.
 * Returns null for healthy ("available") cards to keep them uncluttered.
 */
export function connectivityHint(item: ConnectivityProviderView, isZh: boolean): string | null {
  if (item.status === "available") return null;
  const provided = isZh ? (item.hintZh || item.hintEn) : (item.hintEn || item.hintZh);
  if (provided) return provided;

  const region = item.countryCode ? item.countryCode.toUpperCase() : null;
  if (item.status === "region_blocked") {
    return isZh
      ? region
        ? `当前出口位于 ${region}，建议切换至新加坡、日本或美国节点。`
        : "当前出口地区不受支持，建议切换至新加坡、日本或美国节点。"
      : region
        ? `Current exit is in ${region}. Switch to a supported region such as SG, JP, or US.`
        : "Current exit region is unsupported. Switch to a supported node such as SG, JP, or US.";
  }
  if (item.status === "degraded") {
    return isZh
      ? "检测到风控拦截或部分入口受限，建议更换更纯净的住宅或低风险节点。"
      : "Partial restriction or Cloudflare challenge detected. Try switching to a lower-risk exit node.";
  }
  return isZh
    ? "无法连通该服务，请检查本地代理规则、TUN 路由或网络超时情况。"
    : "Service unreachable. Check your proxy rules, TUN routing, or network timeout.";
}
