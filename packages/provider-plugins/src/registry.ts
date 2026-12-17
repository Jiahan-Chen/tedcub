import type { ProviderPluginDescriptor, ProviderPluginId } from "./types.js";

export const AGY_PLUGIN_PRESET_MODELS = [
  "gemini-4-hydrogen-xhigh",
  "gemini-4-hydrogen-high",
  "gemini-4-hydrogen-medium",
  "gemini-4-hydrogen-low",
  "gemini-4-neon-xhigh",
  "gemini-4-neon-high",
  "gemini-4-neon-medium",
  "gemini-4-neon-low",
  "gemini-4-carbon-high",
  "gemini-4-carbon-medium",
  "gemini-4-carbon-low",
  "gemini-pro-orchestrator",
  "gemini-pro-orchestrator-neon",
  "gemini-pro-orchestrator-argon",
  "claude-opus-5-5-high",
  "claude-opus-5-5-medium",
  "claude-opus-5-5-low",
  "claude-sonnet-5-5-high",
  "claude-sonnet-5-5-medium",
  "claude-sonnet-5-5-low",
];

export const CLAUDE_CLI_PRESET_MODELS = [
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "default",
];

export const CODEX_CLI_PRESET_MODELS = [
  "gpt-6.2-sol",
  "gpt-6.3-astra",
  "gpt-6.2-astra",
  "gpt-6.1-terra",
  "default",
];

export const OPENCODE_CLI_PRESET_MODELS = [
  "default",
  "anthropic/claude-sonnet-4-5",
  "openai/gpt-5.3-codex",
];

/**
 * Verified zero-cost, tool-capable OpenCode Free models via 9Router, ordered by live
 * reasoning quality, JSON adherence, and streaming tool-call speed.
 */
export const NINEROUTER_FREE_MODELS_INTEL_ORDER = [
  "oc/muse-ember-1.1-free",
  "oc/deepseek-v4.1-flash-free",
  "oc/nemotron-3.5-super-vl-free",
  "oc/hy4-flash-free",
  "oc/seaglass-alpha-free",
  "oc/subq-savant-1.4-free",
  "oc/nemotron-3.5-lightning-free",
  "oc/iceman-free",
  "oc/big-pickle",
];

/**
 * Verified ZenGate free models ordered by live reasoning quality and direct-hit stability
 * (deprioritizing/excluding weak 1.7B/30B and high-truncation models).
 */
export const ZENGATE_FREE_MODELS_INTEL_ORDER = [
  "nvidia/nemotron-3-ultra-550b-a55b:free",
  "meta/muse-ember-1.1:free",
  "kilo-auto/free",
  "reflection/beam-contributor",
  "stealth/glyph-cluster",
  "nvidia/nemotron-3.5-super-vl:free",
  "nvidia/nemotron-3.5-lightning:free",
  "openrouter/free",
];

