import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type {
  WorkflowRunState,
  WorkflowStageRuntimeState,
} from "@chat-sop/sop-kernel/types";
import type { WorkflowWorktreeArchiveFields, WorktreeItem } from "../../api";
import {
  WorktreeRunStagesPanel,
  computeStageDurationSummary,
  countReviewSeverities,
  getUniqueSupersededSubRoomIds,
} from "./WorktreeRunStagesPanel";

// Minimal in-memory DOM shim for react-dom/client in node:test
class MiniEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented = false;
  propagationStopped = false;
  target: MiniNode | null = null;
  currentTarget: MiniNode | null = null;
  constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean }) {
    this.type = type;
    this.bubbles = Boolean(init?.bubbles);
    this.cancelable = Boolean(init?.cancelable);
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this.propagationStopped = true;
  }
}

class MiniNode {
  nodeType: number;
  nodeName: string;
  ownerDocument: MiniDocument;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  private listeners = new Map<string, Set<(ev: MiniEvent) => void>>();

  constructor(nodeType: number, nodeName: string, doc: MiniDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = doc;
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): MiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? this.parentNode.childNodes[idx + 1] ?? null : null;
  }
  get parentElement(): MiniElement | null {
    return this.parentNode instanceof MiniElement ? this.parentNode : null;
  }
  appendChild<T extends MiniNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends MiniNode>(child: T, before: MiniNode | null): T {
    if (!before) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(before);
    child.parentNode = this;
    if (idx === -1) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild<T extends MiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  addEventListener(type: string, fn: (ev: MiniEvent) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (ev: MiniEvent) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev: MiniEvent): boolean {
    ev.target = this;
    const chain: MiniNode[] = [];
    let cur: MiniNode | null = this;
    while (cur) {
      chain.push(cur);
      cur = cur.parentNode;
    }
    for (const node of chain) {
      ev.currentTarget = node;
      const set = node.listeners.get(ev.type);
      if (set) {
        for (const fn of [...set]) fn(ev);
      }
      if (!ev.bubbles || ev.propagationStopped) break;
    }
    return !ev.defaultPrevented;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(val: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (val) this.appendChild(new MiniText(String(val), this.ownerDocument));
  }
}

class MiniText extends MiniNode {
  private _data: string;
  constructor(data: string, doc: MiniDocument) {
    super(3, "#text", doc);
    this._data = data;
  }
  get nodeValue(): string {
    return this._data;
  }
  set nodeValue(val: string) {
    this._data = String(val);
  }
  get textContent(): string {
    return this._data;
  }
  set textContent(val: string) {
    this._data = String(val);
  }
}

class MiniElement extends MiniNode {
  tagName: string;
  namespaceURI: string;
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  disabled = false;
  type = "";

  constructor(tagName: string, doc: MiniDocument, ns = "http://www.w3.org/1999/xhtml") {
    super(1, tagName.toUpperCase(), doc);
    this.tagName = ns === "http://www.w3.org/2000/svg" ? tagName : tagName.toUpperCase();
    this.namespaceURI = ns;
  }
  setAttribute(name: string, val: string) {
    const str = String(val);
    this.attributes.set(name, str);
    if (name === "disabled") this.disabled = true;
    if (name === "type") this.type = str;
  }
  setAttributeNS(_ns: string | null, name: string, val: string) {
    this.setAttribute(name, val);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent(new MiniEvent("click", { bubbles: true, cancelable: true }));
  }
}

class MiniDocument extends MiniNode {
  defaultView: unknown;
  documentElement: MiniElement;
  body: MiniElement;
  constructor() {
    super(9, "#document", null as unknown as MiniDocument);
    this.ownerDocument = this;
    this.documentElement = new MiniElement("html", this);
    this.body = new MiniElement("body", this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }
  createElement(tag: string): MiniElement {
    return new MiniElement(tag, this);
  }
  createElementNS(ns: string, tag: string): MiniElement {
    return new MiniElement(tag, this, ns);
  }
  createTextNode(text: string): MiniText {
    return new MiniText(text, this);
  }
}

async function withMiniDom<T>(
  fn: (container: MiniElement) => Promise<T>,
): Promise<T> {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;
  const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  const prevHTMLElement = (globalThis as Record<string, unknown>).HTMLElement;
  const prevHTMLIFrameElement = (globalThis as Record<string, unknown>).HTMLIFrameElement;
  const prevElement = (globalThis as Record<string, unknown>).Element;
  const prevSVGElement = (globalThis as Record<string, unknown>).SVGElement;
  const prevNode = (globalThis as Record<string, unknown>).Node;

  const doc = new MiniDocument();
  class MiniIFrameElement extends MiniElement {}
  const win = {
    document: doc,
    HTMLIFrameElement: MiniIFrameElement,
    HTMLElement: MiniElement,
    Element: MiniElement,
    SVGElement: MiniElement,
    Node: MiniNode,
  };
  doc.defaultView = win;

  (globalThis as Record<string, unknown>).window = win;
  (globalThis as Record<string, unknown>).document = doc;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as Record<string, unknown>).HTMLElement = MiniElement;
  (globalThis as Record<string, unknown>).HTMLIFrameElement = MiniIFrameElement;
  (globalThis as Record<string, unknown>).Element = MiniElement;
  (globalThis as Record<string, unknown>).SVGElement = MiniElement;
  (globalThis as Record<string, unknown>).Node = MiniNode;

  const container = doc.createElement("div");
  doc.body.appendChild(container);
  try {
    return await fn(container);
  } finally {
    (globalThis as Record<string, unknown>).window = prevWindow;
    (globalThis as Record<string, unknown>).document = prevDocument;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    (globalThis as Record<string, unknown>).HTMLElement = prevHTMLElement;
    (globalThis as Record<string, unknown>).HTMLIFrameElement = prevHTMLIFrameElement;
    (globalThis as Record<string, unknown>).Element = prevElement;
    (globalThis as Record<string, unknown>).SVGElement = prevSVGElement;
    (globalThis as Record<string, unknown>).Node = prevNode;
  }
}

function findByTestId(root: MiniElement, testId: string): MiniElement | undefined {
  let found: MiniElement | undefined;
  const walk = (node: MiniNode) => {
    if (found) return;
    if (node instanceof MiniElement && node.getAttribute("data-testid") === testId) {
      found = node;
      return;
    }
    for (const child of node.childNodes) walk(child);
  };
  walk(root);
  return found;
}

function makeRichRun(): WorkflowRunState {
  const backendWt: WorkflowRunState["worktrees"]["backend"] & WorkflowWorktreeArchiveFields = {
    branch: "wf/wf_rich_0516/backend",
    path: "/home/martin/.tedcub/worktrees/tedcub/wf_rich_0516/backend",
    baseCommit: "204e1a7000000000000000000000000000000000",
    status: "cleaned",
    cleanedAt: "2026-12-19T04:20:00.000Z",
    archiveSummary: {
      headCommit: {
        hash: "abc1234000000000000000000000000000000000",
        shortHash: "abc1234",
        subject: "feat: backend reconcile",
        committedAt: "2026-12-19T04:10:00.000Z",
      },
      aheadCount: 4,
      changedFileCount: 35,
      changedFilesSample: ["packages/server/src/workflow-worktree-health.ts", "packages/server/src/workflow-http.ts"],
      mergedIntoMain: true,
    },
  };
  const frontendWt: WorkflowRunState["worktrees"]["frontend"] & WorkflowWorktreeArchiveFields = {
    branch: "wf/wf_rich_0516/frontend",
    path: "/home/martin/.tedcub/worktrees/tedcub/wf_rich_0516/frontend",
    baseCommit: "204e1a7000000000000000000000000000000000",
    status: "cleaned",
    // Legacy archived record: no archiveSummary and no cleanedAt
  };

  return {
    schemaVersion: 1,
    runId: "wf_rich_0516",
    revision: 5,
    projectRoomId: "room_tedcub",
    projectSlug: "tedcub",
    projectRoot: "/home/martin/tedcub",
    profileName: "default",
    task: "实施 Worktree 时间线升级",
    options: {
      skipFrontend: false,
      skipBackend: false,
      useWorktree: true,
      baseRef: "main",
      maxRounds: 5,
      gateMode: "bot-auto",
    },
    status: "done",
    currentStage: null,
    currentRound: 2,
    autoRoundsUsed: 1,
    worktrees: {
      backend: backendWt,
      frontend: frontendWt,
    },
    stages: {
      research: {
        status: "done",
        activeSubRoomId: "sub_research_1",
        supersededSubRoomIds: [],
        attempts: [
          {
            attempt: 1,
            subRoomId: "sub_research_1",
            mode: "codex",
            model: "gpt-5.4",
            effort: "high",
            outcome: "ok",
            error: null,
            startedAt: "2026-12-19T03:00:00.000Z",
            completedAt: "2026-12-19T03:02:00.000Z",
          },
        ],
        latestOutputExcerpt: "调研完成，确认 A/B/C 三模块契约",
        contractText: "## 接口契约全文\nPOST /api/workflows/worktrees/cleanup-empty-dirs",
      },
      backend: {
        status: "done",
        activeSubRoomId: "sub_be_2",
        supersededSubRoomIds: ["sub_be_1", "sub_be_1", "sub_be_2"], // includes duplicate & activeId
        attempts: [
          {
            attempt: 1,
            subRoomId: "sub_be_1",
            mode: "codex",
            model: "gpt-5.3",
            outcome: "failed",
            error: "quota",
            startedAt: "2026-12-19T03:05:00.000Z",
            completedAt: "2026-12-19T03:06:00.000Z",
          },
          {
            attempt: 2,
            subRoomId: "sub_be_2",
            mode: "codex",
            model: "gpt-5.4",
            effort: "high",
            outcome: "ok",
            error: null,
            startedAt: "2026-12-19T03:07:00.000Z",
            completedAt: "2026-12-19T03:10:00.000Z",
          },
        ],
        latestOutputExcerpt: "后端双空校准与批量空目录接口已完成",
      },
      frontend: {
        status: "done",
        activeSubRoomId: "sub_fe_1",
        supersededSubRoomIds: ["sub_fe_old_a", "sub_fe_old_b"],
        attempts: [
          {
            attempt: 1,
            subRoomId: "sub_fe_1",
            mode: "claude",
            model: "claude-opus-4-6",
            effort: "medium",
            outcome: "ok",
            error: null,
            startedAt: "2026-12-19T03:07:00.000Z",
            completedAt: "2026-12-19T03:12:00.000Z",
          },
        ],
        latestOutputExcerpt: "前端双视图与五阶段面板已完成",
      },
      review: {
        status: "done",
        activeSubRoomId: "sub_rev_2",
        supersededSubRoomIds: ["sub_rev_1"],
        attempts: [
          {
            attempt: 1,
            subRoomId: "sub_rev_1",
            mode: "codex",
            model: "gpt-5.4",
            outcome: "ok",
            error: null,
            startedAt: "2026-12-19T03:13:00.000Z",
            completedAt: "2026-12-19T03:14:30.000Z",
          },
        ],
        latestOutputExcerpt: "两轮审阅后通过",
      },
      summary: {
        status: "done",
        activeSubRoomId: "sub_sum_1",
        supersededSubRoomIds: [],
        attempts: [
          {
            attempt: 1,
            subRoomId: "sub_sum_1",
            mode: "codex",
            model: "gpt-5.4",
            outcome: "ok",
            error: null,
            startedAt: "2026-12-19T03:15:00.000Z",
            completedAt: "2026-12-19T03:16:00.000Z",
          },
        ],
        latestOutputExcerpt: "阶段总结文本",
      },
    },
    reviews: [
      {
        round: 1,
        subRoomId: "sub_rev_1",
        verdict: "CHANGES_REQUESTED",
        blockingCount: 99, // Deliberately mismatched to prove panel counts findings[].severity, NOT blockingCount
        noteCount: 1,
        contractCheck: "部分不符",
        requiredChecks: ["npm run typecheck"],
        summary: "第 1 轮发现 1 个 P0 与 2 个 P1 问题",
        findings: [
          {
            severity: "P0",
            owner: "backend",
            location: "packages/server/src/workflow-worktree-health.ts:520",
            problem: "空目录复核缺漏",
            suggestion: "补齐删除前二次检查",
          },
          {
            severity: "P1",
            owner: "frontend",
            location: "packages/web-chat/src/plugins/workflow-board/worktree-timeline-model.ts:210",
            problem: "时间筛选跨周边界",
            suggestion: "按周一 00:00 对齐",
          },
          {
            severity: "P1",
            owner: "frontend",
            location: "packages/web-chat/src/plugins/workflow-board/WorktreeRunStagesPanel.tsx:140",
            problem: "历史子房未去重",
            suggestion: "过滤 activeSubRoomId 与重复项",
          },
          {
            severity: "P2",
            owner: "frontend",
            location: "packages/web-chat/src/plugins/workflow-board/WorktreeTimelineView.tsx:310",
            problem: "文案微调",
            suggestion: "统一中性徽章说明",
          },
        ],
        recordedAt: "2026-12-19T03:14:00.000Z",
      },
      {
        round: 2,
        subRoomId: "sub_rev_2",
        verdict: "PASS",
        blockingCount: 0,
        noteCount: 0,
        contractCheck: "全部一致",
        requiredChecks: ["npm run typecheck", "npm run build:web"],
        summary: "第 2 轮全部验证通过",
        findings: [],
        recordedAt: "2026-12-19T03:15:00.000Z",
      },
    ],
    activeGate: null,
    gateDecisions: [],
    finalReview: {
      summarySubRoomId: "sub_sum_1",
      summaryExcerpt: "最终总结：A/B/C 三模块全绿可合入",
      overlappingFiles: [],
      finalizedBy: "human",
      finalizedAt: "2026-12-19T04:15:00.000Z",
      botSignoff: {
        decidedAt: "2026-12-19T04:00:00.000Z",
        round: 2,
        gateId: "gate_2",
        summary: "Bot 确认双端单测全绿",
      },
    },
    createdAt: "2026-12-19T03:00:00.000Z",
    updatedAt: "2026-12-19T04:20:00.000Z",
  } as WorkflowRunState;
}

test("pure helpers: computeStageDurationSummary clamps invalid/negative durations, deduplicates superseded sub-rooms, and counts findings severity", () => {
  const stage: WorkflowStageRuntimeState = {
    status: "running",
    activeSubRoomId: "sub_active",
    supersededSubRoomIds: ["sub_old_1", "sub_old_1", "sub_active", "sub_old_2", ""],
    attempts: [
      {
        attempt: 1,
        subRoomId: "sub_old_1",
        mode: "codex",
        model: "m1",
        outcome: "failed",
        error: "err",
        // Inverted timestamps must NOT yield negative duration
        startedAt: "2026-12-19T04:10:00.000Z",
        completedAt: "2026-12-19T04:05:00.000Z",
      },
      {
        attempt: 2,
        subRoomId: "sub_old_2",
        mode: "codex",
        model: "m2",
        outcome: "ok",
        error: null,
        startedAt: "2026-12-19T04:00:00.000Z",
        completedAt: "2026-12-19T04:01:30.000Z", // 90s
      },
      {
        attempt: 3,
        subRoomId: "sub_active",
        mode: "codex",
        model: "m3",
        outcome: "running",
        error: null,
        startedAt: "2026-12-19T04:02:00.000Z",
        completedAt: null, // running to nowMs = +30s
      },
    ],
    latestOutputExcerpt: null,
  };

  const nowMs = Date.parse("2026-12-19T04:02:30.000Z");
  const dur = computeStageDurationSummary(stage, nowMs);
  assert.equal(dur.totalMs, 120_000);
  assert.equal(dur.hasValidDuration, true);
  assert.equal(dur.isRunning, true);

  // Running attempt with nowMs < startedAt must clamp to 0
  const futureStage: WorkflowStageRuntimeState = {
    status: "running",
    activeSubRoomId: "sub_f",
    supersededSubRoomIds: [],
    attempts: [
      {
        attempt: 1,
        subRoomId: "sub_f",
        mode: "codex",
        model: "m",
        outcome: "running",
        error: null,
        startedAt: "2026-12-19T05:00:00.000Z",
        completedAt: null,
      },
    ],
    latestOutputExcerpt: null,
  };
  assert.equal(computeStageDurationSummary(futureStage, nowMs).totalMs, 0);

  assert.deepEqual(getUniqueSupersededSubRoomIds(stage), ["sub_old_1", "sub_old_2"]);
  assert.deepEqual(
    countReviewSeverities({
      round: 1,
      subRoomId: "sub_rev_1",
      verdict: "CHANGES_REQUESTED",
      blockingCount: 10,
      noteCount: 2,
      contractCheck: "需修复",
      requiredChecks: [],
      summary: "",
      findings: [
        { severity: "P0", owner: "backend", location: "a.ts:1", problem: "p0", suggestion: "fix" },
        { severity: "P1", owner: "backend", location: "b.ts:2", problem: "p1", suggestion: "fix" },
        { severity: "P2", owner: "frontend", location: "c.ts:3", problem: "p2a", suggestion: "fix" },
        { severity: "P2", owner: "frontend", location: "d.ts:4", problem: "p2b", suggestion: "fix" },
      ],
      recordedAt: "2026-12-19T04:00:00.000Z",
    }),
    { p0: 1, p1: 1, p2: 2 },
  );
});

test("WorktreeRunStagesPanel renders 5 stages, collapsible contract, archive snapshot vs legacy fallback, multi-round review P0/P1/P2 counts, and superseded sub-room navigation without triggering Diff on archived roles", async () => {
  await withMiniDom(async (container) => {
    const openedSubRooms: string[] = [];
    const openedProjectRooms: string[] = [];
    const openedDiffItems: WorktreeItem[] = [];
    const run = makeRichRun();

    // Pass a stale live item for cleaned backend to verify panel NEVER offers Diff for cleaned roles
    const staleBackendItem: WorktreeItem = {
      runId: run.runId,
      displayTitle: "rich",
      projectRoomId: run.projectRoomId,
      runStatus: "done",
      stageSubRoomId: "sub_be_2",
      role: "backend",
      branch: "wf/wf_rich_0516/backend",
      path: "/home/martin/.tedcub/worktrees/tedcub/wf_rich_0516/backend",
      exists: true,
      registeredInGit: true,
      baseCommit: null,
      headCommit: null,
      aheadCount: 1,
      behindMainCount: 0,
      dirtyCount: 0,
      changedFiles: [],
      overlappingFiles: [],
      healthState: "merged_cleanable",
      runCreatedAt: run.createdAt,
      runUpdatedAt: run.updatedAt,
      finalizedAt: run.finalReview.finalizedAt,
    };

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          <WorktreeRunStagesPanel
            run={run}
            items={[staleBackendItem]}
            nowMs={Date.parse("2026-12-19T04:30:00.000Z")}
            isZh={true}
            onOpenStageSubRoom={(id) => openedSubRooms.push(id)}
            onOpenProjectRoom={(id) => openedProjectRooms.push(id)}
            onOpenDiff={(item) => openedDiffItems.push(item)}
          />,
        );
      });

      // Default compact mode: shows all 5 stage pills, detail section hidden
      assert.ok(findByTestId(container, "stage-pill-wf_rich_0516-research"));
      assert.ok(findByTestId(container, "stage-pill-wf_rich_0516-summary"));
      assert.equal(findByTestId(container, "stages-detail-wf_rich_0516"), undefined);

      // Expand full 5-stage view
      await act(async () => {
        findByTestId(container, "stages-toggle-wf_rich_0516")!.click();
      });
      const detail = findByTestId(container, "stages-detail-wf_rich_0516")!;
      assert.ok(detail);

      // Research: excerpt + collapsible contractText
      assert.ok(detail.textContent.includes("调研完成，确认 A/B/C 三模块契约"));
      assert.equal(findByTestId(detail, "stage-contract-body-wf_rich_0516"), undefined);
      await act(async () => {
        findByTestId(detail, "stage-contract-toggle-wf_rich_0516")!.click();
      });
      assert.ok(
        findByTestId(detail, "stage-contract-body-wf_rich_0516")!.textContent.includes(
          "POST /api/workflows/worktrees/cleanup-empty-dirs",
        ),
      );

      // Backend: archived with archiveSummary (NO Diff button despite staleBackendItem passed!)
      assert.ok(findByTestId(detail, "stage-worktree-archived-backend"));
      assert.equal(findByTestId(detail, "stage-open-diff-backend"), undefined);
      assert.ok(detail.textContent.includes("已合并归档"));
      assert.ok(detail.textContent.includes("改动文件 35"));

      // Frontend: legacy archived without archiveSummary -> honest fallback message
      const feArchive = findByTestId(detail, "stage-worktree-archived-frontend")!;
      assert.ok(
        feArchive.textContent.includes("历史工作树已清理归档，可进子房查看原交付记录"),
      );

      // Review: round 1 exact P0:1 P1:2 P2:1 (NOT blockingCount:99), round 2 pass
      const round1 = findByTestId(detail, "review-round-wf_rich_0516-1")!;
      assert.ok(round1.textContent.includes("P0:1"));
      assert.ok(round1.textContent.includes("P1:2"));
      assert.ok(round1.textContent.includes("P2:1"));
      const round2 = findByTestId(detail, "review-round-wf_rich_0516-2")!;
      assert.ok(round2.textContent.includes("通过"));

      // Summary: finalReview.summaryExcerpt + botSignoff
      assert.ok(detail.textContent.includes("最终总结：A/B/C 三模块全绿可合入"));
      assert.ok(findByTestId(detail, "stage-bot-signoff-wf_rich_0516")!.textContent.includes("Bot 确认双端单测全绿"));

      // Navigation: active sub-room, deduplicated superseded sub-room, project mother room
      await act(async () => {
        findByTestId(detail, "stage-open-subroom-wf_rich_0516-backend")!.click();
        findByTestId(detail, "stage-superseded-toggle-wf_rich_0516-backend")!.click();
      });
      const supersededList = findByTestId(detail, "stage-superseded-list-wf_rich_0516-backend")!;
      assert.ok(supersededList);
      await act(async () => {
        findByTestId(supersededList, "stage-superseded-room-sub_be_1")!.click();
        findByTestId(detail, "stages-open-project-room-wf_rich_0516")!.click();
      });

      assert.deepEqual(openedSubRooms, ["sub_be_2", "sub_be_1"]);
      assert.deepEqual(openedProjectRooms, ["room_tedcub"]);
      assert.equal(openedDiffItems.length, 0);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
    }
  });
});

