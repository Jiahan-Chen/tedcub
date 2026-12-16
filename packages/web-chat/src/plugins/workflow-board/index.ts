import type { VirtualRoom } from "../../api";
import type { RightPaneTab } from "../right-pane-tabs";

export const WORKFLOW_BOARD_PLUGIN_ID = "workflow-board" as const;
export const WORKFLOW_BOARD_TAB_ID = "plugin:workflow-board" as const;

export function createWorkflowBoardTab(
  room?: VirtualRoom | null,
  language: "en" | "zh-CN" = "zh-CN",
): RightPaneTab {
  const isEn = language === "en";
  return {
    id: WORKFLOW_BOARD_TAB_ID,
    kind: "plugin",
    pluginId: WORKFLOW_BOARD_PLUGIN_ID,
    title: isEn ? "Workflow" : "研发工作流",
    subtitle: room
      ? isEn
        ? `Workflow: ${room.name}`
        : `项目工作流：${room.name}`
      : isEn
        ? "Multi-stage engineering workflow"
        : "多阶段研发流水线与审阅关口",
    openedAt: Date.now(),
  };
}

export { WorkflowBoardTab } from "./WorkflowBoardTab";
