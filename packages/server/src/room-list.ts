import type { Context } from "hono";
import type { SegmentMeta, SopKernel, VirtualRoom } from "@chat-sop/sop-kernel";

// Limit only segment internals. New room-level telemetry must pass through.
function segmentSummary(segment: SegmentMeta & { createdAt?: string }) {
  return {
    segmentId: segment.segmentId,
    index: segment.index,
    messageCount: segment.messageCount,
    estimatedTokens: segment.estimatedTokens,
    cliSessionId: segment.cliSessionId,
    startedAt: segment.startedAt,
    createdAt: segment.createdAt,
    topicSummary: segment.topicSummary,
  };
}

/** Only the HTTP list and global SSE notifications use this view. */
export function projectRoom<T extends VirtualRoom>(room: T): T & { readonly segmentCount: number } {
  const active = room.segments.find((segment) => segment.segmentId === room.activeSegmentId);
  return { ...room, segmentCount: room.segments.length, segments: active ? [segmentSummary(active)] : [] };
}

export function listRoomsResponse<T extends VirtualRoom = VirtualRoom>(
  c: Context,
  kernel: Pick<SopKernel, "listRooms" | "listPersonas">,
  mapRoom?: (room: VirtualRoom) => T,
) {
  c.header("Cache-Control", "no-store");
  const rooms = mapRoom ? kernel.listRooms().map(mapRoom) : kernel.listRooms();
  return c.json({
    rooms: c.req.query("full") === "1" ? rooms : rooms.map(projectRoom),
    personas: kernel.listPersonas(),
  });
}

export function serializeRoomEvent<T extends { room?: VirtualRoom }>(event: T): string {
  return JSON.stringify(event.room ? { ...event, room: projectRoom(event.room) } : event);
}