export const BUILTIN_PROVIDER_PLUGINS: ProviderPluginDescriptor[] = [
  {
    id: "gemini-cli",
    name: "External CLI Runner (Antigravity / agy)",
    nameZh: "外接 CLI 运行器 (Antigravity / agy)",
    shortName: "Antigravity CLI",
    shortNameZh: "Antigravity CLI",
    kind: "external-agent",
    description:
      "Bridges the local Antigravity `agy` ACP runner with live thinking streams and unified Tedcub tool authorization.",
    descriptionZh:
      "以外接插件形式桥接本地 agy ACP 运行器，复用实时思考流与模型能力，并将工具权限回调统一接入 Tedcub 授权闸门。",
    defaultModel: "gemini-4-hydrogen-high",
    presetModels: AGY_PLUGIN_PRESET_MODELS,
    capabilities: {
      streamingThought: true,
      permissionBridge: true,
      ownsHarnessTools: false,
      supportsCustomBaseUrl: false,
      supportsApiKey: false,
      usageSemantics: "turn-cumulative",
    },
    requiresBinary: "agy",
    loginCommand: "agy login",
    setupHint: "Install Antigravity CLI (`agy`) and sign in before enabling this module.",
    setupHintZh: "请先安装 Antigravity CLI（`agy`）并完成登录，再开启本模块。",
  },
  {
    id: "claude-cli",
    name: "External CLI Runner (Claude Code / claude)",
    nameZh: "外接 CLI 运行器 (Claude Code / claude)",
    shortName: "Claude Code CLI",
    shortNameZh: "Claude Code CLI",
    kind: "external-agent",
    description:
      "Bridges your signed-in local Claude Code CLI (`stream-json`) with zero extra API keys and seamless segment session resume.",
    descriptionZh:
      "直接桥接本机已登录的 Claude Code CLI（stream-json 流式模式），零额外 API 密钥，自动同步 Tedcub 分段会话接力。",
    defaultModel: "claude-opus-5-5",
    presetModels: CLAUDE_CLI_PRESET_MODELS,
    capabilities: {
      streamingThought: true,
      permissionBridge: false,
      ownsHarnessTools: false,
      supportsCustomBaseUrl: false,
      supportsApiKey: false,
      usageSemantics: "turn-cumulative",
    },
    requiresBinary: "claude",
    installCommand: "npm install -g @anthropic-ai/claude-code",
    loginCommand: "claude login",
    setupHint: "Install Claude Code CLI and run `claude login` in terminal before enabling.",
    setupHintZh: "请先安装 Claude Code CLI 并在终端执行 `claude login` 登录后再开启。",
  },
  {
    id: "codex-cli",
    name: "External CLI Runner (Codex / codex)",
    nameZh: "外接 CLI 运行器 (Codex / codex)",
    shortName: "Codex CLI",
    shortNameZh: "Codex CLI",
    kind: "external-agent",
    description:
      "Bridges your local OpenAI Codex CLI (`codex exec --json`) with live step streaming and thread resume per segment.",
    descriptionZh:
      "直接桥接本机已登录的 OpenAI Codex CLI（codex exec --json），支持实时步骤流与段内 thread 续接。",
    defaultModel: "gpt-6.2-sol",
    presetModels: CODEX_CLI_PRESET_MODELS,
    capabilities: {
      streamingThought: true,
      permissionBridge: false,
      ownsHarnessTools: false,
      supportsCustomBaseUrl: false,
      supportsApiKey: false,
      usageSemantics: "turn-cumulative",
    },
    requiresBinary: "codex",
    installCommand: "npm install -g @openai/codex",
    loginCommand: "codex login",
    setupHint: "Install OpenAI Codex CLI and sign in via `codex login` before enabling.",
    setupHintZh: "请先安装 OpenAI Codex CLI 并执行 `codex login` 登录后再开启。",
  },
  {
    id: "opencode-cli",
    name: "External CLI Runner (OpenCode / opencode)",
    nameZh: "外接 CLI 运行器 (OpenCode / opencode)",
    shortName: "OpenCode CLI",
    shortNameZh: "OpenCode CLI",
    kind: "external-agent",
    description:
      "Bridges your local OpenCode CLI (`opencode run --format json`), reusing any models and toolchains you already configured.",
    descriptionZh:
      "直接桥接本机 OpenCode CLI（opencode run --format json），复用你在 OpenCode 中已配置好的任意模型与工具链。",
    defaultModel: "default",
    presetModels: OPENCODE_CLI_PRESET_MODELS,
    capabilities: {
      streamingThought: false,
      permissionBridge: false,
      ownsHarnessTools: false,
      supportsCustomBaseUrl: false,
      supportsApiKey: false,
      usageSemantics: "turn-cumulative",
    },
    requiresBinary: "opencode",
    installCommand: "npm install -g opencode-ai",
    loginCommand: "opencode auth login",
    setupHint: "Install OpenCode CLI and configure at least one model provider before enabling.",
    setupHintZh: "请先安装 OpenCode CLI 并配置好模型提供方后再开启。",
  },
  {
    id: "openai-compatible",
    name: "Custom Model API (OpenAI-Compatible)",
    nameZh: "独立模型 API (OpenAI 兼容)",
    shortName: "Custom API",
    shortNameZh: "独立 API",
    kind: "model-api",
    description:
      "Connects any OpenAI-compatible API (OpenAI, DeepSeek, Qwen, Doubao Ark, Ollama, etc.) driven by Tedcub's Pi Harness.",
    descriptionZh:
      "直连独立大模型 API（OpenAI / DeepSeek / 通义千问 / 豆包火山方舟 / Ollama / 任意兼容端点），由 Tedcub 自研 Pi Harness 全权调度工具与 MCP。",
    defaultModel: "gpt-4.1",
    capabilities: {
      streamingThought: true,
      permissionBridge: true,
      ownsHarnessTools: true,
      supportsCustomBaseUrl: true,
      supportsApiKey: true,
      usageSemantics: "per-step",
    },
  },
  {
    id: "ninerouter",
    name: "Local Free Router Priority (9Router)",
    nameZh: "本地免费聚合首选 (9Router)",
    shortName: "9Router",
    shortNameZh: "9Router",
    kind: "model-api",
    description:
      "Primary zero-cost local AI gateway (OpenCode Free pool + RTK token compression), ranked by verified reasoning & tool-call capability.",
    descriptionZh:
      "首选免费本地聚合网关（免登录直通 OpenCode Free 池 + RTK 压缩省 Token），默认按实测智商与工具调用稳定性排序。",
    defaultModel: "oc/muse-ember-1.1-free",
    presetModels: NINEROUTER_FREE_MODELS_INTEL_ORDER,
    capabilities: {
      streamingThought: true,
      permissionBridge: true,
      ownsHarnessTools: true,
      supportsCustomBaseUrl: false,
      supportsApiKey: false,
      usageSemantics: "per-step",
    },
    requiresBinary: "9router",
    installCommand: "npm install -g 9router",
    loginCommand: "9router",
    setupHint: "Install and launch 9Router local gateway (`npm install -g 9router`) for zero-key free models.",
    setupHintZh: "安装并启动 9Router 本地免费网关（`npm install -g 9router`）即可零密钥使用免费模型池。",
  },
  {
    id: "zengate",
    name: "Local Free Router Fallback (ZenGate)",
    nameZh: "本地免费路由兜底 (ZenGate)",
    shortName: "ZenGate",
    shortNameZh: "ZenGate",
    kind: "model-api",
    description:
      "Zero-cost local fallback gateway when 9Router or a host CLI is unavailable, powered by Tedcub's Pi Harness.",
    descriptionZh:
      "9Router 或宿主 CLI 不可用时的开箱兜底免费路由：对接本机 ZenGate，由 Tedcub Pi Harness 驱动完整对话与工具循环。",
    defaultModel: "nvidia/nemotron-3-ultra-550b-a55b:free",
    presetModels: ZENGATE_FREE_MODELS_INTEL_ORDER,
    capabilities: {
      streamingThought: true,
      permissionBridge: true,
      ownsHarnessTools: true,
      supportsCustomBaseUrl: false,
      supportsApiKey: false,
      usageSemantics: "per-step",
    },
    setupHint: "Start local ZenGate gateway on 127.0.0.1:8787 to enable fallback free models.",
    setupHintZh: "启动本机 ZenGate 网关（127.0.0.1:8787）后即可启用兜底免费模型。",
  },
  {
    id: "ollama",
    name: "Offline Local Models (Ollama CLI)",
    nameZh: "离线本地模型 (Ollama CLI)",
    shortName: "Ollama",
    shortNameZh: "Ollama 离线",
    kind: "model-api",
    description:
      "Dedicated offline local AI bridge via pure Ollama CLI (127.0.0.1:11434/v1) with lazy on-demand start/stop for air-gapped use. Not used as an automatic online fallback.",
    descriptionZh:
      "专为离线/断网场景打造的本地模型通道（127.0.0.1:11434/v1）：按需懒启停、闲置零功耗，支持原生 `ollama pull`，不混入在线保底链路。",
    defaultModel: "",
    presetModels: [],
    capabilities: {
      streamingThought: true,
      permissionBridge: true,
      ownsHarnessTools: true,
      supportsCustomBaseUrl: false,
      supportsApiKey: false,
      usageSemantics: "per-step",
    },
    requiresBinary: "ollama",
    installCommand: "brew install ollama && ollama pull qwen3:8b",
    loginCommand: "ollama serve",
    setupHint:
      "Optional for offline use: install pure Ollama CLI (`brew install ollama` on macOS) and pull a model (`ollama pull qwen3:8b`). Tedcub starts/stops it on demand.",
    setupHintZh:
      "仅在需要完全断网/离线使用 AI 时选装：推荐纯净 CLI 版（macOS 执行 `brew install ollama`）并拉取模型（如 `ollama pull qwen3:8b`），由 Tedcub 按需启停。",
  },
  {
    id: "demo",
    name: "Offline Demo Mode",
    nameZh: "离线演示模式",
    shortName: "Demo",
    shortNameZh: "离线演示",
    kind: "model-api",
    description:
      "Zero-key local simulation for previewing UI interactions, approval prompts, and segmented memory offline.",
    descriptionZh:
      "零密钥本地模拟流式输出，便于离线验证界面交互、授权弹窗与分段记忆机制。",
    defaultModel: "demo-local",
    capabilities: {
      streamingThought: false,
      permissionBridge: true,
      ownsHarnessTools: true,
      supportsCustomBaseUrl: false,
      supportsApiKey: false,
      usageSemantics: "per-step",
    },
  },
];

export class ProviderPluginRegistry {
  private readonly plugins = new Map<string, ProviderPluginDescriptor>();

  constructor(initial: ProviderPluginDescriptor[] = BUILTIN_PROVIDER_PLUGINS) {
    for (const p of initial) {
      this.register(p);
    }
  }

  register(plugin: ProviderPluginDescriptor): void {
    this.plugins.set(plugin.id, plugin);
  }

  get(id: ProviderPluginId | string): ProviderPluginDescriptor | undefined {
    return this.plugins.get(id);
  }

  list(): ProviderPluginDescriptor[] {
    return Array.from(this.plugins.values());
  }
}

export function createDefaultProviderRegistry(): ProviderPluginRegistry {
  return new ProviderPluginRegistry(BUILTIN_PROVIDER_PLUGINS);
}
