import zlib from "node:zlib";

export type SupportedCompressionEncoding = "br" | "gzip";

const COMPRESSIBLE_EXTENSIONS = new Set([
  ".html",
  ".js",
  ".mjs",
  ".css",
  ".json",
  ".svg",
  ".txt",
  ".xml",
  ".webmanifest",
  ".map",
]);

export const MIN_COMPRESS_BYTES = 1024;
const MAX_CACHE_ENTRIES = 64;

export function isCompressibleStaticExt(ext: string): boolean {
  return COMPRESSIBLE_EXTENSIONS.has(ext.toLowerCase());
}

/**
 * Picks the best supported compression encoding from an HTTP Accept-Encoding header.
 * Respects `q=0` explicit opt-outs (e.g. `br;q=0, gzip;q=1`).
 */
export function selectStaticEncoding(
  acceptEncodingHeader: string | undefined | null,
): SupportedCompressionEncoding | null {
  if (!acceptEncodingHeader) return null;
  const quality = new Map<string, number>();
  for (const rawPart of acceptEncodingHeader.toLowerCase().split(",")) {
    const part = rawPart.trim();
    if (!part) continue;
    const [tokenRaw, ...params] = part.split(";").map((s) => s.trim());
    if (!["br", "gzip", "*", "identity"].includes(tokenRaw)) continue;
    const weight = params.find((param) => /^q\s*=/.test(param));
    const q = weight === undefined ? 1 : Number(weight.slice(weight.indexOf("=") + 1));
    quality.set(tokenRaw, q >= 0 && q <= 1 ? q : 0);
  }
  const wildcard = quality.get("*") ?? 0;
  const br = quality.get("br") ?? wildcard;
  const gzip = quality.get("gzip") ?? wildcard;
  const best = Math.max(br, gzip);
  if (best === 0 || best < (quality.get("identity") ?? 0)) return null;
  return br >= gzip ? "br" : "gzip";
}

export class StaticCompressionCache {
  private readonly cache = new Map<string, Buffer>();

  compress(params: {
    cacheKey: string;
    ext: string;
    content: Buffer;
    acceptEncoding: string | undefined | null;
  }): { body: Buffer; encoding: SupportedCompressionEncoding | null; compressible: boolean } {
    const compressible = isCompressibleStaticExt(params.ext);
    if (!compressible || params.content.byteLength < MIN_COMPRESS_BYTES) {
      return { body: params.content, encoding: null, compressible };
    }
    const encoding = selectStaticEncoding(params.acceptEncoding);
    if (!encoding) {
      return { body: params.content, encoding: null, compressible };
    }

    const fullKey = `${params.cacheKey}:${encoding}`;
    const cached = this.cache.get(fullKey);
    if (cached) {
      // Refresh LRU insertion order
      this.cache.delete(fullKey);
      this.cache.set(fullKey, cached);
      return { body: cached, encoding, compressible };
    }

    const compressed =
      encoding === "br"
        ? zlib.brotliCompressSync(params.content, {
            params: {
              [zlib.constants.BROTLI_PARAM_QUALITY]: 5,
            },
          })
        : zlib.gzipSync(params.content, { level: 6 });

    if (compressed.byteLength >= params.content.byteLength) {
      return { body: params.content, encoding: null, compressible };
    }

    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(fullKey, compressed);
    return { body: compressed, encoding, compressible };
  }

  clear(): void {
    this.cache.clear();
  }
}
