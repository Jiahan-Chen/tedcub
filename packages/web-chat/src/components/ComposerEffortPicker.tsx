import React, { useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { Brain, Check, ChevronDown, Loader2 } from "lucide-react";
import { formatEffortLabel } from "../utils/llm-effort";

/**
 * Thinking-effort pill that sits next to the model pill. Disabled (greyed with an explanation)
 * when the selected model exposes no effort levels.
 */
export function ComposerEffortPicker({
  efforts,
  value,
  defaultEffort,
  fallbackApplied,
  switching,
  modelLabel,
  isZh,
  onPick,
}: {
  efforts: string[];
  value: string | null;
  defaultEffort: string | null;
  fallbackApplied: boolean;
  switching: boolean;
  modelLabel: string;
  isZh: boolean;
  onPick: (effort: string) => void | Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const unsupported = efforts.length === 0 || !value;

  if (unsupported) {
    return (
      <button
        type="button"
        disabled
        aria-disabled="true"
        title={
          isZh
            ? `${modelLabel} 不提供可调的思考强度，将使用模型默认行为`
            : `${modelLabel} has no adjustable thinking effort; the model default is used`
        }
        className="inline-flex h-8 shrink-0 cursor-not-allowed items-center gap-1 rounded-full px-2 text-[12px] font-medium text-slate-300"
      >
        <Brain className="h-3.5 w-3.5 shrink-0" />
        <span className="whitespace-nowrap @max-[560px]:hidden">{isZh ? "默认" : "Default"}</span>
      </button>
    );
  }

  const label = formatEffortLabel(value, isZh);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          disabled={switching}
          aria-label={isZh ? `思考强度：${label}，点击切换` : `Thinking effort: ${label}. Click to change`}
          title={
            fallbackApplied
              ? isZh
                ? `原强度不被当前模型支持，已回退为「${label}」`
                : `Previous effort is not supported by this model; fell back to ${label}`
              : isZh
                ? `思考强度：${label} · 点击切换`
                : `Thinking effort: ${label} · Click to change`
          }
          className={`inline-flex h-8 shrink-0 items-center gap-1 rounded-full px-2 text-[12px] font-medium transition hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50 ${
            fallbackApplied ? "text-amber-700" : "text-slate-500"
          }`}
        >
          {switching ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
          ) : (
            <Brain className="h-3.5 w-3.5 shrink-0" />
          )}
          <span className="whitespace-nowrap">{label}</span>
          <ChevronDown className="h-3 w-3 shrink-0 opacity-65 @max-[480px]:hidden" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="top"
          align="start"
          sideOffset={8}
          className="z-50 w-52 rounded-2xl border border-slate-200/90 bg-white p-1.5 text-xs text-slate-700 shadow-2xl"
        >
          <div className="mb-1 flex items-center justify-between border-b border-slate-100 px-2.5 py-1.5">
            <span className="font-medium text-slate-600">{isZh ? "思考强度" : "Thinking effort"}</span>
            <span className="max-w-[96px] truncate rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-500">
              {modelLabel}
            </span>
          </div>
          <div role="listbox" aria-label={isZh ? "思考强度" : "Thinking effort"} className="space-y-0.5">
            {efforts.map((effort) => {
              const selected = effort === value;
              return (
                <button
                  key={effort}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  onClick={() => {
                    setOpen(false);
                    if (!selected) void onPick(effort);
                  }}
                  className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition ${
                    selected
                      ? "bg-slate-100 font-medium text-slate-900"
                      : "text-slate-600 hover:bg-slate-50 hover:text-slate-900"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="text-[11.5px]">{formatEffortLabel(effort, isZh)}</span>
                    <span className="font-mono text-[10px] text-slate-400">{effort}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    {effort === defaultEffort && (
                      <span className="rounded bg-slate-200/70 px-1.5 py-0.5 text-[9.5px] font-medium text-slate-600">
                        {isZh ? "默认" : "Default"}
                      </span>
                    )}
                    {selected && <Check className="h-3.5 w-3.5 text-slate-900" />}
                  </span>
                </button>
              );
            })}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
