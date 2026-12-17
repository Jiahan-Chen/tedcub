import fs from "node:fs";
import path from "node:path";
import type {
  RoomAuthAction,
  RoomAuthCapability,
  RoomAuthPreset,
  RoomAuthState,
  SopKernel,
  VirtualRoom,
} from "@chat-sop/sop-kernel";
import {
  createPresetPolicy,
  normalizeDirPath,
  type HarnessAuthManager,
  type HarnessAuthPolicy,
  type ToolCapability,
} from "@chat-sop/harness-auth";

export interface EffectiveRoomAuthSnapshot {
  roomId: string;
  authState: RoomAuthState;
  effectivePolicy: HarnessAuthPolicy;
  focusedDirs: string[];
  inheritedFromGroupId?: string;
  sessionGrants: string[];
}

export interface RoomAuthPatchInput {
  preset?: RoomAuthPreset;
  capabilities?: Partial<Record<RoomAuthCapability, RoomAuthAction | null>>;
  allowedDirectories?: string[];
  addDirectory?: string;
  removeDirectory?: string;
  autoBindFocusDir?: boolean;
  clearSessionGrants?: boolean;
  /** Remove a single remembered grant (e.g. `room_read:<roomId>`). */
  removeSessionGrant?: string;
  reset?: boolean;
}

function normalizePathToDirectory(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  try {
    if (fs.existsSync(trimmed)) {
      const stat = fs.statSync(trimmed);
      return stat.isDirectory() ? path.resolve(trimmed) : path.dirname(path.resolve(trimmed));
    }
  } catch {
    // Fall through
  }
  if (path.extname(trimmed)) {
    return path.dirname(path.resolve(trimmed));
  }
  return path.resolve(trimmed);
}

function uniqueNormalizedDirs(dirs: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const d of dirs) {
    const trimmed = d.trim();
    if (!trimmed) continue;
    const norm = normalizeDirPath(trimmed);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(trimmed);
  }
  return out;
}

export function isReadOnlyWorkflowRoom(room?: Pick<VirtualRoom, "subRoomOrigin" | "workflowMeta" | "authState"> | null): boolean {
  if (room?.subRoomOrigin !== "workflow") return false;
  const stage = room.workflowMeta?.stage;
  return (stage !== "backend" && stage !== "frontend") || room.authState?.preset === "readonly";
}

export function resolveEffectiveRoomAuth(
  kernel: SopKernel,
  defaultPolicy: HarnessAuthPolicy,
  roomId: string,
): EffectiveRoomAuthSnapshot | null {
  const room = kernel.getRoom(roomId);
  if (!room) return null;

  const parentGroup = room.parentGroupId ? kernel.getRoom(room.parentGroupId) : null;
  const inheritedFromGroupId =
    !room.authState && parentGroup?.authState ? parentGroup.id : undefined;
  const rawState = room.authState ?? parentGroup?.authState;

  const readOnlyWorkflow = isReadOnlyWorkflowRoom(room);
  const preset: RoomAuthPreset = readOnlyWorkflow ? "readonly" : rawState?.preset || defaultPolicy.preset;
  const autoBindFocusDir = rawState?.autoBindFocusDir !== false;
  const explicitDirs = Array.isArray(rawState?.allowedDirectories)
    ? rawState.allowedDirectories
    : [];
  const sessionGrants = Array.isArray(rawState?.sessionGrants)
    ? Array.from(new Set(rawState.sessionGrants.filter(Boolean)))
    : [];
  const focusedDirs = autoBindFocusDir ? kernel.resolveRoomFocusedDirs(roomId) : [];

  const mergedDirs = uniqueNormalizedDirs([
    ...defaultPolicy.allowedDirectories,
    ...explicitDirs,
    ...focusedDirs,
  ]);
  const basePolicy = createPresetPolicy(preset, mergedDirs);

  const mergedCapabilities = { ...basePolicy.capabilities };
  if (rawState?.capabilities) {
    for (const [cap, act] of Object.entries(rawState.capabilities)) {
      if (act === "allow" || act === "ask" || act === "deny") {
        mergedCapabilities[cap as ToolCapability] = act;
      }
    }
  }
  if (readOnlyWorkflow) {
    mergedCapabilities.bash = "deny";
    mergedCapabilities.edit = "deny";
    mergedCapabilities.external_directory = "deny";
    mergedCapabilities.orchestrate = "deny";
  }

  const effectivePolicy: HarnessAuthPolicy = {
    ...basePolicy,
    capabilities: mergedCapabilities,
    updatedAt: rawState?.updatedAt || defaultPolicy.updatedAt,
  };

  const authState: RoomAuthState = {
    preset,
    ...(rawState?.capabilities && Object.keys(rawState.capabilities).length > 0
      ? { capabilities: { ...rawState.capabilities } }
      : {}),
    ...(explicitDirs.length > 0 ? { allowedDirectories: [...explicitDirs] } : {}),
    ...(sessionGrants.length > 0 ? { sessionGrants } : {}),
    autoBindFocusDir,
    updatedAt: rawState?.updatedAt || room.updatedAt,
  };

  return {
    roomId: room.id,
    authState,
    effectivePolicy,
    focusedDirs,
    inheritedFromGroupId,
    sessionGrants,
  };
}

