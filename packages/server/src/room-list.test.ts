import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import type { VirtualRoom } from "@chat-sop/sop-kernel";
import { listRoomsResponse, projectRoom, serializeRoomEvent } from "./room-list.js";

const meta = {
  segmentId: "active", index: 2, messageCount: 19, estimatedTokens: 1250,
  cliSessionId: "session", startedAt: "2026-12-16", createdAt: "2026-12-16", topicSummary: "主题",
};
const room = {
  id: "room1", name: "test", icon: "", description: "", activeSegmentId: "active",
  activePersonaId: "persona", personas: [], assets: [], createdAt: meta.startedAt, updatedAt: meta.startedAt,
  runState: {
    activeSopName: "", goal: "", status: "idle" as const, currentStep: "",
    steps: [], lastDecision: "", updatedAt: meta.startedAt,
  },
  preferredLlm: { mode: "demo", model: "test", effort: "high" as const },
  contextTelemetry: { inputTokens: 100 }, futureField: { nested: true },
  segments: [
    {
      ...meta, hotContextSnapshot: "snapshot", hotContextDigest: "digest", carryoverBaton: "baton",
      cliPersonaSyncedAt: "2026-12-16", futureSnapshot: "large private context",
    },
    { ...meta, index: 1, segmentId: "other", hotContextSnapshot: "history" },
  ],
};

test("GET /api/rooms returns only active metadata, keeps all top-level fields and supports exact full=1", async () => {
  const original = structuredClone(room);
  const source = { listRooms: (): VirtualRoom[] => [room], listPersonas: () => [] };
  const app = new Hono();
  app.get("/api/rooms", (c) => listRoomsResponse(c, source));
  for (const query of ["", "?full=0", "?full=true", "?full=1", ""]) {
    const res = await app.request("/api/rooms" + query);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await res.json(), {
      rooms: [query === "?full=1" ? original : { ...original, segments: [meta], segmentCount: 2 }],
      personas: [],
    });
    assert.deepEqual(room, original);
  }
});

test("missing or unmatched active segment never leaks a historical snapshot", () => {
  for (const segments of [[], room.segments]) {
    const result = projectRoom({ ...room, segments, activeSegmentId: "missing" });
    assert.equal(result.segmentCount, segments.length);
    assert.deepEqual(result.segments, []);
  }
});

test("global SSE room updates use the list projection and preserve other event fields", () => {
  for (const type of ["room_updated", "room_messages_updated", "turn_status"]) {
    const event = { type, roomId: room.id, room, status: "running" };
    assert.deepEqual(JSON.parse(serializeRoomEvent(event)), {
      ...event, room: { ...room, segmentCount: 2, segments: [meta] },
    });
  }
  const event = { type: "room_messages_updated", roomId: room.id, room: undefined };
  assert.deepEqual(JSON.parse(serializeRoomEvent(event)), { type: event.type, roomId: room.id });
});
