import type { ThinkingEffort } from "./types.js";

export const THINKING_EFFORTS = [
  "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent",
] as const;

export function isThinkingEffort(value: unknown): value is ThinkingEffort {
  return THINKING_EFFORTS.some((effort) => effort === value);
}

export function splitAgyModel(model: string): { model: string; effort?: ThinkingEffort } {
  const match = /^(.+)-(low|medium|high|xhigh)$/.exec(model);
  return match && isThinkingEffort(match[2]) ? { model: match[1], effort: match[2] } : { model };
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
    ?? (desired && /-(low|medium|high|xhigh)$/.test(desired) ? desired : model);
}