export function persistRoomAuthGrant(
  kernel: SopKernel,
  defaultPreset: RoomAuthPreset,
  params: {
    roomId: string;
    decision: "allow_session" | "allow_always";
    grantKey: string;
    capability: ToolCapability;
    targetPaths: string[];
  },
): VirtualRoom | null {
  const room = kernel.getRoom(params.roomId);
  if (!room) return null;

  const parentGroup = room.parentGroupId ? kernel.getRoom(room.parentGroupId) : null;
  // When a non-user-initiated squad sub-room inherits its parent group's auth,
  // persist interactive grants onto the parent group as well so sibling squad nodes stay consistent.
  const targetRoom =
    !room.authState && parentGroup && !room.userInitiatedDirect ? parentGroup : room;

  const now = new Date().toISOString();
  const prev = targetRoom.authState;
  const next: RoomAuthState = {
    preset: prev?.preset || defaultPreset,
    ...(prev?.capabilities ? { capabilities: { ...prev.capabilities } } : {}),
    ...(prev?.allowedDirectories ? { allowedDirectories: [...prev.allowedDirectories] } : {}),
    ...(prev?.sessionGrants ? { sessionGrants: [...prev.sessionGrants] } : {}),
    autoBindFocusDir: prev?.autoBindFocusDir !== false,
    updatedAt: now,
  };

  if (params.decision === "allow_session") {
    const grants = new Set(next.sessionGrants || []);
    grants.add(params.grantKey);
    next.sessionGrants = Array.from(grants);
  } else if (params.decision === "allow_always") {
    if (params.capability === "external_directory" && params.targetPaths.length > 0) {
      const dirs = params.targetPaths.map(normalizePathToDirectory).filter(Boolean);
      next.allowedDirectories = uniqueNormalizedDirs([
        ...(next.allowedDirectories || []),
        ...dirs,
      ]);
    } else {
      next.capabilities = {
        ...(next.capabilities || {}),
        [params.capability]: "allow",
      };
    }
  }

  return kernel.updateRoom(targetRoom.id, { authState: next });
}

