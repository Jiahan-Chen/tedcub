import assert from "node:assert/strict";
import test from "node:test";
import {
  fetchWithBackoffRetry,
  isAbortError,
  isTaskRoomDeleted,
  isTimeoutError,
  loadBootstrapCriticalAndSecondary,
} from "./bootstrap";

test("loadBootstrapCriticalAndSecondary resolves rooms even when diagnostics fail or hang indefinitely", async () => {
  const received: string[] = [];
  const never = () => new Promise<never>(() => {});

  const result = await loadBootstrapCriticalAndSecondary(
    {
      listRooms: async () => ({ rooms: [{ id: "room_1" }], personas: [{ id: "p_1" }] }),
      health: async () => {
        throw new Error("health timeout");
      },
      listTrails: never,
      getHub: async () => {
        throw new Error("hub 503");
      },
      listTraces: never,
    },
    {
      onRooms: () => received.push("rooms"),
      onHealth: () => received.push("health"),
      onTrails: () => received.push("trails"),
      onHub: () => received.push("hub"),
      onTraces: () => received.push("traces"),
    },
    { retryDelaysMs: [], timeoutMs: 25 },
  );

  assert.deepEqual(result, { rooms: [{ id: "room_1" }], personas: [{ id: "p_1" }] });
  assert.deepEqual(received, ["rooms"]);
  // Hung diagnostics time out independently and never surface callbacks.
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(received, ["rooms"]);
});

test("fetchWithBackoffRetry retries failed listRooms with backoff delays and succeeds on recovery", async () => {
  let attempts = 0;
  const delays: number[] = [];

  const res = await fetchWithBackoffRetry(
    async () => {
      attempts += 1;
      if (attempts < 3) {
        throw new Error(`network flake #${attempts}`);
      }
      return { ok: true, attempts };
    },
    {
      retryDelaysMs: [500, 1500],
      sleep: async (ms) => {
        delays.push(ms);
      },
    },
  );

  assert.deepEqual(res, { ok: true, attempts: 3 });
  assert.deepEqual(delays, [500, 1500]);
});

test("fetchWithBackoffRetry times out a permanently hung attempt and recovers on retry", async () => {
  let attempts = 0;
  const firstAttemptSignals: boolean[] = [];

  const res = await fetchWithBackoffRetry(
    (signal) => {
      attempts += 1;
      if (attempts === 1) {
        return new Promise<{ ok: boolean; attempts: number }>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            firstAttemptSignals.push(signal.aborted);
            reject(new Error("request aborted by timeout"));
          });
        });
      }
      return Promise.resolve({ ok: true, attempts });
    },
    { retryDelaysMs: [5], timeoutMs: 25, sleep: async () => {} },
  );

  assert.deepEqual(res, { ok: true, attempts: 2 });
  assert.equal(attempts, 2);
  // The hung in-flight attempt was really cancelled via its AbortSignal.
  assert.deepEqual(firstAttemptSignals, [true]);
});

test("fetchWithBackoffRetry rejects with TimeoutError after retries exhaust on hung requests", async () => {
  let attempts = 0;

  await assert.rejects(
    () =>
      fetchWithBackoffRetry(
        (signal) =>
          new Promise<{ ok: true }>((_resolve, reject) => {
            attempts += 1;
            signal.addEventListener("abort", () => reject(new Error("hung")));
          }),
        { retryDelaysMs: [1, 1], timeoutMs: 15, sleep: async () => {} },
      ),
    (err) => isTimeoutError(err),
  );
  assert.equal(attempts, 3);
});

test("fetchWithBackoffRetry stops issuing new requests once the signal aborts", async () => {
  const controller = new AbortController();
  let attempts = 0;
  const startedSignals: AbortSignal[] = [];

  const promise = fetchWithBackoffRetry(
    (signal) => {
      attempts += 1;
      startedSignals.push(signal);
      return new Promise<{ ok: true }>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted in flight")));
      });
    },
    {
      retryDelaysMs: [5000, 5000],
      timeoutMs: 60000,
      signal: controller.signal,
      sleep: async () => {},
    },
  );
  setTimeout(() => controller.abort(), 10);

  await assert.rejects(() => promise, (err) => isAbortError(err));
  assert.equal(attempts, 1);
  assert.equal(startedSignals[0]?.aborted, true);
});

test("loadBootstrapCriticalAndSecondary aborts hung listRooms and never emits onRooms", async () => {
  const controller = new AbortController();
  let roomsCalls = 0;
  const received: string[] = [];

  const promise = loadBootstrapCriticalAndSecondary(
    {
      listRooms: (signal) => {
        roomsCalls += 1;
        return new Promise<{ rooms: unknown[]; personas: unknown[] }>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted in flight")));
        });
      },
      health: async () => "h",
      listTrails: async () => "t",
      getHub: async () => "hub",
      listTraces: async () => "tr",
    },
    {
      onRooms: () => received.push("rooms"),
    },
    {
      retryDelaysMs: [5000, 5000],
      timeoutMs: 60000,
      signal: controller.signal,
      sleep: async () => {},
    },
  );
  setTimeout(() => controller.abort(), 10);

  await assert.rejects(() => promise, (err) => isAbortError(err));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(roomsCalls, 1);
  assert.deepEqual(received, []);
});

test("fetchWithBackoffRetry throws after exhausting retries and respects AbortSignal", async () => {
  let attempts = 0;
  await assert.rejects(
    () =>
      fetchWithBackoffRetry(
        async () => {
          attempts += 1;
          throw new Error("offline");
        },
        {
          retryDelaysMs: [100, 200],
          sleep: async () => {},
        },
      ),
    /offline/,
  );
  assert.equal(attempts, 3);

  const controller = new AbortController();
  let abortedAttempts = 0;
  await assert.rejects(
    () =>
      fetchWithBackoffRetry(
        async () => {
          abortedAttempts += 1;
          controller.abort();
          throw new Error("transient");
        },
        {
          retryDelaysMs: [100, 200],
          signal: controller.signal,
          sleep: async () => {},
        },
      ),
    (err) => err instanceof Error && (err.message === "transient" || isAbortError(err)),
  );
  assert.equal(abortedAttempts, 1);
});

test("isTaskRoomDeleted never mislabels tasks while rooms are loading or failed to load", () => {
  assert.equal(isTaskRoomDeleted(undefined, { roomsLoading: true, roomsLoadFailed: false }), false);
  assert.equal(isTaskRoomDeleted(undefined, { roomsLoading: false, roomsLoadFailed: true }), false);
  assert.equal(isTaskRoomDeleted(undefined, { roomsLoading: true, roomsLoadFailed: true }), false);
  assert.equal(isTaskRoomDeleted(undefined, { roomsLoading: false, roomsLoadFailed: false }), true);
  assert.equal(
    isTaskRoomDeleted({ id: "room_1" }, { roomsLoading: false, roomsLoadFailed: false }),
    false,
  );
});
