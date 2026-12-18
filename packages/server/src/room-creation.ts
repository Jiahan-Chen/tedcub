import type { Hono } from "hono";
import type { HarnessAuthManager } from "@chat-sop/harness-auth";
import { parseRoomLlmPreference, resolveCreatedEmployeeLlm } from "@chat-sop/harness-pi";
import type { SopKernel, VirtualRoom } from "@chat-sop/sop-kernel";

export function mountRoomCreationRoutes(app: Hono, deps: {
  kernel: SopKernel;
  authManager: Pick<HarnessAuthManager, "getPolicy">;
  emitRoomUpdated: (room: VirtualRoom) => void;
  effortSupported: Parameters<typeof parseRoomLlmPreference>[1];
}): void {
  const { kernel, authManager, emitRoomUpdated, effortSupported } = deps;
  const initialAuthState = () => ({
    preset: authManager.getPolicy().preset,
    autoBindFocusDir: true,
    updatedAt: new Date().toISOString(),
  });
  const defaultPreference = () => resolveCreatedEmployeeLlm(authManager.getPolicy().governance?.createdEmployeeDefaultLlm);
  const parseInitialPreference = (raw: unknown) =>
    raw === undefined ? { preference: defaultPreference() } : parseRoomLlmPreference(raw, effortSupported);

  app.post("/api/personas/:id/open-direct", async (c) => {
    const personaId = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as { observeOnly?: boolean; groupRoomId?: string } | null;
    try {
      const res = kernel.openDirectChatForPersona(personaId, {
        observeOnly: Boolean(body?.observeOnly),
        groupRoomId: typeof body?.groupRoomId === "string" ? body.groupRoomId : undefined,
        preferredLlm: defaultPreference(),
      });
      return c.json({ ...res, personas: kernel.listPersonas() });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 404);
    }
  });

  app.post("/api/rooms", async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "Invalid JSON object" }, 400);
    const selection = parseInitialPreference(body.preferredLlm);
    if ("error" in selection) return c.json({ error: selection.error }, 400);
    const room = kernel.createRoom({
      name: String(body.name || "新建群聊"),
      description: body.description ? String(body.description) : undefined,
      icon: body.icon ? String(body.icon) : undefined,
      goal: body.goal ? String(body.goal) : undefined,
      activeSopName: body.activeSopName ? String(body.activeSopName) : undefined,
      authState: initialAuthState(),
      preferredLlm: selection.preference ?? undefined,
    });
    emitRoomUpdated(room);
    return c.json({ room }, 201);
  });

  app.post("/api/groups", async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "Invalid JSON object" }, 400);
    const selection = parseInitialPreference(body.preferredLlm);
    if ("error" in selection) return c.json({ error: selection.error }, 400);
    const personaIds = Array.isArray(body.personaIds) ? body.personaIds.map(String) : [];
    try {
      const room = kernel.createGroupFromPersonas({
        name: typeof body.name === "string" ? body.name : undefined,
        icon: typeof body.icon === "string" ? body.icon : undefined,
        goal: typeof body.goal === "string" ? body.goal : undefined,
        leadPersonaId: typeof body.leadPersonaId === "string" ? body.leadPersonaId : undefined,
        personaIds,
        authState: initialAuthState(),
        preferredLlm: selection.preference ?? undefined,
      });
      emitRoomUpdated(room);
      return c.json({ room, rooms: kernel.listRooms() }, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });
}
