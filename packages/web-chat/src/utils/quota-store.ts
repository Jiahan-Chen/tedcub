import { useEffect, useSyncExternalStore } from "react";
import { api } from "../api";
import { parseQuotaSnapshot, type QuotaSnapshotView } from "./quota-view";

/**
 * Shared quota snapshot store so the composer pill, the rail badge and the overview stage
 * read one cached snapshot instead of each polling the server.
 * - GET /api/quotas is cheap (memory/disk snapshot); polled every 15s while anything is mounted.
 * - POST /api/quotas/refresh is guarded client-side (one in flight) on top of the server single-flight.
 */

export interface QuotaStoreState {
  snapshot: QuotaSnapshotView | null;
  loading: boolean;
  refreshing: boolean;
  /** Last request error (human readable); the previous snapshot is kept. */
  error: string | null;
  /** True when the endpoint is not deployed (404) — UI hides quota affordances. */
  unavailable: boolean;
}

const POLL_MS = 15_000;
const AFTER_TURN_DELAY_MS = 10_000;

let state: QuotaStoreState = {
  snapshot: null,
  loading: false,
  refreshing: false,
  error: null,
  unavailable: false,
};
const listeners = new Set<() => void>();
let loadInflight: Promise<void> | null = null;
let refreshInflight: Promise<void> | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let afterTurnTimer: ReturnType<typeof setTimeout> | null = null;
let activeUsers = 0;

function setState(patch: Partial<QuotaStoreState>) {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

function isNotFound(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  // 404 JSON/HTML bodies, or an SPA fallback page that fails JSON parsing.
  return /\b404\b|not found|Cannot (GET|POST)|Unexpected token|is not valid JSON/i.test(msg);
}

function describeError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.length > 160 ? `${msg.slice(0, 160)}…` : msg;
}

export function loadQuotas(): Promise<void> {
  if (loadInflight) return loadInflight;
  setState({ loading: true });
  loadInflight = api
    .getQuotas()
    .then((raw) => {
      setState({ snapshot: parseQuotaSnapshot(raw), error: null, unavailable: false });
    })
    .catch((err) => {
      setState({ error: describeError(err), unavailable: isNotFound(err) });
    })
    .finally(() => {
      loadInflight = null;
      setState({ loading: false });
    });
  return loadInflight;
}

export function refreshQuotas(): Promise<void> {
  if (refreshInflight) return refreshInflight;
  setState({ refreshing: true });
  refreshInflight = api
    .refreshQuotas()
    .then((raw) => {
      setState({ snapshot: parseQuotaSnapshot(raw), error: null, unavailable: false });
    })
    .catch((err) => {
      setState({ error: describeError(err), unavailable: isNotFound(err) });
    })
    .finally(() => {
      refreshInflight = null;
      setState({ refreshing: false });
    });
  return refreshInflight;
}

export async function useQuotaResetCard(
  targetKey: string,
  cardIndex?: number,
): Promise<{ ok: boolean; message: string }> {
  const res = await api.useQuotaResetCard({
    targetKey,
    ...(cardIndex !== undefined ? { cardIndex } : {}),
  });
  if (res.snapshot) {
    setState({ snapshot: parseQuotaSnapshot(res.snapshot), error: null, unavailable: false });
  } else {
    void loadQuotas();
  }
  return { ok: res.ok !== false, message: res.message || "" };
}

/** Server refreshes ~6s after a turn ends; re-read the snapshot once that has landed. */
export function notifyQuotaTurnFinished() {
  if (afterTurnTimer) clearTimeout(afterTurnTimer);
  afterTurnTimer = setTimeout(() => {
    afterTurnTimer = null;
    void loadQuotas();
  }, AFTER_TURN_DELAY_MS);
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

function retain() {
  activeUsers += 1;
  if (activeUsers === 1) {
    if (!state.snapshot && !state.unavailable) void loadQuotas();
    pollTimer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (!state.unavailable) void loadQuotas();
    }, POLL_MS);
  }
}

function release() {
  activeUsers = Math.max(0, activeUsers - 1);
  if (activeUsers === 0 && pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

export function useQuotaStore(enabled = true): QuotaStoreState {
  useEffect(() => {
    if (!enabled) return;
    retain();
    return release;
  }, [enabled]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