test("WorktreeRunStagesPanel opens live Diff when worktree is active & present", async () => {
  await withMiniDom(async (container) => {
    const openedDiffItems: WorktreeItem[] = [];
    const run = makeRichRun();
    run.status = "running";
    run.worktrees.backend = {
      branch: "wf/wf_rich_0516/backend",
      path: "/home/martin/.tedcub/worktrees/tedcub/wf_rich_0516/backend",
      baseCommit: "204e1a7",
      status: "active",
    };

    const liveItem: WorktreeItem = {
      runId: run.runId,
      displayTitle: "live run",
      projectRoomId: run.projectRoomId,
      runStatus: "running",
      stageSubRoomId: "sub_be_2",
      role: "backend",
      branch: "wf/wf_rich_0516/backend",
      path: "/home/martin/.tedcub/worktrees/tedcub/wf_rich_0516/backend",
      exists: true,
      registeredInGit: true,
      baseCommit: {
        hash: "204e1a7000000000000000000000000000000000",
        shortHash: "204e1a7",
        subject: "base",
        committedAt: "2026-12-19T03:00:00.000Z",
      },
      headCommit: null,
      aheadCount: 2,
      behindMainCount: 0,
      dirtyCount: 1,
      changedFiles: [{ path: "a.ts", status: "M", additions: 3, deletions: 1 }],
      overlappingFiles: [],
      healthState: "running",
      runCreatedAt: run.createdAt,
      runUpdatedAt: run.updatedAt,
      finalizedAt: null,
    };

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          <WorktreeRunStagesPanel
            run={run}
            items={[liveItem]}
            nowMs={Date.parse("2026-12-19T04:30:00.000Z")}
            isZh={true}
            defaultExpanded={true}
            onOpenStageSubRoom={() => {}}
            onOpenProjectRoom={() => {}}
            onOpenDiff={(item) => openedDiffItems.push(item)}
          />,
        );
      });

      const diffBtn = findByTestId(container, "stage-open-diff-backend");
      assert.ok(diffBtn);
      await act(async () => {
        diffBtn.click();
      });
      assert.equal(openedDiffItems.length, 1);
      assert.equal(openedDiffItems[0].role, "backend");
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
    }
  });
});

