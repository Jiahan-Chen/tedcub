import type { CreatedEmployeeDefaultLlm } from "@chat-sop/harness-auth";
import { createDefaultProviderRegistry, type ProviderPluginId } from "@chat-sop/provider-plugins";
import { isThinkingEffort, splitAgyModel, type ThinkingEffort, type VirtualRoom } from "@chat-sop/sop-kernel";

type RoomLlm = NonNullable<VirtualRoom["preferredLlm"]>;
type EffortSupport = (mode: ProviderPluginId, model: string, effort: ThinkingEffort) => boolean;
const providers = createDefaultProviderRegistry();

export function publicLlmSelection<T extends RoomLlm>(selection: T): T {
  if (selection.mode !== "gemini-cli") return selection;
  const legacy = splitAgyModel(selection.model);
  return { ...selection, model: legacy.model, effort: selection.effort ?? legacy.effort };
}

export function providerSupportsRoomEffort(mode: ProviderPluginId, effort: ThinkingEffort): boolean {
  if (mode === "claude-cli") return ["low", "medium", "high", "xhigh", "max"].includes(effort);
  if (mode === "gemini-cli") return ["low", "medium", "high", "xhigh"].includes(effort);
  return mode === "codex-cli" || mode === "openai-compatible";
}

export function parseRoomLlmPreference(
  raw: unknown,
  effortSupported: EffortSupport = (mode, _model, effort) => providerSupportsRoomEffort(mode, effort),
): { preference: RoomLlm | null | undefined } | { error: string } {
  if (raw === undefined || raw === null) return { preference: raw };
  const selection = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const provider = typeof selection.mode === "string" ? providers.get(selection.mode) : undefined;
  const model = typeof selection.model === "string" ? selection.model.trim() : "";
  if (!provider || !model || model.length > 200) return { error: "Invalid preferredLlm.mode or preferredLlm.model" };
  const effort = selection.effort;
  if (effort != null && !isThinkingEffort(effort)) {
    return { error: "Invalid preferredLlm.effort" };
  }
  const preference = publicLlmSelection({ mode: provider.id, model, effort: effort ?? undefined });
  if (effort === null) delete preference.effort;
  // 校验放在旧名拆分之后：legacy 组合名（如 gemini-4-neon-high）拆出的 effort 同样要过能力校验。
  if (preference.effort != null && !effortSupported(provider.id, preference.model, preference.effort)) {
    return { error: "Invalid preferredLlm.effort" };
  }
  return { preference };
}

export function resolveCreatedEmployeeLlm(selection?: CreatedEmployeeDefaultLlm | null): RoomLlm | undefined {
  if (!selection) return undefined;
  const { mode, model, effort } = selection;
  return publicLlmSelection({ mode, model, ...(isThinkingEffort(effort) ? { effort } : {}) });
}
