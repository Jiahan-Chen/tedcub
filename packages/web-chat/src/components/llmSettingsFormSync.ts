import type { HealthInfo } from "../api";

export interface LlmSettingsFormSnapshot {
  customBaseUrl: string;
  customApiKey: string;
  customModelsText: string;
  softTokenLimit: number;
  autoRolloverBaton: boolean;
  carryoverTurns: number;
  sopHubDir: string;
  workspaceRootDir: string;
}

export function extractLlmSettingsFormSnapshot(health: HealthInfo): LlmSettingsFormSnapshot {
  const customMod = health.modules?.find((m) => m.id === "openai-compatible");
  return {
    customBaseUrl:
      customMod?.baseUrl || (health.llm.mode === "openai-compatible" ? health.llm.baseUrl : "") || "",
    customApiKey: "",
    customModelsText:
      customMod?.models && customMod.models.length > 0
        ? customMod.models.join(", ")
        : health.llm.mode === "openai-compatible" && health.llm.model
          ? health.llm.model
          : "gpt-4.1",
    softTokenLimit: health.kernelConfig?.rolloverSoftTokenLimit || 60000,
    autoRolloverBaton: health.kernelConfig?.autoRolloverBaton !== false,
    carryoverTurns: health.kernelConfig?.rolloverCarryoverTurns ?? 2,
    sopHubDir: health.kernelConfig?.sopHubDir || "",
    workspaceRootDir: health.kernelConfig?.workspaceRootDir || "",
  };
}

/**
 * Guards dialog/panel form state against background `/api/health` refreshes
 * (e.g., `tedcub:window-focus` fired right after a native folder picker closes
 * or when the user switches windows to copy an API key).
 *
 * Seeds form fields exactly once per open session once `health` is available,
 * and resets only when the dialog closes (`open === false`).
 */
export function shouldSeedLlmSettingsForm(
  open: boolean,
  hasHealth: boolean,
  alreadySeeded: boolean,
): { shouldSeed: boolean; nextSeeded: boolean } {
  if (!open) {
    return { shouldSeed: false, nextSeeded: false };
  }
  if (!hasHealth) {
    return { shouldSeed: false, nextSeeded: alreadySeeded };
  }
  if (alreadySeeded) {
    return { shouldSeed: false, nextSeeded: true };
  }
  return { shouldSeed: true, nextSeeded: true };
}
