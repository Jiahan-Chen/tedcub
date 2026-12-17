# Limit 出口连通性接口 v1

## 请求和缓存

| 路由 | 行为 |
| --- | --- |
| `GET /api/connectivity` | 首次访问或快照完成满 90 秒时发起探测。快照在 90 秒内直接返回。 |
| `POST /api/connectivity/refresh` | 主动重测，无请求参数。上一轮完成后 5 秒内返回 `429`。已有一轮在执行时直接等待该轮结果。 |

快照按服务进程缓存在内存。缓存未命中的 GET 与 POST 共用同一轮探测。有新鲜快照时，GET 可以在主动刷新期间继续读取它。两条路由均使用现有 `/api/*` 访问控制和 `Cache-Control: no-store`。前端进入 Limit 页时请求 GET，用户点击重新检测时请求 POST。

## 响应

两个接口均在成功生成快照后返回 HTTP `200`。三家均未连接时也会返回快照，前端按各卡状态展示。

```ts
type ConnectivityStatus = "available" | "degraded" | "region_blocked" | "unreachable";
type ProbeReason =
  | "ok" | "auth_required" | "redirect" | "unexpected_redirect"
  | "region_blocked" | "cf_challenge" | "cf_access_denied" | "unexpected_http"
  | "proxy_error" | "timeout" | "network_error" | "transport_unavailable";

interface ProbeResult {
  status: ConnectivityStatus;
  httpStatus: number | null; // 没有收到目标 HTTP 响应时为 null
  reason: ProbeReason;
  latencyMs: number; // 整数，含重试与退避
}

interface ConnectivitySnapshot {
  checkedAt: string; // ISO 8601 UTC，整轮完成时间
  providers: {
    provider: "openai" | "anthropic" | "google";
    status: ConnectivityStatus;
    countryCode: string | null; // 如 SG
    colo: string | null; // 如 SIN
    maskedIp: string | null; // 如 203.0.*.* 或 2001:*:*:*
    api: ProbeResult;
    web: ProbeResult;
    latencyMs: number; // API 和 Web 分项中的最大耗时
    hintZh: string | null;
    hintEn: string | null;
    checkedAt: string; // ISO 8601 UTC，本服务检查完成时间
  }[];
}
```

`providers` 固定按 GPT、Claude、Gemini 排序。地区、机房或 IP 缺失时分别为 `null`。`available` 状态下两个提示字段均为 `null`。Gemini 的 Web 分项汇总 Gemini App 和 AI Studio，`httpStatus` 与 `reason` 来自优先展示的异常入口，只有一个入口可达时为 `degraded`。

| HTTP | 响应 |
| --- | --- |
| `429` | `{ error: string, code: "CONNECTIVITY_COOLDOWN", retryAfterMs: number }`。响应头 `Retry-After` 是向上取整的秒数，前端可保留原快照。 |
| `503` | `{ error: string, code: "CONNECTIVITY_CHECK_FAILED" }`，服务端无法生成快照。 |
| `401` / `403` | 沿用全局访问控制的局域网身份验证或访问关闭响应。与快照中的上游 `api.httpStatus` 独立。 |

## 判定规则

| 服务 | API 可达信号 | API 地区限制信号 | Web 和出口信号 |
| --- | --- | --- | --- |
| GPT | 无密钥 `401` 且为 `invalid_request_error` 或 `authentication_error`，或成功返回模型列表 | `unsupported_country_region_territory` 或明确的地区错误文本 | 根路径及登录跳转，使用 ChatGPT 自身的 Cloudflare trace 读取地区、机房和出口 IP |
| Claude | 无密钥 `401 authentication_error`，或成功返回模型列表 | `403` 等 4xx 中的明确地区错误文本 | `/login` 及 `/unavailable` 等地区跳转，使用 Claude 自身的 Cloudflare trace。当 `/login` 仅触发 `cf-mitigated: challenge`（非 Error 1020、非地区跳转）且同源 trace 地区不在受限名单内时，追加探测同源免质询入口 `/robots.txt`；返回非 HTML `200` 且无地区拒绝时判 Web 可用，否则保持受限或对应封锁状态 |
| Gemini | 无密钥 `403 PERMISSION_DENIED`，或成功返回模型列表 | `FAILED_PRECONDITION` 携带地区限制说明，或明确的 `User location is not supported` 类错误 | 同时检查 Gemini App（`/app`）和 AI Studio（`/`），识别 `available-regions`、`unsupported` 跳转与地区提示。Google 无官方地区 trace，`countryCode`、`colo` 与 `maskedIp` 保持 `null`；API 与两个 Web 入口均可达且无地区拒绝时直接判 `available`，界面展示「未公布地区」且不降级 |

明确的地区拒绝报告为 `region_blocked`，即使同服务另一入口可达。API 与全部 Web 入口均无法连接时报告 `unreachable`。Cloudflare 错误 1020、未通过同源免质询校验的 Cloudflare 挑战、意外 HTTP 或跳转、部分入口无法连接、支持官方 trace 的服务无法确认出口地区，以及受限地区名单命中但无明确拒绝时，报告 `degraded`。地区名单包括 CN、HK、MO、RU、BY、KP、IR、SY 和 CU。提供官方 trace 的服务需 API、Web 入口可达且已确认出口地区未命中名单才报告 `available`；无官方 trace 的服务（Gemini）在 API 与全部 Web 入口可达且无地区拒绝时报告 `available`。无密钥鉴权响应只验证网关可达性。 [Cloudflare 挑战响应](https://developers.cloudflare.com/cloudflare-challenges/challenge-types/challenge-pages/detect-response/) · [Cloudflare 1020](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1020/) · [Gemini API 和 AI Studio 的支持地区](https://ai.google.dev/gemini-api/docs/available-regions)

探测使用系统 `curl` 访问固定 HTTPS 地址。代理优先读取 `HTTPS_PROXY` 和 `ALL_PROXY`，仅配置 `HTTP_PROXY` 时沿用该代理。应用 `NO_PROXY`，兼容对应小写变量。系统透明代理由网络层处理。每项单次最长 7 秒，瞬时传输故障最多重试一次，重定向只解析。响应只包含固定原因码、校验后的地区与机房代码以及脱敏地址。
