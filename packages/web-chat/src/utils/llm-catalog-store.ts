import { useEffect, useSyncExternalStore } from "react";
import { api } from "../api";
import { parseLlmCatalog, type LlmCatalog } from "./llm-effort";

/**
 * Shared dynamic model/effort catalog (GET /api/llm/catalog). The server already caches with a
 * TTL; the client re-reads at most every 5 minutes. On error the composer falls back to the
 * health model lists, so this store never blocks model switching.
 */

export interface LlmCatalogState {
  catalog: LlmCatalog | null;
  loading: boolean;
  error: string | null;
}

const CLIENT_TTL_MS = 5 * 60_000;

let state: LlmCatalogState = { catalog: null, loading: false, error: null };
let loadedAt = 0;
let inflightNormal: Promise<void> | null = null;
let inflightForce: Promise<void> | null = null;
let requestSeq = 0;
let latestAppliedSeq = 0;
const listeners = new Set<() => void>();

function setState(patch: Partial<LlmCatalogState>) {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

async function executeCatalogRequest(force: boolean): Promise<void> {
  const seq = ++requestSeq;
  if (!state.loading) {
    setState({ loading: true });
  }
  try {
    const raw = await api.getLlmCatalog(force ? { refresh: true } : undefined);
    if (seq < latestAppliedSeq) return;
    latestAppliedSeq = seq;
    loadedAt = Date.now();
    setState({ catalog: parseLlmCatalog(raw), error: null });
  } catch (err) {
    if (seq < latestAppliedSeq) return;
    const msg = err instanceof Error ? err.message : String(err);
    setState({ error: msg });
  }
}

export function loadLlmCatalog(force = false): Promise<void> {
  if (force) {
    if (inflightForce) return inflightForce;
    const waitNormal = inflightNormal;
    let forcePromise: Promise<void>;
    const runForce = (): Promise<void> =>
      executeCatalogRequest(true).finally(() => {
        if (inflightForce === forcePromise) {
          inflightForce = null;
        }
        if (!inflightNormal && !inflightForce) {
          setState({ loading: false });
        }
      });

    forcePromise = waitNormal ? waitNormal.then(runForce, runForce) : runForce();
    inflightForce = forcePromise;
    if (!state.loading) {
      setState({ loading: true });
    }
    return forcePromise;
  }

  if (inflightForce) return inflightForce;
  if (inflightNormal) return inflightNormal;
  if (loadedAt && Date.now() - loadedAt < CLIENT_TTL_MS) return Promise.resolve();

  let normalPromise: Promise<void>;
  normalPromise = executeCatalogRequest(false).finally(() => {
    if (inflightNormal === normalPromise) {
      inflightNormal = null;
    }
    if (!inflightNormal && !inflightForce) {
      setState({ loading: false });
    }
  });
  inflightNormal = normalPromise;
  return normalPromise;
}

/** Test-only helper to reset module-level catalog store state between test cases. */
export function resetLlmCatalogStoreForTest(): void {
  state = { catalog: null, loading: false, error: null };
  loadedAt = 0;
  inflightNormal = null;
  inflightForce = null;
  requestSeq = 0;
  latestAppliedSeq = 0;
  for (const l of listeners) l();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getLlmCatalogSnapshot(): LlmCatalogState {
  return state;
}

export function useLlmCatalog(enabled = true): LlmCatalogState {
  useEffect(() => {
    if (enabled) void loadLlmCatalog();
  }, [enabled]);
  return useSyncExternalStore(subscribe, getLlmCatalogSnapshot, getLlmCatalogSnapshot);
}