export function updateRoomAuthState(
  kernel: SopKernel,
  authManager: HarnessAuthManager,
  roomId: string,
  patch: RoomAuthPatchInput,
): { room: VirtualRoom; snapshot: EffectiveRoomAuthSnapshot } {
  const room = kernel.getRoom(roomId);
  if (!room) {
    throw new Error(`Room not found: ${roomId}`);
  }

  const defaultPolicy = authManager.getPolicy();
  const now = new Date().toISOString();

  if (patch.capabilities && "orchestrate" in patch.capabilities && room.kind !== "direct") {
    throw new Error("只有单聊搭档可以被任命为主管（群聊不可）");
  }

  if (patch.reset) {
    authManager.clearSessionGrants(roomId);
    // Reset restores safe defaults but never silently demotes a manager (promotion is a separate boss decision).
    const keepOrchestrate = room.authState?.capabilities?.orchestrate;
    const updated = kernel.updateRoom(roomId, {
      authState: {
        preset: patch.preset || defaultPolicy.preset,
        ...(keepOrchestrate ? { capabilities: { orchestrate: keepOrchestrate } } : {}),
        autoBindFocusDir: true,
        updatedAt: now,
      },
    });
    const snapshot = resolveEffectiveRoomAuth(kernel, defaultPolicy, updated.id)!;
    return { room: updated, snapshot };
  }

  const parentGroup = room.parentGroupId ? kernel.getRoom(room.parentGroupId) : null;
  const base = room.authState ?? parentGroup?.authState;
  const presetChanged = Boolean(patch.preset && patch.preset !== (base?.preset || defaultPolicy.preset));

  const nextPreset: RoomAuthPreset = patch.preset || base?.preset || defaultPolicy.preset;
  const keptOrchestrate = base?.capabilities?.orchestrate;
  let nextCapabilities: Partial<Record<RoomAuthCapability, RoomAuthAction>> | undefined =
    presetChanged
      ? keptOrchestrate
        ? { orchestrate: keptOrchestrate }
        : undefined
      : base?.capabilities
        ? { ...base.capabilities }
        : undefined;

  if (patch.capabilities) {
    const merged: Partial<Record<RoomAuthCapability, RoomAuthAction>> = {
      ...(nextCapabilities || {}),
    };
    for (const [cap, act] of Object.entries(patch.capabilities)) {
      if (act === null) {
        delete merged[cap as RoomAuthCapability];
      } else if (act === "allow" || act === "ask" || act === "deny") {
        merged[cap as RoomAuthCapability] = act;
      }
    }
    nextCapabilities = Object.keys(merged).length > 0 ? merged : undefined;
  }

  let nextDirs = Array.isArray(patch.allowedDirectories)
    ? uniqueNormalizedDirs(patch.allowedDirectories)
    : [...(base?.allowedDirectories || [])];

  if (patch.addDirectory?.trim()) {
    nextDirs = uniqueNormalizedDirs([...nextDirs, patch.addDirectory.trim()]);
  }
  if (patch.removeDirectory?.trim()) {
    const rmRaw = patch.removeDirectory.trim();
    const rmNorm = normalizeDirPath(rmRaw);
    nextDirs = nextDirs.filter((d) => d !== rmRaw && normalizeDirPath(d) !== rmNorm);
  }

  let nextGrants = patch.clearSessionGrants
    ? []
    : [...(base?.sessionGrants || [])];
  if (patch.removeSessionGrant) {
    nextGrants = nextGrants.filter((g) => g !== patch.removeSessionGrant);
  }
  if (patch.clearSessionGrants) {
    authManager.clearSessionGrants(roomId);
  }

  const nextState: RoomAuthState = {
    preset: nextPreset,
    ...(nextCapabilities ? { capabilities: nextCapabilities } : {}),
    ...(nextDirs.length > 0 ? { allowedDirectories: nextDirs } : {}),
    ...(nextGrants.length > 0 ? { sessionGrants: nextGrants } : {}),
    autoBindFocusDir:
      typeof patch.autoBindFocusDir === "boolean"
        ? patch.autoBindFocusDir
        : base?.autoBindFocusDir !== false,
    updatedAt: now,
  };

  const updated = kernel.updateRoom(roomId, { authState: nextState });
  const snapshot = resolveEffectiveRoomAuth(kernel, defaultPolicy, updated.id)!;
  return { room: updated, snapshot };
}
