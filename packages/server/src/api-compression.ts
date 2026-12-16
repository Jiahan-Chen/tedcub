import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import type { Context, MiddlewareHandler } from "hono";
import { MIN_COMPRESS_BYTES, selectStaticEncoding } from "./static-compression.js";

const compressBr = promisify(brotliCompress);
const compressGzip = promisify(gzip);
const compressible = /^(?:application\/(?:json|[\w.+-]+\+json|xml|javascript)|text\/(?:plain|markdown|html|css|csv|xml))$/i;

// Fetch exposes even a JSON string as a ReadableStream. Remember buffered
// responses on this request only, without reading unknown streams to probe them.
function trackBufferedResponses(c: Context) {
  let buffered: Response | undefined;
  const remember = (res: Response) => {
    buffered = res;
    return res;
  };
  function track<T extends (...args: never[]) => Response | Promise<Response>>(fn: T): T {
    return new Proxy(fn, {
      apply(target, thisArg, args) {
        const res = Reflect.apply(target, thisArg, args);
        if (args[0] instanceof ReadableStream) return res;
        return res instanceof Promise ? res.then(remember) : remember(res);
      },
    });
  }
  c.json = track(c.json);
  c.text = track(c.text);
  c.html = track(c.html);
  c.body = track(c.body);
  c.newResponse = track(c.newResponse);
  // CORS can cause Hono to wrap the same body in a new Response.
  return (res: Response) => buffered && (res === buffered || res.body === buffered.body);
}

export const apiCompression: MiddlewareHandler = async (c, next) => {
  const encoding = c.req.method === "HEAD" ? null : selectStaticEncoding(c.req.header("Accept-Encoding"));
  const isBuffered = encoding && trackBufferedResponses(c);
  await next();

  const res = c.res;
  const { headers, status } = res;
  const vary = (headers.get("Vary") ?? "").split(",").map((token) => token.trim().toLowerCase());
  if (!vary.includes("*") && !vary.includes("accept-encoding")) {
    c.header("Vary", "Accept-Encoding", { append: true });
  }
  if (!encoding || !isBuffered?.(res) || c.req.raw.signal.aborted) return;

  const mime = headers.get("Content-Type")?.split(";", 1)[0].trim() ?? "";
  if (
    status === 204 || status === 205 || status === 206 || status === 304 ||
    !compressible.test(mime) ||
    headers.has("Content-Encoding") || headers.has("Transfer-Encoding") ||
    headers.has("Content-Range") || headers.has("Accept-Ranges") ||
    headers.has("Content-Disposition") || headers.get("X-Accel-Buffering") === "no" ||
    /(?:^|,)\s*no-transform\s*(?:,|$)/i.test(headers.get("Cache-Control") ?? "")
  ) return;

  const length = headers.get("Content-Length");
  if (length !== null && Number(length) < MIN_COMPRESS_BYTES) return;

  const raw = Buffer.from(await res.arrayBuffer());
  let body = raw;
  if (raw.length >= MIN_COMPRESS_BYTES) {
    try {
      const compressed = encoding === "br"
        ? await compressBr(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } })
        : await compressGzip(raw);
      if (compressed.length < raw.length) body = compressed;
    } catch {
      // A completed write must not look like a failed request if zlib fails.
      console.warn("[api-compression] Could not compress response, sending original bytes");
    }
  }
  c.res = new Response(body, res);
  if (body !== raw) {
    // Hono copies the old headers when replacing c.res, so update these last.
    c.res.headers.set("Content-Encoding", encoding);
    c.res.headers.delete("Content-Length");
  }
};
