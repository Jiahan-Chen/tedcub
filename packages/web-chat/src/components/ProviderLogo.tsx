import React from "react";
import type { LlmProviderMode } from "../api";

interface ProviderLogoProps {
  mode: LlmProviderMode | string | undefined;
  className?: string;
}

/**
 * Compact inline SVG logos for each CLI / LLM provider mode.
 * Zero external requests, crisp at 14px–16px, and adapts cleanly to light/dark pill backgrounds.
 */
export function ProviderLogo({ mode, className = "h-3.5 w-3.5" }: ProviderLogoProps) {
  const cls = `shrink-0 ${className}`;
  const gradId = React.useId();

  switch (mode) {
    case "gemini-cli":
      // Antigravity / Gemini four-point star
      return (
        <svg viewBox="0 0 24 24" fill="none" className={cls} aria-hidden="true">
          <defs>
            <linearGradient id={gradId} x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#4285F4" />
              <stop offset="55%" stopColor="#7B61FF" />
              <stop offset="100%" stopColor="#D96570" />
            </linearGradient>
          </defs>
          <path
            d="M12 2C12.9 7.2 16.8 11.1 22 12C16.8 12.9 12.9 16.8 12 22C11.1 16.8 7.2 12.9 2 12C7.2 11.1 11.1 7.2 12 2Z"
            fill={`url(#${gradId})`}
          />
        </svg>
      );

    case "claude-cli":
      // Claude terracotta starburst
      return (
        <svg viewBox="0 0 24 24" fill="none" className={cls} aria-hidden="true">
          <g stroke="#D97757" strokeWidth="2.3" strokeLinecap="round">
            <line x1="12" y1="3" x2="12" y2="21" />
            <line x1="3.5" y1="9.5" x2="20.5" y2="14.5" />
            <line x1="20.5" y1="9.5" x2="3.5" y2="14.5" />
            <line x1="6.2" y1="4.8" x2="17.8" y2="19.2" />
            <line x1="17.8" y1="4.8" x2="6.2" y2="19.2" />
          </g>
        </svg>
      );

    case "codex-cli":
      // OpenAI / Codex hexagonal knot
      return (
        <svg viewBox="0 0 24 24" fill="none" className={cls} aria-hidden="true">
          <path
            d="M21.1 10.1a4.9 4.9 0 0 0-.42-4.03 5 5 0 0 0-5.38-2.4A4.9 4.9 0 0 0 11.6 2a5 5 0 0 0-4.78 3.46 4.9 4.9 0 0 0-3.28 2.38 5 5 0 0 0 .61 5.86 4.9 4.9 0 0 0 .42 4.03 5 5 0 0 0 5.38 2.4A4.9 4.9 0 0 0 13.65 22a5 5 0 0 0 4.78-3.46 4.9 4.9 0 0 0 3.28-2.38 5 5 0 0 0-.61-6.06Z"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinejoin="round"
          />
          <polygon
            points="12,8.4 15.1,10.2 15.1,13.8 12,15.6 8.9,13.8 8.9,10.2"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <path
            d="M12 8.4V4.2M15.1 10.2l3.6-2.1M15.1 13.8l3.6 2.1M12 15.6v4.2M8.9 13.8l-3.6 2.1M8.9 10.2L5.3 8.1"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      );

    case "opencode-cli":
      // OpenCode terminal glyph
      return (
        <svg viewBox="0 0 24 24" fill="none" className={cls} aria-hidden="true">
          <rect x="3" y="4" width="18" height="16" rx="3.5" stroke="currentColor" strokeWidth="1.9" />
          <path
            d="M8 9.5L11 12L8 14.5M12.5 14.5H16"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "ollama":
      // Ollama minimalist llama head
      return (
        <svg viewBox="0 0 24 24" fill="none" className={cls} aria-hidden="true">
          <path
            d="M8 9.5V5.2c0-1.1 1.5-1.5 2-.5l1 2.1h2l1-2.1c.5-1 2-.6 2 .5v4.3c1.6.9 2.5 2.5 2.5 4.4 0 3.1-2.7 5.6-6.5 5.6S5.5 17 5.5 13.9c0-1.9.9-3.5 2.5-4.4Z"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
          <circle cx="9.6" cy="13.2" r="1" fill="currentColor" />
          <circle cx="14.4" cy="13.2" r="1" fill="currentColor" />
          <path d="M10.7 16c.8.6 1.8.6 2.6 0" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );

    case "ninerouter":
      // 9Router routing badge
      return (
        <svg viewBox="0 0 24 24" fill="none" className={cls} aria-hidden="true">
          <rect x="3" y="3" width="18" height="18" rx="5" fill="#6366F1" fillOpacity="0.16" stroke="#6366F1" strokeWidth="1.8" />
          <path
            d="M14.2 10.2a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Zm0 0c0 3.2-1.4 5.3-4.2 6.3"
            stroke="#6366F1"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </svg>
      );

    case "zengate":
      // ZenGate portal arch
      return (
        <svg viewBox="0 0 24 24" fill="none" className={cls} aria-hidden="true">
          <path
            d="M4 7.5H20M6.5 11H17.5M8 7.5V19M16 7.5V19"
            stroke="#0EA5E9"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </svg>
      );

    case "openai-compatible":
      // Custom OpenAI-compatible API plug/nodes
      return (
        <svg viewBox="0 0 24 24" fill="none" className={cls} aria-hidden="true">
          <circle cx="6.5" cy="12" r="2.5" stroke="currentColor" strokeWidth="1.8" />
          <circle cx="17.5" cy="7" r="2.5" stroke="currentColor" strokeWidth="1.8" />
          <circle cx="17.5" cy="17" r="2.5" stroke="currentColor" strokeWidth="1.8" />
          <path d="M8.8 11l6.4-3M8.8 13l6.4 3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );

    case "demo":
      // Offline demo spark
      return (
        <svg viewBox="0 0 24 24" fill="none" className={cls} aria-hidden="true">
          <circle cx="12" cy="12" r="8.5" stroke="#F59E0B" strokeWidth="1.9" />
          <path d="M10.2 8.8L15.6 12L10.2 15.2V8.8Z" fill="#F59E0B" />
        </svg>
      );

    default:
      // Generic model chip fallback
      return (
        <svg viewBox="0 0 24 24" fill="none" className={cls} aria-hidden="true">
          <rect x="6" y="6" width="12" height="12" rx="2.5" stroke="currentColor" strokeWidth="1.8" />
          <path
            d="M9.5 3v3M14.5 3v3M9.5 18v3M14.5 18v3M3 9.5h3M3 14.5h3M18 9.5h3M18 14.5h3"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </svg>
      );
  }
}
