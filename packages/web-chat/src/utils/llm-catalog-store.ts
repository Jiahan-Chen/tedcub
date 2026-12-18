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
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function setState(patch: Partial<LlmCatalogState>) {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

export function loadLlmCatalog(force = false): Promise<void> {
  if (inflight) return inflight;
  if (!force && loadedAt && Date.now() - loadedAt < CLIENT_TTL_MS) return Promise.resolve();
  setState({ loading: true });
  inflight = api
    .getLlmCatalog(force ? { refresh: true } : undefined)
    .then((raw) => {
      setState({ catalog: parseLlmCatalog(raw), error: null });
    })
    .catch((err) => {
      setState({ error: err instanceof Error ? err.message : String(err) });
    })
    .finally(() => {
      loadedAt = Date.now();
      inflight = null;
      setState({ loading: false });
    });
  return inflight;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot() {
  return state;
}

export function useLlmCatalog(enabled = true): LlmCatalogState {
  useEffect(() => {
    if (enabled) void loadLlmCatalog();
  }, [enabled]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
