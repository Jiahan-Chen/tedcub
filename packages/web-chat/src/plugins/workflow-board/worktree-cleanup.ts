import { useLayoutEffect, useMemo, useRef } from "react";

export interface CleanupConfirmation {
  confirmationId: string;
  warnings: string[];
}

export function extractCleanupConfirmation(error: unknown): CleanupConfirmation | null {
  if (!error || typeof error !== "object" || !("status" in error) || error.status !== 409 ||
      !("payload" in error) || !error.payload || typeof error.payload !== "object") return null;
  const payload = error.payload as Record<string, unknown>;
  const { confirmationId, warnings } = payload;
  if (payload.code !== "CONFIRMATION_REQUIRED" || payload.requiresConfirmation !== true ||
      typeof confirmationId !== "string" || !confirmationId.trim() ||
      !Array.isArray(warnings) || !warnings.length ||
      warnings.some((warning) => typeof warning !== "string" || !warning.trim())) return null;
  return { confirmationId, warnings };
}

// The request object is the generation marker and also locks out synchronous double clicks.
export function useWorktreeCleanupRequest(targetKey: string) {
  const current = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => {
    const request = current.current;
    current.current = null;
    request?.abort();
  }, [targetKey]);

  return useMemo(() => ({
    begin() {
      if (current.current) return null;
      const request = new AbortController();
      current.current = request;
      return request;
    },
    isCurrent(request: AbortController) {
      return current.current === request;
    },
    finish(request: AbortController) {
      if (current.current !== request) return false;
      current.current = null;
      return true;
    },
  }), []);
}

export function cleanupRequestSignal(request: AbortController): AbortSignal {
  return AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]);
}