test("rework P1 #1: GIT_TIMEOUT / loading / stale snapshot renders unknown_probe (never archived) for active running & done roles", async () => {
  await withMiniDom(async (container) => {
    let retryCalls = 0;

    const makeActiveRun = (runId: string, status: "running" | "done"): WorkflowRunState => {
      const run = makeRichRun();
      run.runId = runId;
      run.status = status;
      run.worktrees.backend = {
        branch: `wf/${runId}/backend`,
        path: `/home/martin/.tedcub/worktrees/tedcub/${runId}/backend`,
        baseCommit: "204e1a7000000000000000000000000000000000",
        status: "active",
      };
      run.worktrees.frontend = null;
      return run;
    };

    const runningRun = makeActiveRun("wf_probe_running", "running");
    const doneRun = makeActiveRun("wf_probe_done", "done");

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);

      // 1. GIT_TIMEOUT on running active role -> unknown_probe (NOT "已清理归档")
      await act(async () => {
        root!.render(
          <WorktreeRunStagesPanel
            run={runningRun}
            items={[]}
            snapshotMeta={{ loaded: true, stale: false, error: "GIT_TIMEOUT" }}
            projectCovered={false}
            nowMs={Date.parse("2026-12-19T04:30:00.000Z")}
            isZh={true}
            defaultExpanded={true}
            onRetryProbe={() => {
              retryCalls += 1;
            }}
            onOpenStageSubRoom={() => {}}
            onOpenProjectRoom={() => {}}
            onOpenDiff={() => {}}
          />,
        );
      });
      const runningUnknown = findByTestId(container, "stage-worktree-unknown-backend");
      assert.ok(runningUnknown, "running active role must render unknown_probe on GIT_TIMEOUT");
      assert.equal(findByTestId(container, "stage-worktree-archived-backend"), undefined);
      assert.ok(runningUnknown.textContent.includes("实时体检失败，状态未确认"));
      assert.ok(!runningUnknown.textContent.includes("已清理归档"));
      assert.ok(!runningUnknown.textContent.includes("已完成归档"));
      assert.ok(!runningUnknown.textContent.includes("历史工作树已清理归档"));
      const retryBtn = findByTestId(container, "stage-retry-probe-backend");
      assert.ok(retryBtn);
      await act(async () => {
        retryBtn.click();
      });
      assert.equal(retryCalls, 1);

      // 2. GIT_TIMEOUT on done active role -> unknown_probe (NOT "已完成归档")
      await act(async () => {
        root!.render(
          <WorktreeRunStagesPanel
            run={doneRun}
            items={[]}
            snapshotMeta={{ loaded: true, stale: false, error: "GIT_TIMEOUT" }}
            projectCovered={false}
            nowMs={Date.parse("2026-12-19T04:30:00.000Z")}
            isZh={true}
            defaultExpanded={true}
            onOpenStageSubRoom={() => {}}
            onOpenProjectRoom={() => {}}
            onOpenDiff={() => {}}
          />,
        );
      });
      const doneUnknown = findByTestId(container, "stage-worktree-unknown-backend");
      assert.ok(doneUnknown, "done active role must render unknown_probe on GIT_TIMEOUT");
      assert.equal(findByTestId(container, "stage-worktree-archived-backend"), undefined);
      assert.ok(!doneUnknown.textContent.includes("已完成归档"));
      assert.ok(!doneUnknown.textContent.includes("已清理归档"));
      assert.ok(!doneUnknown.textContent.includes("历史工作树已清理归档"));

      // 3. Loading & stale snapshot -> unknown_probe
      await act(async () => {
        root!.render(
          <WorktreeRunStagesPanel
            run={doneRun}
            items={[]}
            snapshotMeta={{ loaded: false, stale: false, error: null }}
            projectCovered={false}
            nowMs={Date.parse("2026-12-19T04:30:00.000Z")}
            isZh={true}
            defaultExpanded={true}
            onOpenStageSubRoom={() => {}}
            onOpenProjectRoom={() => {}}
            onOpenDiff={() => {}}
          />,
        );
      });
      assert.ok(
        findByTestId(container, "stage-worktree-unknown-backend")?.textContent.includes(
          "实时体检加载中",
        ),
      );

      await act(async () => {
        root!.render(
          <WorktreeRunStagesPanel
            run={doneRun}
            items={[]}
            snapshotMeta={{ loaded: true, stale: true, error: null }}
            projectCovered={false}
            nowMs={Date.parse("2026-12-19T04:30:00.000Z")}
            isZh={true}
            defaultExpanded={true}
            onOpenStageSubRoom={() => {}}
            onOpenProjectRoom={() => {}}
            onOpenDiff={() => {}}
          />,
        );
      });
      assert.ok(
        findByTestId(container, "stage-worktree-unknown-backend")?.textContent.includes(
          "快照待刷新",
        ),
      );

      // 4. Trustworthy & project-covered snapshot for terminal done run -> archived
      await act(async () => {
        root!.render(
          <WorktreeRunStagesPanel
            run={doneRun}
            items={[]}
            snapshotMeta={{ loaded: true, stale: false, error: null }}
            projectCovered={true}
            nowMs={Date.parse("2026-12-19T04:30:00.000Z")}
            isZh={true}
            defaultExpanded={true}
            onOpenStageSubRoom={() => {}}
            onOpenProjectRoom={() => {}}
            onOpenDiff={() => {}}
          />,
        );
      });
      assert.ok(findByTestId(container, "stage-worktree-archived-backend"));
      assert.equal(findByTestId(container, "stage-worktree-unknown-backend"), undefined);

      // 5. Explicit cleaned role ALWAYS renders archived even when snapshot failed
      const cleanedRun = makeActiveRun("wf_probe_cleaned", "done");
      cleanedRun.worktrees.backend!.status = "cleaned";
      await act(async () => {
        root!.render(
          <WorktreeRunStagesPanel
            run={cleanedRun}
            items={[]}
            snapshotMeta={{ loaded: true, stale: false, error: "GIT_TIMEOUT" }}
            projectCovered={false}
            nowMs={Date.parse("2026-12-19T04:30:00.000Z")}
            isZh={true}
            defaultExpanded={true}
            onOpenStageSubRoom={() => {}}
            onOpenProjectRoom={() => {}}
            onOpenDiff={() => {}}
          />,
        );
      });
      assert.ok(findByTestId(container, "stage-worktree-archived-backend"));
      assert.equal(findByTestId(container, "stage-worktree-unknown-backend"), undefined);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
    }
  });
});
