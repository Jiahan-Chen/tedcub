export const DEFAULT_ROOMS_RETRY_DELAYS_MS = [500, 1500] as const;
export const DEFAULT_REQUEST_TIMEOUT_MS = 15000;

export interface RetryOptions {
  retryDelaysMs?: readonly number[];
  /** Per-attempt timeout; a timed-out attempt counts as a retryable failure. */
  timeoutMs?: number;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onRetry?: (attempt: number, error: unknown, nextDelayMs: number) => void;
}

export function createAbortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

export function createTimeoutError(timeoutMs: number): Error {
  const err = new Error(`Request timed out after ${timeoutMs}ms`);
  err.name = "TimeoutError";
  return err;
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

export function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && err.name === "TimeoutError";
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Runs one loader attempt with a hard timeout and full cancellation support.
 * The loader receives a per-attempt AbortSignal that is aborted both when the
 * external signal aborts (real cancellation, no further requests) and when the
 * timeout fires (hung / black-holed connections must surface as a retryable failure).
 */
export function runAttemptWithTimeout<T>(
  loader: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<T> {
  if (externalSignal?.aborted) return Promise.reject(createAbortError());
  if (!(timeoutMs > 0)) {
    return Promise.resolve().then(() => loader(externalSignal ?? new AbortController().signal));
  }

  const attemptController = new AbortController();
  const onExternalAbort = () => attemptController.abort();
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbortReject: (() => void) | undefined;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      attemptController.abort();
      reject(createTimeoutError(timeoutMs));
    }, timeoutMs);
  });
  const abortPromise = new Promise<never>((_, reject) => {
    onAbortReject = () => reject(createAbortError());
    externalSignal?.addEventListener("abort", onAbortReject, { once: true });
  });

  return Promise.race([
    Promise.resolve()
      .then(() => loader(attemptController.signal))
      .catch((err) => {
        if (externalSignal?.aborted) throw createAbortError();
        if (attemptController.signal.aborted) throw createTimeoutError(timeoutMs);
        throw err;
      }),
    timeoutPromise,
    abortPromise,
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
    if (onAbortReject) externalSignal?.removeEventListener("abort", onAbortReject);
  });
}

/**
 * Runs an async loader with bounded backoff retries. Used for initial `/api/rooms`
 * bootstrap so transient weak-network timeouts recover without dropping into an empty state.
 * Each attempt is bounded by `timeoutMs` (default 15s) so permanently hung requests
 * become retryable failures and eventually surface the error + retry UI.
 */
export async function fetchWithBackoffRetry<T>(
  loader: (signal: AbortSignal) => Promise<T>,
  options?: RetryOptions,
): Promise<T> {
  const retryDelaysMs = options?.retryDelaysMs ?? DEFAULT_ROOMS_RETRY_DELAYS_MS;
  const sleep = options?.sleep ?? defaultSleep;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const signal = options?.signal;

  let attempt = 0;
  for (;;) {
    if (signal?.aborted) throw createAbortError();
    try {
      return await runAttemptWithTimeout(loader, timeoutMs, signal);
    } catch (err) {
      if (signal?.aborted || isAbortError(err) || attempt >= retryDelaysMs.length) {
        throw err;
      }
      const delayMs = retryDelaysMs[attempt] ?? 0;
      attempt += 1;
      options?.onRetry?.(attempt, err, delayMs);
      await sleep(delayMs, signal);
    }
  }
}

export interface BootstrapLoaders<TRooms, THealth, TTrails, THub, TTraces> {
  listRooms: (signal?: AbortSignal) => Promise<TRooms>;
  health: (signal?: AbortSignal) => Promise<THealth>;
  listTrails: (signal?: AbortSignal) => Promise<TTrails>;
  getHub: (signal?: AbortSignal) => Promise<THub>;
  listTraces: (signal?: AbortSignal) => Promise<TTraces>;
}

export interface BootstrapCallbacks<TRooms, THealth, TTrails, THub, TTraces> {
  onRooms?: (res: TRooms) => void;
  onHealth?: (res: THealth) => void;
  onTrails?: (res: TTrails) => void;
  onHub?: (res: THub) => void;
  onTraces?: (res: TTraces) => void;
}

/**
 * Decouples critical room-list loading from secondary diagnostic endpoints.
 * `health`, `trails`, `hub`, and `traces` are dispatched in parallel with isolated
 * `.catch()` handlers so slow or failing diagnostics can never block or reject room rendering.
 * All five calls receive an AbortSignal so a superseded boot (retry / unmount) really
 * cancels the in-flight requests instead of only ignoring their callbacks.
 */
export async function loadBootstrapCriticalAndSecondary<
  TRooms,
  THealth,
  TTrails,
  THub,
  TTraces,
>(
  loaders: BootstrapLoaders<TRooms, THealth, TTrails, THub, TTraces>,
  callbacks: BootstrapCallbacks<TRooms, THealth, TTrails, THub, TTraces>,
  options?: RetryOptions,
): Promise<TRooms> {
  const signal = options?.signal;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const isActive = () => !signal?.aborted;

  const runSecondary = <T,>(
    loader: (signal?: AbortSignal) => Promise<T>,
    onResult?: (res: T) => void,
  ) => {
    void runAttemptWithTimeout((attemptSignal) => loader(attemptSignal), timeoutMs, signal)
      .then((res) => {
        if (isActive()) onResult?.(res);
      })
      .catch(() => {});
  };

  // Launch health and secondary diagnostics in parallel without coupling them to listRooms.
  runSecondary(loaders.health, callbacks.onHealth);
  runSecondary(loaders.listTrails, callbacks.onTrails);
  runSecondary(loaders.getHub, callbacks.onHub);
  runSecondary(loaders.listTraces, callbacks.onTraces);

  const roomsRes = await fetchWithBackoffRetry(
    (attemptSignal) => loaders.listRooms(attemptSignal),
    options,
  );
  if (isActive()) {
    callbacks.onRooms?.(roomsRes);
  }
  return roomsRes;
}

/**
 * Guards against mislabeling scheduled tasks as "Agent deleted" while the room list
 * is still booting/loading or failed to load under weak network conditions.
 */
export function isTaskRoomDeleted(
  taskRoom: unknown,
  options?: { roomsLoading?: boolean; roomsLoadFailed?: boolean },
): boolean {
  if (options?.roomsLoading || options?.roomsLoadFailed) {
    return false;
  }
  return !taskRoom;
}
