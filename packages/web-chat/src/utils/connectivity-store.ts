import { useEffect, useSyncExternalStore } from "react";
import { api } from "../api";
import { parseConnectivitySnapshot, type ConnectivitySnapshotView } from "./connectivity-view";

/**
 * Dedicated store for GPT / Claude / Gemini exit connectivity & region availability.
 * - No background polling (avoids triggering Cloudflare risk controls).
 * - Loads cached snapshot on entering the Limit page and refreshes only on explicit user click.
 * - Independent of quota-store so connectivity checks never block quota loading/refreshing.
 */

export interface ConnectivityStoreState {
  snapshot: ConnectivitySnapshotView | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  cooldownRemainingMs: number | null;
  unavailable: boolean;
}

export interface ConnectivityRefreshResponse {
  payload: unknown;
  cooldown: boolean;
  retryAfterMs: number | null;
}

export interface ConnectivityTransport {
  getConnectivity: () => Promise<unknown>;
  refreshConnectivity: () => Promise<ConnectivityRefreshResponse>;
}

const INITIAL_STATE: ConnectivityStoreState = {
  snapshot: null,
  loading: false,
  refreshing: false,
  error: null,
  cooldownRemainingMs: null,
  unavailable: false,
};

function isRouteUnavailable(err: unknown): boolean {
  if (err && typeof err === "object") {
    const record = err as { status?: unknown; missingRoute?: unknown };
    if (record.missingRoute === true) return true;
    if (typeof record.status === "number") {
      return record.status === 404;
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\b404\b|Cannot (GET|POST)\b/i.test(msg);
}

function describeError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const firstLine = msg.split(/\r?\n/)[0]?.trim() || msg;
  return firstLine.length > 160 ? `${firstLine.slice(0, 160)}…` : firstLine;
}

export function createConnectivityStore(transport: ConnectivityTransport) {
  let state: ConnectivityStoreState = { ...INITIAL_STATE };
  const listeners = new Set<() => void>();
  let loadInflight: Promise<void> | null = null;
  let refreshInflight: Promise<void> | null = null;

  function setState(patch: Partial<ConnectivityStoreState>) {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  }

  function loadConnectivity(): Promise<void> {
    if (loadInflight) return loadInflight;
    setState({ loading: true, error: null });
    loadInflight = transport
      .getConnectivity()
      .then((raw) => {
        const parsed = parseConnectivitySnapshot(raw);
        setState({
          snapshot: parsed,
          error: null,
          cooldownRemainingMs: parsed.cooldownRemainingMs,
          unavailable: false,
        });
      })
      .catch((err) => {
        setState({
          error: describeError(err),
          unavailable: isRouteUnavailable(err),
        });
      })
      .finally(() => {
        loadInflight = null;
        setState({ loading: false });
      });
    return loadInflight;
  }

  function refreshConnectivity(): Promise<void> {
    if (refreshInflight) return refreshInflight;
    setState({ refreshing: true, error: null, cooldownRemainingMs: null });
    refreshInflight = transport
      .refreshConnectivity()
      .then((res) => {
        const parsed = res.payload !== null && res.payload !== undefined ? parseConnectivitySnapshot(res.payload) : null;
        const hasValidProviders = Boolean(parsed && parsed.providers.length > 0);
        const nextSnapshot = hasValidProviders ? parsed : state.snapshot ?? parsed;
        const cooldownMs = res.retryAfterMs ?? parsed?.cooldownRemainingMs ?? (res.cooldown ? 5_000 : null);
        setState({
          snapshot: nextSnapshot,
          error: null,
          cooldownRemainingMs: res.cooldown ? cooldownMs : null,
          unavailable: false,
        });
      })
      .catch((err) => {
        setState({
          error: describeError(err),
          unavailable: isRouteUnavailable(err),
        });
      })
      .finally(() => {
        refreshInflight = null;
        setState({ refreshing: false });
      });
    return refreshInflight;
  }

  function dismissCooldown() {
    if (state.cooldownRemainingMs !== null) {
      setState({ cooldownRemainingMs: null });
    }
  }

  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function getSnapshot(): ConnectivityStoreState {
    return state;
  }

  return {
    loadConnectivity,
    refreshConnectivity,
    dismissCooldown,
    subscribe,
    getSnapshot,
  };
}

const defaultStore = createConnectivityStore({
  getConnectivity: () => api.getConnectivity(),
  refreshConnectivity: () => api.refreshConnectivity(),
});

export const loadConnectivity = defaultStore.loadConnectivity;
export const refreshConnectivity = defaultStore.refreshConnectivity;
export const dismissConnectivityCooldown = defaultStore.dismissCooldown;

export function useConnectivityStore(enabled = true): ConnectivityStoreState {
  useEffect(() => {
    if (!enabled) return;
    void defaultStore.loadConnectivity();
  }, [enabled]);
  return useSyncExternalStore(defaultStore.subscribe, defaultStore.getSnapshot, defaultStore.getSnapshot);
}
