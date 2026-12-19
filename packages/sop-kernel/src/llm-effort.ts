import type { ThinkingEffort } from "./types.js";

export const THINKING_EFFORTS = [
  "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent",
] as const;

export function isThinkingEffort(value: unknown): value is ThinkingEffort {
  return THINKING_EFFORTS.some((effort) => effort === value);
}

export function splitAgyModel(model: string): { model: string; effort?: ThinkingEffort } {
  const separator = model.lastIndexOf("-");
  const effort = model.slice(separator + 1);
  return separator > 0 && isThinkingEffort(effort)
    ? { model: model.slice(0, separator), effort }
    : { model };
}

export function resolveAgyModel(model: string, effort: ThinkingEffort | undefined, ids: string[]): string {
  const legacy = splitAgyModel(model);
  const selectedEffort = effort ?? legacy.effort;
  const desired = selectedEffort && `${legacy.model}-${selectedEffort}`;
  if (desired && ids.includes(desired)) return desired;
  if (ids.includes(model)) return model;
  const variants = ids.filter((id) => {
    const variant = splitAgyModel(id);
    return variant.effort && variant.model === legacy.model;
  });
  return variants.find((id) => id.endsWith("-medium"))
    ?? THINKING_EFFORTS.map((level) => `${legacy.model}-${level}`).find((id) => variants.includes(id))
    ?? (isThinkingEffort(selectedEffort) ? `${legacy.model}-${selectedEffort}` : model);
}
