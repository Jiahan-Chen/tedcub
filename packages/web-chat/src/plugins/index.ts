/**
 * Layer 1 (UI Layer) Modular Plugin Registry.
 * Strictly owns presentation-side plugins (right-side preview drawer, squad structure board,
 * composer triggers, read-only Pi capabilities inspector). Execution tools, MCP, and Skills stay in Layer 2C (harness-pi).
 */

export type UiPluginId =
  | "artifact-preview"
  | "squad-board"
  | "workflow-board"
  | "scheduler"
  | "pi-capabilities"
  | "persona-mention";

export interface UiPluginDescriptor {
  id: UiPluginId;
  name: string;
  nameZh: string;
  version: string;
  layer: "ui-layer";
  category: "preview" | "inspector" | "composer";
  description: string;
  descriptionZh: string;
  defaultEnabled: boolean;
}

export const BUILTIN_UI_PLUGINS: UiPluginDescriptor[] = [
  {
    id: "squad-board",
    name: "Squad Delegation & Mindmap Board",
    nameZh: "分线协作派单与右侧结构看板",
    version: "1.0.0",
    layer: "ui-layer",
    category: "preview",
    description:
      "Drafts multi-partner delegation plans, spawns group workspaces, and visualizes live task flow and member memory in the right sidebar.",
    descriptionZh:
      "支持主控角色拟定分线派单方案、自动拉群协同，并在右侧栏实时查看任务进度与成员记忆。",
    defaultEnabled: true,
  },
  {
    id: "workflow-board",
    name: "Multi-Stage Engineering Workflow",
    nameZh: "研发工作流看板",
    version: "1.0.0",
    layer: "ui-layer",
    category: "preview",
    description:
      "Tracks multi-stage engineering pipelines (research, parallel worktree dev, structured review/repair loops, gates, and pre-commit review) per project room.",
    descriptionZh:
      "按项目母房追踪 5 阶段研发流水线（调研、前后端并行 worktree、结构化审阅与返修、关口决策与提交前总审），原生支持同项目多草案并发与阶段子房钻取。",
    defaultEnabled: true,
  },
  {
    id: "scheduler",
    name: "Scheduled Tasks & Timers",
    nameZh: "定时任务与闹钟",
    version: "1.0.0",
    layer: "ui-layer",
    category: "preview",
    description:
      "Persistent local timers, intervals, and recurring schedules created by AI, with a quick viewer and manager in the right sidebar.",
    descriptionZh:
      "支持单次定时、间隔提醒与周期任务（重启后不丢失），可在右侧栏随时查看、管理或删除定时任务。",
    defaultEnabled: true,
  },
  {
    id: "pi-capabilities",
    name: "Architecture & Runtime Inspector",
    nameZh: "Tedcub 架构与内核透视",
    version: "1.0.0",
    layer: "ui-layer",
    category: "inspector",
    description:
      "Read-only live topology across Tedcub's modular layers: Layer 1 UI/Composer plugins, Layer 2C Pi Kernel/MCP/Skills, and Layer 3 Provider plugins.",
    descriptionZh:
      "只读透视 Tedcub 自身各模块层实况：Layer 1 UI/编辑器插件、Layer 2C Pi 内核上下文插件/MCP/Skills 与 Layer 3 模型运行器插件，UI 层零重复实现。",
    defaultEnabled: true,
  },
  {
    id: "persona-mention",
    name: "@ Partner Summary Mention",
    nameZh: "@ 搭档摘要接入",
    version: "1.0.0",
    layer: "ui-layer",
    category: "composer",
    description:
      "Type @ in the composer to reference any partner and inject a lightweight summary of their context.",
    descriptionZh:
      "在输入框键入 @ 选择已有搭档，将对方的背景摘要轻量接入当前对话。",
    defaultEnabled: true,
  },
];

const PLUGIN_STORAGE_KEY = "tedcub_ui_plugins_enabled_v1";

export type UiPluginStateMap = Record<UiPluginId, boolean>;

export function loadUiPluginStates(): UiPluginStateMap {
  const defaults: UiPluginStateMap = {
    "artifact-preview": true,
    "squad-board": true,
    "workflow-board": true,
    scheduler: true,
    "pi-capabilities": true,
    "persona-mention": true,
  };
  try {
    const raw = window.localStorage.getItem(PLUGIN_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<UiPluginStateMap>;
    return {
      "artifact-preview":
        typeof parsed["artifact-preview"] === "boolean"
          ? parsed["artifact-preview"]
          : defaults["artifact-preview"],
      "squad-board":
        typeof parsed["squad-board"] === "boolean"
          ? parsed["squad-board"]
          : defaults["squad-board"],
      "workflow-board":
        typeof parsed["workflow-board"] === "boolean"
          ? parsed["workflow-board"]
          : defaults["workflow-board"],
      scheduler:
        typeof parsed.scheduler === "boolean"
          ? parsed.scheduler
          : defaults.scheduler,
      "pi-capabilities":
        typeof parsed["pi-capabilities"] === "boolean"
          ? parsed["pi-capabilities"]
          : defaults["pi-capabilities"],
      "persona-mention":
        typeof parsed["persona-mention"] === "boolean"
          ? parsed["persona-mention"]
          : defaults["persona-mention"],
    };
  } catch {
    return defaults;
  }
}

export function saveUiPluginStates(states: UiPluginStateMap): void {
  try {
    window.localStorage.setItem(PLUGIN_STORAGE_KEY, JSON.stringify(states));
  } catch {
    // ignore storage errors
  }
}
