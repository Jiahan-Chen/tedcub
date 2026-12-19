import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type {
  VirtualRoom,
  WorkflowRunState,
  WorkflowStageRuntimeState,
} from "@chat-sop/sop-kernel/types";
import type {
  WorktreeCommitInfo,
  WorktreeItem,
  WorktreeOverviewResponse,
  WorktreeProjectSnapshot,
} from "../../api";
import { WorkflowOverviewStage } from "../../components/WorkflowOverviewStage";
import {
  WorktreeTopologyWorkspace,
  buildWorktreeNodeKey,
  computeWorktreeSummaryCounts,
  computeWorktreeTopologyLayout,
  filterWorktreeProjects,
} from "./WorktreeTopologyGraph";

// ---------------------------------------------------------------------------
// Minimal in-memory DOM shim for react-dom/client in node:test (zero deps)
// ---------------------------------------------------------------------------

class MiniEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented = false;
  propagationStopped = false;
  target: MiniNode | null = null;
  currentTarget: MiniNode | null = null;
  key?: string;
  constructor(
    type: string,
    init?: { bubbles?: boolean; cancelable?: boolean; key?: string },
  ) {
    this.type = type;
    this.bubbles = Boolean(init?.bubbles);
    this.cancelable = Boolean(init?.cancelable);
    this.key = init?.key;
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this.propagationStopped = true;
  }
  stopImmediatePropagation() {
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
  get previousSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? this.parentNode.childNodes[idx - 1] ?? null : null;
  }
  get parentElement(): MiniElement | null {
    return this.parentNode instanceof MiniElement ? this.parentNode : null;
  }
  get isConnected(): boolean {
    return this.nodeType === 9 || (this.parentNode?.isConnected ?? false);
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
        for (const fn of [...set]) {
          fn(ev);
        }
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
    if (val) {
      this.appendChild(new MiniText(String(val), this.ownerDocument));
    }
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
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  value = "";
  checked = false;
  selected = false;
  defaultSelected = false;
  disabled = false;
  type = "";

  get options(): MiniElement[] {
    const out: MiniElement[] = [];
    const walk = (node: MiniNode) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          if (child.tagName === "OPTION") out.push(child);
          else walk(child);
        }
      }
    };
    walk(this);
    return out;
  }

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
    if (name === "value") this.value = str;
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

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  closest(selector: string): MiniElement | null {
    const tags = selector
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    let cur: MiniNode | null = this;
    while (cur) {
      if (cur instanceof MiniElement && tags.includes(cur.tagName.toUpperCase())) {
        return cur;
      }
      cur = cur.parentNode;
    }
    return null;
  }

  click() {
    if (this.disabled) return;
    this.dispatchEvent(new MiniEvent("click", { bubbles: true, cancelable: true }));
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }
  scrollIntoView() {
    this.scrolledIntoView = true;
  }
  scrolledIntoView = false;
}

class MiniDocument extends MiniNode {
  defaultView: unknown;
  documentElement: MiniElement;
  body: MiniElement;
  activeElement: MiniElement | null = null;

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
  fn: (doc: MiniDocument, container: MiniElement) => Promise<T>,
): Promise<T> {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;
  const prevNavigator = (globalThis as Record<string, unknown>).navigator;
  const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  const prevHTMLElement = (globalThis as Record<string, unknown>).HTMLElement;
  const prevHTMLIFrameElement = (globalThis as Record<string, unknown>).HTMLIFrameElement;
  const prevHTMLInputElement = (globalThis as Record<string, unknown>).HTMLInputElement;
  const prevHTMLTextAreaElement = (globalThis as Record<string, unknown>).HTMLTextAreaElement;
  const prevHTMLSelectElement = (globalThis as Record<string, unknown>).HTMLSelectElement;
  const prevElement = (globalThis as Record<string, unknown>).Element;
  const prevSVGElement = (globalThis as Record<string, unknown>).SVGElement;
  const prevNode = (globalThis as Record<string, unknown>).Node;

  const doc = new MiniDocument();
  class MiniIFrameElement extends MiniElement {}
  const winListeners = new Map<string, Set<(ev: MiniEvent) => void>>();
  const win = {
    document: doc,
    HTMLIFrameElement: MiniIFrameElement,
    HTMLElement: MiniElement,
    Element: MiniElement,
    SVGElement: MiniElement,
    Node: MiniNode,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    addEventListener: (type: string, cb: (ev: MiniEvent) => void) => {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener: (type: string, cb: (ev: MiniEvent) => void) => {
      winListeners.get(type)?.delete(cb);
    },
    dispatchEvent: (ev: MiniEvent) => {
      for (const cb of [...(winListeners.get(ev.type) || [])]) cb(ev);
      return true;
    },
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    navigator: {
      clipboard: { writeText: async () => {} },
      userAgent: "node-test",
      language: "zh-CN",
    },
    localStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
  };
  doc.defaultView = win;

  (globalThis as Record<string, unknown>).window = win;
  (globalThis as Record<string, unknown>).document = doc;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: win.navigator,
  });
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as Record<string, unknown>).HTMLElement = MiniElement;
  (globalThis as Record<string, unknown>).HTMLIFrameElement = MiniIFrameElement;
  (globalThis as Record<string, unknown>).HTMLInputElement = MiniElement;
  (globalThis as Record<string, unknown>).HTMLTextAreaElement = MiniElement;
  (globalThis as Record<string, unknown>).HTMLSelectElement = MiniElement;
  (globalThis as Record<string, unknown>).Element = MiniElement;
  (globalThis as Record<string, unknown>).SVGElement = MiniElement;
  (globalThis as Record<string, unknown>).Node = MiniNode;

  const container = doc.createElement("div");
  doc.body.appendChild(container);
  try {
    return await fn(doc, container);
  } finally {
    (globalThis as Record<string, unknown>).window = prevWindow;
    (globalThis as Record<string, unknown>).document = prevDocument;
    if (prevNavigator !== undefined) {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: prevNavigator,
      });
    }
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    (globalThis as Record<string, unknown>).HTMLElement = prevHTMLElement;
    (globalThis as Record<string, unknown>).HTMLIFrameElement = prevHTMLIFrameElement;
    (globalThis as Record<string, unknown>).HTMLInputElement = prevHTMLInputElement;
    (globalThis as Record<string, unknown>).HTMLTextAreaElement = prevHTMLTextAreaElement;
    (globalThis as Record<string, unknown>).HTMLSelectElement = prevHTMLSelectElement;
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

function findButtonsByText(root: MiniElement, text: string): MiniElement[] {
  const out: MiniElement[] = [];
  const walk = (node: MiniNode) => {
    if (
      node instanceof MiniElement &&
      node.tagName === "BUTTON" &&
      node.textContent.includes(text)
    ) {
      out.push(node);
    }
    for (const child of node.childNodes) walk(child);
  };
  walk(root);
  return out;
}

function makeStage(status: WorkflowStageRuntimeState["status"] = "pending"): WorkflowStageRuntimeState {
  return {
    status,
    activeSubRoomId: null,
    supersededSubRoomIds: [],
    attempts: [],
    latestOutputExcerpt: null,
  };
}

function makeSampleRun(): WorkflowRunState {
  return {
    schemaVersion: 1,
    runId: "wf_20261218_1553_348d",
    revision: 3,
    projectRoomId: "room_tedcub",
    projectSlug: "tedcub",
    projectRoot: "/home/martin/tedcub",
    profileName: "default",
    task: "实施提案 20261218-1136：Tedcub 工作流全链路语义命名与 Worktree 可视化",
    proposalId: "20261218-1136-tedcub-workflow-semantic-naming-and-worktree-viz",
    options: {
      skipFrontend: false,
      skipBackend: false,
      useWorktree: true,
      baseRef: "main",
      maxRounds: 5,
      gateMode: "bot-auto",
    },
    status: "running",
    currentStage: "dev",
    currentRound: 1,
    autoRoundsUsed: 0,
    worktrees: {
      backend: {
        role: "backend",
        branch: "wf/wf_20261218_1553_348d/backend",
        path: "/home/martin/.tedcub/worktrees/tedcub/wf_20261218_1553_348d/backend",
        baseCommit: "f9eee62",
        status: "active",
      },
      frontend: {
        role: "frontend",
        branch: "wf/wf_20261218_1553_348d/frontend",
        path: "/home/martin/.tedcub/worktrees/tedcub/wf_20261218_1553_348d/frontend",
        baseCommit: "f9eee62",
        status: "active",
      },
    },
    stages: {
      research: makeStage("done"),
      backend: { ...makeStage("running"), activeSubRoomId: "room_sub_be_348d" },
      frontend: { ...makeStage("running"), activeSubRoomId: "room_sub_fe_348d" },
      review: makeStage("pending"),
      summary: makeStage("pending"),
    },
    reviews: [],
    activeGate: null,
    gateDecisions: [],
    finalReview: {
      summarySubRoomId: null,
      summaryExcerpt: null,
      overlappingFiles: [],
      finalizedBy: null,
      finalizedAt: null,
    },
    createdAt: "2026-12-18T07:53:00.000Z",
    updatedAt: "2026-12-18T08:00:00.000Z",
    ...({
      title: "工作流语义命名与拓扑可视化",
      displayTitle: "工作流语义命名与拓扑可视化",
      proposalTitle: "Tedcub 工作流全链路语义命名与 Worktree 实时体检",
      proposalPath: "/proposals/20261218-1136.md",
    } as Record<string, unknown>),
  } as WorkflowRunState;
}

function makeSampleProjects(): WorktreeProjectSnapshot[] {
  return [
    {
      projectRoot: "/home/martin/tedcub",
      projectSlug: "tedcub",
      mainRepo: {
        branch: "main",
        headCommit: {
          hash: "f9eee62000000000000000000000000000000000",
          shortHash: "f9eee62",
          subject: "feat: main head commit",
          committedAt: "2026-12-18T07:50:00.000Z",
        },
        mainDirtyCount: 0,
      },
      trunkCommits: [
        {
          hash: "f9eee62000000000000000000000000000000000",
          shortHash: "f9eee62",
          subject: "feat: main head commit",
          committedAt: "2026-12-18T07:50:00.000Z",
          behindMainCount: 0,
        },
        {
          hash: "111aaaa000000000000000000000000000000000",
          shortHash: "111aaaa",
          subject: "chore: older base",
          committedAt: "2026-12-18T06:00:00.000Z",
          behindMainCount: 2,
        },
      ],
      items: [
        {
          runId: "wf_20261218_1553_348d",
          displayTitle: "工作流语义命名与拓扑可视化",
          proposalTitle: "Tedcub 工作流全链路语义命名与 Worktree 实时体检",
          proposalId: "20261218-1136-tedcub-workflow-semantic-naming-and-worktree-viz",
          projectRoomId: "room_tedcub",
          runStatus: "running",
          stageSubRoomId: "room_sub_be_348d",
          role: "backend",
          branch: "wf/wf_20261218_1553_348d/backend",
          path: "/home/martin/.tedcub/worktrees/tedcub/wf_20261218_1553_348d/backend",
          exists: true,
          registeredInGit: true,
          baseCommit: {
            hash: "f9eee62000000000000000000000000000000000",
            shortHash: "f9eee62",
            subject: "feat: main head commit",
            committedAt: "2026-12-18T07:50:00.000Z",
          },
          headCommit: {
            hash: "aaa2222000000000000000000000000000000000",
            shortHash: "aaa2222",
            subject: "wip: resolver",
            committedAt: "2026-12-18T08:02:00.000Z",
          },
          aheadCount: 1,
          behindMainCount: 0,
          dirtyCount: 2,
          changedFiles: [
            { path: "packages/server/src/workflow-http.ts", status: "M", additions: 42, deletions: 4 },
            { path: "packages/shared/contract.ts", status: "M", additions: 12, deletions: 1 },
          ],
          overlappingFiles: ["packages/shared/contract.ts"],
          healthState: "running",
          runCreatedAt: "2026-12-18T07:55:00.000Z",
          runUpdatedAt: "2026-12-18T08:02:00.000Z",
          finalizedAt: null,
        },
        {
          runId: "wf_20261218_1200_2f32",
          displayTitle: "双端返修串行防撞车",
          proposalTitle: "双端返修串行防撞车提案",
          proposalId: "20261218-0912",
          projectRoomId: "room_tedcub",
          runStatus: "awaiting_final_review",
          stageSubRoomId: "room_sub_fe_2f32",
          role: "frontend",
          branch: "wf/wf_20261218_1200_2f32/frontend",
          path: "/home/martin/.tedcub/worktrees/tedcub/wf_20261218_1200_2f32/frontend",
          exists: true,
          registeredInGit: true,
          baseCommit: {
            hash: "111aaaa000000000000000000000000000000000",
            shortHash: "111aaaa",
            subject: "chore: older base",
            committedAt: "2026-12-18T06:00:00.000Z",
          },
          headCommit: {
            hash: "bbb3333000000000000000000000000000000000",
            shortHash: "bbb3333",
            subject: "feat: ui guard",
            committedAt: "2026-12-18T07:20:00.000Z",
          },
          aheadCount: 3,
          behindMainCount: 2,
          dirtyCount: 0,
          changedFiles: [
            { path: "packages/web-chat/src/api.ts", status: "M", additions: 15, deletions: 3 },
          ],
          overlappingFiles: [],
          healthState: "awaiting_merge",
          runCreatedAt: "2026-12-18T04:00:00.000Z",
          runUpdatedAt: "2026-12-18T07:20:00.000Z",
          finalizedAt: null,
        },
      ],
      orphans: [
        {
          kind: "empty_residual_dir",
          path: "/home/martin/.tedcub/worktrees/tedcub/wf_old_empty",
          branch: null,
        },
      ],
      warnings: [],
    },
    {
      projectRoot: "/home/martin/AI/EnzymeAgent",
      projectSlug: "enzymeagent",
      mainRepo: {
        branch: "main",
        headCommit: {
          hash: "ccc4444000000000000000000000000000000000",
          shortHash: "ccc4444",
          subject: "feat: enzyme main",
          committedAt: "2026-12-18T07:00:00.000Z",
        },
        mainDirtyCount: null,
      },
      trunkCommits: [],
      items: [
        {
          runId: "wf_20261217_0900_9b68",
          displayTitle: "历史缺目录样本",
          projectRoomId: "room_enzyme",
          runStatus: "done",
          stageSubRoomId: null,
          role: "backend",
          branch: "wf/wf_20261217_0900_9b68/backend",
          path: "/home/martin/.tedcub/worktrees/enzymeagent/wf_20261217_0900_9b68/backend",
          exists: false,
          registeredInGit: false,
          baseCommit: null,
          headCommit: null,
          aheadCount: null,
          behindMainCount: null,
          dirtyCount: null,
          changedFiles: [],
          overlappingFiles: [],
          healthState: "missing_dir",
          runCreatedAt: "2026-12-17T01:00:00.000Z",
          runUpdatedAt: "2026-12-17T02:00:00.000Z",
          finalizedAt: "2026-12-17T02:00:00.000Z",
        },
      ],
      orphans: [],
      warnings: ["主仓状态探测受限"],
    },
  ];
}

test("computeWorktreeTopologyLayout computes deterministic non-overlapping coordinates, merge arrows, and unknown base fallback", () => {
  const projects = makeSampleProjects();
  const layout1 = computeWorktreeTopologyLayout(projects[0]);
  const layout2 = computeWorktreeTopologyLayout(projects[0]);

  assert.deepEqual(layout1, layout2, "layout must be deterministic across repeated computations");
  assert.equal(layout1.nodes.length, 2);

  const awaitingNode = layout1.nodes.find((n) => n.item.healthState === "awaiting_merge");
  const runningNode = layout1.nodes.find((n) => n.item.healthState === "running");
  assert.ok(awaitingNode?.mergeArrowPath, "awaiting_merge node must generate a dashed return arrow path");
  assert.equal(runningNode?.mergeArrowPath, null, "running node must not generate a merge arrow");
  assert.equal(runningNode?.x, layout1.backendX);
  assert.equal(awaitingNode?.x, layout1.frontendX);

  // Two backend worktrees sharing the exact same baseCommit must stack vertically without colliding
  const stackedProject: WorktreeProjectSnapshot = {
    ...projects[0],
    items: [
      projects[0].items[0],
      {
        ...projects[0].items[0],
        runId: "wf_20261218_1605_5555",
        displayTitle: "同基线第二后端节点",
      },
    ],
  };
  const stackedLayout = computeWorktreeTopologyLayout(stackedProject);
  assert.equal(stackedLayout.nodes.length, 2);
  assert.ok(
    stackedLayout.nodes[1].y >= stackedLayout.nodes[0].y + stackedLayout.nodeHeight,
    "stacked nodes on same lane & baseCommit must not overlap vertically",
  );

  // Unknown baseCommit fallback renders cleanly without crashing
  const enzymeLayout = computeWorktreeTopologyLayout(projects[1]);
  assert.equal(enzymeLayout.nodes.length, 1);
  assert.ok(enzymeLayout.trunkSlots.some((s) => s.isUnknown));

  // Summary counts and filter modes
  const summary = computeWorktreeSummaryCounts(projects);
  assert.deepEqual(summary, {
    totalItems: 3,
    running: 1,
    awaitingMerge: 1,
    mergedCleanable: 0,
    conflictWarnings: 1,
    orphans: 1,
  });
  assert.equal(filterWorktreeProjects(projects, "overlap").length, 1);
  assert.equal(filterWorktreeProjects(projects, "overlap")[0].items.length, 1);
  assert.equal(filterWorktreeProjects(projects, "orphans").length, 1);
  assert.equal(filterWorktreeProjects(projects, "orphans")[0].orphans.length, 1);
  assert.equal(
    buildWorktreeNodeKey("/home/martin/tedcub", "wf_1", "backend"),
    "/home/martin/tedcub::wf_1::backend",
  );
});

test("WorkflowOverviewStage lazy-loads Worktree topology on tab switch, links node drawer/Diff, and enforces cleanup confirmation for run & orphan", async () => {
  await withMiniDom(async (_doc, container) => {
    const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
    const openedSubRooms: string[] = [];
    const openedProjectRooms: string[] = [];
    const notices: string[] = [];
    const origFetch = globalThis.fetch;

    let failFirstWorktrees = false;
    const overviewPayload: WorktreeOverviewResponse = {
      generatedAt: "2026-12-18T08:10:00.000Z",
      projects: makeSampleProjects(),
    };

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || "GET").toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ method, url, body });

      if (url === "/api/workflows/worktrees" && method === "GET") {
        if (failFirstWorktrees) {
          failFirstWorktrees = false;
          return new Response(
            JSON.stringify({ ok: false, code: "GIT_TIMEOUT", message: "git probe timeout" }),
            { status: 504, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify(overviewPayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (
        url ===
          "/api/workflows/runs/wf_20261218_1553_348d/worktrees/backend/diff?file=packages%2Fshared%2Fcontract.ts" &&
        method === "GET"
      ) {
        return new Response(
          JSON.stringify({
            runId: "wf_20261218_1553_348d",
            role: "backend",
            file: "packages/shared/contract.ts",
            diff: "@@ -1 +1,2 @@\n-export const a = 1;\n+export const a = 2;",
            truncated: false,
            binary: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "/api/workflows/runs/wf_20261218_1200_2f32/finalize" && method === "POST") {
        if (!body?.force) {
          return new Response(
            JSON.stringify({
              ok: false,
              requiresConfirmation: true,
              code: "CONFIRMATION_REQUIRED",
              confirmationId: "drawer-first",
              warnings: ["存在未合并提交"],
              message: "需要二次确认",
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ ok: true, message: "已清理 2f32 worktree" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "/api/workflows/worktrees/cleanup-orphan" && method === "POST") {
        if (!body?.force) {
          return new Response(
            JSON.stringify({
              ok: false,
              code: "CONFIRMATION_REQUIRED",
              requiresConfirmation: true,
              confirmationId: "orphan-first",
              warnings: ["残留目录有未提交改动"],
              message: "请二次确认清理孤儿",
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            removedPath: body.targetPath,
            kind: "empty_residual_dir",
            warnings: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(JSON.stringify({ error: `Unexpected ${method} ${url}` }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const rooms: VirtualRoom[] = [
      {
        id: "room_tedcub",
        name: "tedcub · 项目 bot",
        mode: "group",
        members: [],
        createdAt: "2026-12-18T00:00:00.000Z",
        updatedAt: "2026-12-18T08:00:00.000Z",
      } as unknown as VirtualRoom,
    ];

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);
      failFirstWorktrees = true;

      const sampleRun = makeSampleRun();
      const unrelatedRun = { ...sampleRun, runId: "wf_unrelated" };
      const renderRuns = (runs: WorkflowRunState[]) =>
        root!.render(
          <WorkflowOverviewStage
            workflowRuns={runs}
            liveStageByKey={{}}
            rooms={rooms}
            onRefreshRuns={async () => {}}
            onNotice={(msg) => notices.push(msg)}
            onOpenProjectRoom={(id) => openedProjectRooms.push(id)}
            onOpenStageSubRoom={(id) => openedSubRooms.push(id)}
          />,
        );

      // 1. Initial mount on list view MUST NOT call /api/workflows/worktrees
      await act(async () => {
        renderRuns([sampleRun, unrelatedRun]);
      });

      assert.equal(calls.length, 0, "list view initial mount must not probe global worktrees");
      assert.equal(findByTestId(container, "overview-worktrees-badge")?.textContent, "--");
      assert.ok(container.textContent.includes("工作流语义命名与拓扑可视化"));

      // 2. Switch to Worktree topology -> hits 504 timeout -> shows Retry -> Retry succeeds
      const worktreeTab = findByTestId(container, "overview-tab-worktrees");
      assert.ok(worktreeTab);
      await act(async () => {
        worktreeTab.click();
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "/api/workflows/worktrees");
      assert.ok(container.textContent.includes("Git 读取超时"));

      const retryBtn = findButtonsByText(container, "重试")[0];
      assert.ok(retryBtn);
      await act(async () => {
        retryBtn.click();
      });
      assert.equal(calls.length, 2);
      assert.ok(findByTestId(container, "worktree-topology-svg-tedcub"));
      assert.ok(findByTestId(container, "worktree-topology-svg-enzymeagent"));
      assert.ok(findByTestId(container, "worktree-merge-arrow-wf_20261218_1200_2f32-frontend"));
      assert.ok(container.textContent.includes("主仓未提交: 未知"));
      assert.equal(findByTestId(container, "overview-worktrees-badge")?.textContent, "1/1");

      // 3. Click running backend node -> opens detail drawer, pins overlapping file, fetches Diff, navigates to sub-room & project room
      const backendNode = findByTestId(container, "worktree-node-wf_20261218_1553_348d-backend");
      assert.ok(backendNode);
      await act(async () => {
        backendNode.click();
      });
      const drawer = findByTestId(container, "worktree-node-drawer");
      assert.ok(drawer);
      assert.equal(drawer.ownerDocument.activeElement, drawer);
      assert.equal(drawer.scrolledIntoView, true);
      assert.ok(drawer.textContent.includes("重叠预警 1 个"));

      const subRoomBtn = findButtonsByText(drawer, "进子房")[0];
      const projectRoomBtn = findButtonsByText(drawer, "进母房")[0];
      await act(async () => {
        subRoomBtn.click();
        projectRoomBtn.click();
      });
      assert.deepEqual(openedSubRooms, ["room_sub_be_348d"]);
      assert.deepEqual(openedProjectRooms, ["room_tedcub"]);

      // Click pinned overlapping file -> renders read-only diff
      const overlapFileBtn = findButtonsByText(drawer, "packages/shared/contract.ts")[0];
      assert.ok(overlapFileBtn);
      await act(async () => {
        overlapFileBtn.click();
      });
      assert.ok(drawer.textContent.includes("+export const a = 2;"));
      const callsBeforeSse = calls.length;
      await act(async () => {
        renderRuns([sampleRun, { ...unrelatedRun, status: "paused" }]);
      });
      assert.equal(calls.length, callsBeforeSse);
      assert.equal(findByTestId(container, "worktree-node-drawer"), drawer);
      assert.ok(drawer.textContent.includes("+export const a = 2;"));
      assert.ok(container.textContent.includes("待刷新"));
      const closeDrawer = findButtonsByText(drawer, "").find(
        (button) => button.getAttribute("aria-label") === "关闭节点详情",
      );
      assert.ok(closeDrawer);
      await act(async () => closeDrawer.click());
      assert.equal(findByTestId(container, "worktree-node-drawer"), undefined);
      assert.equal(backendNode.ownerDocument.activeElement, backendNode);

      // 4. Select awaiting_merge node (2f32) -> trigger safe cleanup -> 409 confirmation -> force confirm
      const mergeNode = findByTestId(container, "worktree-node-wf_20261218_1200_2f32-frontend");
      assert.ok(mergeNode);
      await act(async () => {
        mergeNode.click();
      });
      const drawer2 = findByTestId(container, "worktree-node-drawer")!;
      const drawerCleanBtn = findButtonsByText(drawer2, "安全清理本工作流全部 WT")[0];
      assert.ok(drawerCleanBtn && !drawerCleanBtn.disabled);
      await act(async () => {
        drawerCleanBtn.click();
      });
      assert.ok(findByTestId(drawer2, "drawer-cleanup-confirm"));
      const forceRunCleanBtn = findButtonsByText(drawer2, "我已确认，强制清理 worktree")[0];
      await act(async () => {
        forceRunCleanBtn.click();
      });
      const finalizeReq = calls.filter((c) => c.url.includes("/finalize"));
      assert.equal(finalizeReq.length, 2);
      assert.deepEqual(finalizeReq[0].body, { action: "cleanup_worktrees", force: false });
      assert.deepEqual(finalizeReq[1].body, { action: "cleanup_worktrees", force: true, confirmationId: "drawer-first" });

      // 5. Expand orphan strip -> safe clean -> 409 confirmation -> force clean with exact projectRoot + targetPath
      const orphanStrip = findByTestId(container, "worktree-orphans-tedcub");
      assert.ok(orphanStrip);
      await act(async () => {
        findButtonsByText(orphanStrip, "孤儿残留 (1)")[0].click();
      });
      await act(async () => {
        findButtonsByText(orphanStrip, "安全清理")[0].click();
      });
      assert.ok(findByTestId(orphanStrip, "orphan-cleanup-confirm"));
      await act(async () => {
        const confirm = findButtonsByText(orphanStrip, "确认强制清理此孤儿")[0];
        confirm.click();
        confirm.click();
      });
      const orphanCalls = calls.filter((c) => c.url === "/api/workflows/worktrees/cleanup-orphan");
      assert.equal(orphanCalls.length, 2);
      assert.deepEqual(orphanCalls[0].body, {
        projectRoot: "/home/martin/tedcub",
        targetPath: "/home/martin/.tedcub/worktrees/tedcub/wf_old_empty",
        force: false,
      });
      assert.deepEqual(orphanCalls[1].body, {
        projectRoot: "/home/martin/tedcub",
        targetPath: "/home/martin/.tedcub/worktrees/tedcub/wf_old_empty",
        force: true,
        confirmationId: "orphan-first",
      });
      assert.ok(notices.some((n) => n.includes("已安全清理孤儿残留")));
    } finally {
      globalThis.fetch = origFetch;
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
    }
  });
});

function makeCommitInfo(shortHash: string, subject: string): WorktreeCommitInfo {
  return {
    hash: `${shortHash}${"0".repeat(Math.max(0, 40 - shortHash.length))}`,
    shortHash,
    subject,
    committedAt: "2026-12-18T07:00:00.000Z",
  };
}

test("rework regression: double 409 confirmation update + TARGET_CHANGED on orphan and drawer cleanup", async () => {
  await withMiniDom(async (_doc, container) => {
    const origFetch = globalThis.fetch;
    let worktreeFetchCount = 0;
    let refreshRunsCount = 0;
    let orphanAttempt = 0;
    let drawerAttempt = 0;
    const orphanBodies: Array<Record<string, unknown>> = [];
    const finalizeBodies: Array<Record<string, unknown>> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method || "GET").toUpperCase();

      if (url === "/api/workflows/worktrees" && method === "GET") {
        worktreeFetchCount += 1;
        return new Response(
          JSON.stringify({
            generatedAt: `2026-12-18T08:05:0${worktreeFetchCount}.000Z`,
            projects: [makeSampleProjects()[0]],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "/api/workflows/worktrees/cleanup-orphan" && method === "POST") {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        assert.deepEqual(Object.keys(body).sort(), orphanAttempt === 0
          ? ["force", "projectRoot", "targetPath"] : ["confirmationId", "force", "projectRoot", "targetPath"]);
        assert.equal(body.confirmationId, [undefined, "orphan-a", "orphan-b"][orphanAttempt]);
        orphanBodies.push(body);
        orphanAttempt += 1;
        if (orphanAttempt === 1) {
          assert.equal(body.force, false);
          return new Response(
            JSON.stringify({
              ok: false,
              code: "CONFIRMATION_REQUIRED",
              requiresConfirmation: true,
              confirmationId: "orphan-a",
              warnings: ["孤儿分支存在 1 个未合入提交"],
              message: "请确认未合入提交",
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          );
        }
        if (orphanAttempt === 2) {
          assert.equal(body.force, true);
          return new Response(
            JSON.stringify({
              ok: false,
              code: "CONFIRMATION_REQUIRED",
              requiresConfirmation: true,
              confirmationId: "orphan-b",
              warnings: ["孤儿分支存在 1 个未合入提交", "新增 2 个未提交文件：src/new.ts"],
              message: "风险已变化，请重新确认",
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          );
        }
        assert.equal(body.force, true);
        return new Response(
          JSON.stringify({
            ok: false,
            code: "TARGET_CHANGED",
            message: "孤儿目录状态已变化，无法按原确认清理",
          }),
          { status: 409, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "/api/workflows/runs/wf_20261218_1200_2f32/finalize" && method === "POST") {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        assert.deepEqual(Object.keys(body).sort(), drawerAttempt === 0
          ? ["action", "force"] : ["action", "confirmationId", "force"]);
        assert.equal(body.confirmationId, [undefined, "drawer-a", "drawer-b"][drawerAttempt]);
        assert.equal(body.action, "cleanup_worktrees");
        finalizeBodies.push(body);
        drawerAttempt += 1;
        if (drawerAttempt === 1) {
          assert.equal(body.force, false);
          return new Response(
            JSON.stringify({
              ok: false,
              code: "CONFIRMATION_REQUIRED",
              requiresConfirmation: true,
              confirmationId: "drawer-a",
              warnings: ["前端 worktree 存在未合入提交"],
              message: "首次安全拦截",
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          );
        }
        if (drawerAttempt === 2) {
          assert.equal(body.force, true);
          return new Response(
            JSON.stringify({
              ok: false,
              code: "CONFIRMATION_REQUIRED",
              requiresConfirmation: true,
              confirmationId: "drawer-b",
              warnings: ["前端 worktree 存在未合入提交", "后端新增未提交改动 server.ts"],
              message: "新增风险需重新确认",
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          );
        }
        assert.equal(body.force, true);
        return new Response(
          JSON.stringify({
            ok: false,
            code: "TARGET_CHANGED",
            message: "工作流 worktree 目标已变更",
          }),
          { status: 409, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(JSON.stringify({ error: `Unexpected ${method} ${url}` }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const rooms: VirtualRoom[] = [
      {
        id: "room_tedcub",
        name: "tedcub · 项目 bot",
        mode: "group",
        members: [],
        createdAt: "2026-12-18T00:00:00.000Z",
        updatedAt: "2026-12-18T08:00:00.000Z",
      } as unknown as VirtualRoom,
    ];

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          <WorkflowOverviewStage
            workflowRuns={[makeSampleRun()]}
            liveStageByKey={{}}
            rooms={rooms}
            onRefreshRuns={async () => {
              refreshRunsCount += 1;
            }}
            onOpenProjectRoom={() => {}}
            onOpenStageSubRoom={() => {}}
          />,
        );
      });

      await act(async () => {
        findByTestId(container, "overview-tab-worktrees")!.click();
      });
      assert.equal(worktreeFetchCount, 1);

      // --- Orphan entry: 1st 409 -> 2nd 409 (force=true returns new warnings) -> TARGET_CHANGED clears confirm & refreshes ---
      const orphanStrip = findByTestId(container, "worktree-orphans-tedcub")!;
      await act(async () => {
        findButtonsByText(orphanStrip, "孤儿残留 (1)")[0].click();
      });
      await act(async () => {
        findButtonsByText(orphanStrip, "安全清理")[0].click();
      });
      const firstOrphanConfirm = findByTestId(orphanStrip, "orphan-cleanup-confirm");
      assert.ok(firstOrphanConfirm);
      assert.ok(firstOrphanConfirm.textContent.includes("孤儿分支存在 1 个未合入提交"));
      assert.ok(!firstOrphanConfirm.textContent.includes("src/new.ts"));

      // Submit force=true -> backend returns 2nd 409 with NEW risk warning
      await act(async () => {
        findButtonsByText(orphanStrip, "确认强制清理此孤儿")[0].click();
      });
      const secondOrphanConfirm = findByTestId(orphanStrip, "orphan-cleanup-confirm");
      assert.ok(secondOrphanConfirm, "2nd 409 on force=true must re-open confirmation with new warnings");
      assert.ok(secondOrphanConfirm.textContent.includes("新增 2 个未提交文件：src/new.ts"));

      // Submit force=true again -> backend returns TARGET_CHANGED -> confirm cleared & topology refreshed
      await act(async () => {
        findButtonsByText(orphanStrip, "确认强制清理此孤儿")[0].click();
      });
      assert.equal(findByTestId(orphanStrip, "orphan-cleanup-confirm"), undefined, "TARGET_CHANGED must revoke confirmation");
      assert.ok(orphanStrip.textContent.includes("原确认已失效"));
      assert.equal(orphanBodies.length, 3);
      assert.equal(worktreeFetchCount, 2, "TARGET_CHANGED on orphan must refresh topology");
      assert.equal(refreshRunsCount, 1);

      // --- Drawer dual-end cleanup entry: 1st 409 -> 2nd 409 (force=true returns new warnings) -> TARGET_CHANGED clears confirm & refreshes ---
      await act(async () => {
        findByTestId(container, "worktree-node-wf_20261218_1200_2f32-frontend")!.click();
      });
      const drawer = findByTestId(container, "worktree-node-drawer")!;
      await act(async () => {
        findButtonsByText(drawer, "安全清理本工作流全部 WT")[0].click();
      });
      const firstDrawerConfirm = findByTestId(drawer, "drawer-cleanup-confirm");
      assert.ok(firstDrawerConfirm);
      assert.ok(firstDrawerConfirm.textContent.includes("前端 worktree 存在未合入提交"));
      assert.ok(!firstDrawerConfirm.textContent.includes("server.ts"));

      await act(async () => {
        const confirm = findButtonsByText(drawer, "我已确认，强制清理 worktree")[0];
        confirm.click();
        confirm.click();
      });
      const secondDrawerConfirm = findByTestId(drawer, "drawer-cleanup-confirm");
      assert.ok(secondDrawerConfirm, "2nd 409 on force=true must replace drawer confirmation warnings");
      assert.ok(secondDrawerConfirm.textContent.includes("后端新增未提交改动 server.ts"));

      await act(async () => {
        findButtonsByText(drawer, "我已确认，强制清理 worktree")[0].click();
      });
      assert.equal(findByTestId(drawer, "drawer-cleanup-confirm"), undefined, "TARGET_CHANGED must clear drawer confirmation");
      assert.ok(drawer.textContent.includes("原确认已失效"));
      assert.equal(finalizeBodies.length, 3);
      assert.equal(worktreeFetchCount, 3, "TARGET_CHANGED on drawer cleanup must refresh topology");
      assert.equal(refreshRunsCount, 2);
    } finally {
      globalThis.fetch = origFetch;
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
    }
  });
});

test("rework regression: probe failure (dirtyCount=null) and missing_dir show unknown/missing instead of 0 files & empty", async () => {
  await withMiniDom(async (_doc, container) => {
    const origFetch = globalThis.fetch;
    let probeCalls = 0;

    const brokenProject: WorktreeProjectSnapshot = {
      projectRoot: "/home/martin/tedcub",
      projectSlug: "tedcub",
      mainRepo: {
        branch: "main",
        headCommit: makeCommitInfo("f9eee62", "feat: main"),
        mainDirtyCount: 0,
      },
      trunkCommits: [{ ...makeCommitInfo("f9eee62", "feat: main"), behindMainCount: 0 }],
      warnings: ["backend 基线提交无效，无法计算差异清单"],
      orphans: [],
      items: [
        {
          runId: "wf_20261218_1553_348d",
          displayTitle: "损坏基线测试",
          projectRoomId: "room_tedcub",
          runStatus: "running",
          stageSubRoomId: "room_sub_be",
          role: "backend",
          branch: "wf/348d/backend",
          path: "/home/martin/.tedcub/worktrees/tedcub/348d/backend",
          exists: true,
          registeredInGit: true,
          baseCommit: null,
          headCommit: null,
          aheadCount: null,
          behindMainCount: null,
          dirtyCount: null,
          changedFiles: [],
          overlappingFiles: [],
          healthState: "running",
          runCreatedAt: "2026-12-18T07:55:00.000Z",
          runUpdatedAt: "2026-12-18T08:00:00.000Z",
          finalizedAt: null,
        },
        {
          runId: "wf_20261218_1553_348d",
          displayTitle: "缺目录测试",
          projectRoomId: "room_tedcub",
          runStatus: "done",
          stageSubRoomId: null,
          role: "frontend",
          branch: "wf/348d/frontend",
          path: "/home/martin/.tedcub/worktrees/tedcub/348d/frontend",
          exists: false,
          registeredInGit: false,
          baseCommit: null,
          headCommit: null,
          aheadCount: null,
          behindMainCount: null,
          dirtyCount: null,
          changedFiles: [],
          overlappingFiles: [],
          healthState: "missing_dir",
          runCreatedAt: "2026-12-18T07:55:00.000Z",
          runUpdatedAt: "2026-12-18T08:00:00.000Z",
          finalizedAt: "2026-12-18T08:00:00.000Z",
        },
      ],
    };

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method || "GET").toUpperCase();
      if (url === "/api/workflows/worktrees" && method === "GET") {
        probeCalls += 1;
        return new Response(
          JSON.stringify({
            generatedAt: `2026-12-18T08:10:0${probeCalls}.000Z`,
            projects: [brokenProject],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: `Unexpected ${method} ${url}` }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const rooms: VirtualRoom[] = [
      {
        id: "room_tedcub",
        name: "tedcub · 项目 bot",
        mode: "group",
        members: [],
        createdAt: "2026-12-18T00:00:00.000Z",
        updatedAt: "2026-12-18T08:00:00.000Z",
      } as unknown as VirtualRoom,
    ];

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          <WorkflowOverviewStage
            workflowRuns={[makeSampleRun()]}
            liveStageByKey={{}}
            rooms={rooms}
            onRefreshRuns={async () => {}}
            onOpenProjectRoom={() => {}}
            onOpenStageSubRoom={() => {}}
          />,
        );
      });

      await act(async () => {
        findByTestId(container, "overview-tab-worktrees")!.click();
      });
      assert.equal(probeCalls, 1);

      // SVG nodes must show 文件未知 and 目录缺失, NEVER 0文件
      const beNode = findByTestId(container, "worktree-node-wf_20261218_1553_348d-backend")!;
      assert.ok(beNode.textContent.includes("文件未知"));
      assert.ok(!beNode.textContent.includes("0文件"));
      const feNode = findByTestId(container, "worktree-node-wf_20261218_1553_348d-frontend")!;
      assert.ok(feNode.textContent.includes("目录缺失"));
      assert.ok(!feNode.textContent.includes("0文件"));

      // Open unknown backend drawer -> must NOT render "当前相对基线无文件改动。" or "0 文件" or "+0/-0", and Retry button must re-probe
      await act(async () => {
        beNode.click();
      });
      const drawer = findByTestId(container, "worktree-node-drawer")!;
      assert.ok(drawer.textContent.includes("文件: 未知"));
      assert.ok(drawer.textContent.includes("改动文件清单 (未知)"));
      assert.ok(findByTestId(drawer, "worktree-files-unknown-backend"));
      assert.ok(!drawer.textContent.includes("当前相对基线无文件改动。"));
      assert.ok(!drawer.textContent.includes("+0/-0"));

      const retryBtn = findButtonsByText(drawer, "重试")[0];
      assert.ok(retryBtn);
      await act(async () => {
        retryBtn.click();
      });
      assert.equal(probeCalls, 2, "Retry button in unknown file list must trigger topology re-probe");

      // Open missing_dir frontend drawer -> renders missing state, NOT empty
      await act(async () => {
        feNode.click();
      });
      const drawerFe = findByTestId(container, "worktree-node-drawer")!;
      assert.ok(drawerFe.textContent.includes("文件: 目录缺失"));
      assert.ok(findByTestId(drawerFe, "worktree-files-missing-frontend"));
      assert.ok(!drawerFe.textContent.includes("当前相对基线无文件改动。"));
    } finally {
      globalThis.fetch = origFetch;
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
    }
  });
});

test("rework regression: cross-entry snapshot invalidation on cleanup and diff reload on manual refresh", async () => {
  await withMiniDom(async (_doc, container) => {
    const origFetch = globalThis.fetch;
    let worktreeOverviewCalls = 0;
    let runWorktreesCalls = 0;
    let diffCalls = 0;
    let diffVersion = 1;
    let cleaned = false;

    const makeRun = (isCleaned: boolean): WorkflowRunState => {
      const base = makeSampleRun();
      return {
        ...base,
        status: "done",
        worktrees: {
          backend: {
            branch: "wf/348d/backend",
            path: "/home/martin/.tedcub/worktrees/tedcub/348d/backend",
            baseCommit: "f9eee62000000000000000000000000000000000",
            status: isCleaned ? "cleaned" : "active",
          },
          frontend: {
            branch: "wf/348d/frontend",
            path: "/home/martin/.tedcub/worktrees/tedcub/348d/frontend",
            baseCommit: "f9eee62000000000000000000000000000000000",
            status: isCleaned ? "cleaned" : "active",
          },
        },
      };
    };

    const makeBackendItem = (): WorktreeItem => ({
      runId: "wf_20261218_1553_348d",
      displayTitle: "工作流语义命名与拓扑可视化",
      projectRoomId: "room_tedcub",
      runStatus: "done",
      stageSubRoomId: "room_sub_be_348d",
      role: "backend",
      branch: "wf/348d/backend",
      path: "/home/martin/.tedcub/worktrees/tedcub/348d/backend",
      exists: true,
      registeredInGit: true,
      baseCommit: makeCommitInfo("f9eee62", "feat: base"),
      headCommit: makeCommitInfo("abc1234", "feat: update"),
      aheadCount: 1,
      behindMainCount: 0,
      dirtyCount: 1,
      changedFiles: [
        { path: "packages/shared/contract.ts", status: "M", additions: 5, deletions: 1 },
      ],
      overlappingFiles: [],
      healthState: "awaiting_merge",
      runCreatedAt: "2026-12-18T07:55:00.000Z",
      runUpdatedAt: "2026-12-18T08:00:00.000Z",
      finalizedAt: "2026-12-18T08:00:00.000Z",
    });

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method || "GET").toUpperCase();

      if (url === "/api/workflows/worktrees" && method === "GET") {
        worktreeOverviewCalls += 1;
        return new Response(
          JSON.stringify({
            generatedAt: "2026-12-18T08:00:00.000Z", // Same timestamp on purpose to prove version token doesn't rely on clock tick
            projects: [
              {
                projectRoot: "/home/martin/tedcub",
                projectSlug: "tedcub",
                mainRepo: {
                  branch: "main",
                  headCommit: makeCommitInfo("f9eee62", "feat: base"),
                  mainDirtyCount: 0,
                },
                trunkCommits: [{ ...makeCommitInfo("f9eee62", "feat: base"), behindMainCount: 0 }],
                items: cleaned ? [] : [makeBackendItem()],
                orphans: [],
                warnings: [],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "/api/workflows/runs/wf_20261218_1553_348d/worktrees" && method === "GET") {
        runWorktreesCalls += 1;
        return new Response(
          JSON.stringify({
            generatedAt: "2026-12-18T08:00:00.000Z",
            runId: "wf_20261218_1553_348d",
            projectRoot: "/home/martin/tedcub",
            items: cleaned ? [] : [makeBackendItem()],
            warnings: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (
        url ===
          "/api/workflows/runs/wf_20261218_1553_348d/worktrees/backend/diff?file=packages%2Fshared%2Fcontract.ts" &&
        method === "GET"
      ) {
        diffCalls += 1;
        return new Response(
          JSON.stringify({
            runId: "wf_20261218_1553_348d",
            role: "backend",
            file: "packages/shared/contract.ts",
            diff: `@@ -1 +1 @@\n-old\n+diff_version_${diffVersion}`,
            truncated: false,
            binary: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "/api/workflows/runs/wf_20261218_1553_348d/finalize" && method === "POST") {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        assert.equal(body.action, "cleanup_worktrees");
        cleaned = true;
        return new Response(
          JSON.stringify({ ok: true, message: "已清理全部 worktree" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(JSON.stringify({ error: `Unexpected ${method} ${url}` }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const rooms: VirtualRoom[] = [
      {
        id: "room_tedcub",
        name: "tedcub · 项目 bot",
        mode: "group",
        members: [],
        createdAt: "2026-12-18T00:00:00.000Z",
        updatedAt: "2026-12-18T08:00:00.000Z",
      } as unknown as VirtualRoom,
    ];

    const Harness: React.FC = () => {
      const [runs, setRuns] = React.useState<WorkflowRunState[]>(() => [makeRun(false)]);
      return (
        <WorkflowOverviewStage
          workflowRuns={runs}
          liveStageByKey={{}}
          rooms={rooms}
          onRefreshRuns={async () => {
            setRuns([makeRun(cleaned)]);
          }}
          onOpenProjectRoom={() => {}}
          onOpenStageSubRoom={() => {}}
        />
      );
    };

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(<Harness />);
      });

      // 1. Open topology first, select node, open same-named file Diff -> version 1
      await act(async () => {
        findByTestId(container, "overview-tab-worktrees")!.click();
      });
      assert.equal(worktreeOverviewCalls, 1);
      await act(async () => {
        findByTestId(container, "worktree-node-wf_20261218_1553_348d-backend")!.click();
      });
      const drawer = findByTestId(container, "worktree-node-drawer")!;
      await act(async () => {
        findButtonsByText(drawer, "packages/shared/contract.ts")[0].click();
      });
      assert.ok(drawer.textContent.includes("+diff_version_1"));
      assert.equal(diffCalls, 1);

      // 2. Modify same-named file & click "重新体检" -> Diff MUST reload and show version 2
      diffVersion = 2;
      await act(async () => {
        findButtonsByText(container, "重新体检")[0].click();
      });
      assert.equal(worktreeOverviewCalls, 2);
      assert.equal(diffCalls, 2, "manual topology re-probe must reload open Diff for same-named file");
      assert.ok(findByTestId(container, "worktree-node-drawer")!.textContent.includes("+diff_version_2"));

      // 3. Switch to List view, expand run card, expand Entry B WorktreeStatusCard, open file Diff -> version 2
      await act(async () => {
        findByTestId(container, "overview-tab-list")!.click();
      });
      await act(async () => {
        findButtonsByText(container, "展开")[0].click();
      });
      await act(async () => {
        findByTestId(container, "worktree-status-toggle")!.click();
      });
      assert.equal(runWorktreesCalls, 1);
      await act(async () => {
        findByTestId(container, "worktree-files-toggle-backend")!.click();
      });
      await act(async () => {
        findButtonsByText(container, "packages/shared/contract.ts")[0].click();
      });
      assert.ok(container.textContent.includes("+diff_version_2"));

      // 4. Modify same-named file & click Entry B card's Refresh -> Diff MUST reload and show version 3
      diffVersion = 3;
      const statusCard = findByTestId(container, "worktree-status-card")!;
      await act(async () => {
        findButtonsByText(statusCard, "刷新")[0].click();
      });
      assert.equal(runWorktreesCalls, 2);
      assert.ok(statusCard.textContent.includes("+diff_version_3"));

      // 5. Clean worktrees from Entry B card -> Entry B card must invalidate & drop deleted node immediately
      await act(async () => {
        findButtonsByText(statusCard, "清理本工作流全部 WT")[0].click();
      });
      assert.ok(runWorktreesCalls >= 3, "Entry B card must re-probe after cleanup");
      assert.equal(findByTestId(container, "worktree-item-backend"), undefined, "deleted node must vanish from Entry B card");
      assert.ok(statusCard.textContent.includes("当前工作流没有活跃的独立 worktree"));

      // 6. Switch back to Topology tab -> MUST NOT reuse stale snapshot; must re-fetch and show 0 nodes
      const callsBeforeSwitch = worktreeOverviewCalls;
      await act(async () => {
        findByTestId(container, "overview-tab-worktrees")!.click();
      });
      assert.equal(
        worktreeOverviewCalls,
        callsBeforeSwitch + 1,
        "switching back to topology after list cleanup must re-fetch invalidated snapshot",
      );
      assert.equal(
        findByTestId(container, "worktree-node-wf_20261218_1553_348d-backend"),
        undefined,
        "deleted node must vanish from topology graph too",
      );
    } finally {
      globalThis.fetch = origFetch;
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
    }
  });
});

test("Module A: bulk empty-dir cleanup only cleans empty_residual_dir, guards double-click, surfaces collapsed 409 errors, and never bulk-cleans untracked_git_worktree", async () => {
  await withMiniDom(async (_doc, container) => {
    const origFetch = globalThis.fetch;
    const bulkCalls: Array<Record<string, unknown>> = [];
    const orphanCalls: Array<Record<string, unknown>> = [];
    const notices: string[] = [];
    let emptyDirsCleaned = false;
    let bulkMode: "busy" | "defer" = "busy";
    let resolveDeferredBulk: (() => void) | null = null;
    let refreshCount = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method || "GET").toUpperCase();

      if (url === "/api/workflows/worktrees/cleanup-empty-dirs" && method === "POST") {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        // Strict API mock: reject unknown keys or missing projectRoot
        assert.deepEqual(Object.keys(body).sort(), ["projectRoot"]);
        assert.equal(typeof body.projectRoot, "string");
        bulkCalls.push(body);

        if (bulkMode === "busy") {
          return new Response(
            JSON.stringify({
              ok: false,
              code: "WORKTREE_BUSY",
              message: "当前项目已有清理或长任务正在进行",
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          );
        }

        await new Promise<void>((resolve) => {
          resolveDeferredBulk = resolve;
        });
        emptyDirsCleaned = true;
        return new Response(
          JSON.stringify({
            ok: true,
            removedCount: 2,
            removedPaths: [
              "/home/martin/.tedcub/worktrees/tedcub/wf_empty_a",
              "/home/martin/.tedcub/worktrees/tedcub/wf_empty_b",
            ],
            skippedCount: 0,
            warnings: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "/api/workflows/worktrees/cleanup-orphan" && method === "POST") {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        orphanCalls.push(body);
        return new Response(JSON.stringify({ ok: true, removedPath: body.targetPath, kind: "untracked_git_worktree", warnings: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      return new Response(JSON.stringify({ error: `Unexpected ${method} ${url}` }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const buildProjects = (): WorktreeProjectSnapshot[] => [
      {
        projectRoot: "/home/martin/tedcub",
        projectSlug: "tedcub",
        mainRepo: {
          branch: "main",
          headCommit: makeCommitInfo("204e1a7", "feat: main"),
          mainDirtyCount: 0,
        },
        trunkCommits: [],
        items: [],
        orphans: [
          ...(emptyDirsCleaned
            ? []
            : [
                {
                  kind: "empty_residual_dir" as const,
                  path: "/home/martin/.tedcub/worktrees/tedcub/wf_empty_a",
                  branch: null,
                },
                {
                  kind: "empty_residual_dir" as const,
                  path: "/home/martin/.tedcub/worktrees/tedcub/wf_empty_b",
                  branch: null,
                },
              ]),
          {
            kind: "untracked_git_worktree" as const,
            path: "/home/martin/.tedcub/worktrees/tedcub/wf_untracked_git/backend",
            branch: "wf/untracked/backend",
          },
        ],
        warnings: [],
      },
      {
        projectRoot: "/home/martin/AI/EnzymeAgent",
        projectSlug: "enzymeagent",
        mainRepo: {
          branch: "main",
          headCommit: makeCommitInfo("abc1234", "feat: enzyme"),
          mainDirtyCount: 0,
        },
        trunkCommits: [],
        items: [],
        orphans: [
          {
            kind: "untracked_git_worktree" as const,
            path: "/home/martin/.tedcub/worktrees/enzymeagent/wf_untracked_only/backend",
            branch: "wf/untracked/only",
          },
        ],
        warnings: [],
      },
    ];

    const Harness: React.FC = () => {
      const [projects, setProjects] = React.useState<WorktreeProjectSnapshot[]>(() => buildProjects());
      return (
        <WorktreeTopologyWorkspace
          projects={projects}
          workflowRuns={[]}
          nowMs={Date.parse("2026-12-19T04:00:00.000Z")}
          generatedAt="2026-12-19T04:00:00.000Z"
          loading={false}
          error={null}
          isZh
          onRetry={async () => {
            setProjects(buildProjects());
          }}
          onAfterMutation={async () => {
            refreshCount += 1;
            setProjects(buildProjects());
          }}
          onOpenStageSubRoom={() => {}}
          onOpenProjectRoom={() => {}}
          onNotice={(msg) => notices.push(msg)}
        />
      );
    };

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(<Harness />);
      });

      // 1. Project with ONLY untracked_git_worktree must NOT render bulk empty-dir button
      assert.equal(
        findByTestId(container, "worktree-clean-empty-dirs-enzymeagent"),
        undefined,
        "untracked_git_worktree-only project must never show bulk cleanup button",
      );

      // 2. Mixed project button counts ONLY empty_residual_dir (2), NOT untracked_git_worktree
      const bulkBtn = findByTestId(container, "worktree-clean-empty-dirs-tedcub");
      assert.ok(bulkBtn);
      assert.ok(bulkBtn.textContent.includes("一键清理 2 个空壳目录"));

      // 3. Collapsed 409 WORKTREE_BUSY surfaces error alert immediately without requiring expand
      await act(async () => {
        bulkBtn.click();
      });
      assert.equal(bulkCalls.length, 1);
      assert.deepEqual(bulkCalls[0], { projectRoot: "/home/martin/tedcub" });
      assert.ok(
        findByTestId(container, "worktree-orphans-tedcub")!.textContent.includes(
          "当前项目已有清理或长任务正在进行",
        ),
        "409 WORKTREE_BUSY must be visible even while orphan strip is collapsed",
      );

      // 4. Double-click while in flight sends only 1 request; completing removes empty dirs and preserves untracked git worktree
      bulkMode = "defer";
      await act(async () => {
        const btn = findByTestId(container, "worktree-clean-empty-dirs-tedcub")!;
        btn.click();
        btn.click();
      });
      assert.equal(bulkCalls.length, 2, "double-click must be deduplicated while request is in flight");
      assert.ok(resolveDeferredBulk);

      await act(async () => {
        resolveDeferredBulk!();
      });

      assert.equal(orphanCalls.length, 0, "bulk cleanup must never invoke single-orphan cleanup");
      assert.ok(refreshCount >= 2);
      assert.ok(notices.some((n) => n.includes("已清理 2 个空壳残留目录")));
      // Bulk button disappears once empty dirs are zero, while untracked git orphan remains
      assert.equal(findByTestId(container, "worktree-clean-empty-dirs-tedcub"), undefined);
      const remainingStrip = findByTestId(container, "worktree-orphans-tedcub");
      assert.ok(remainingStrip);
      assert.ok(remainingStrip.textContent.includes("孤儿残留 (1)"));
    } finally {
      globalThis.fetch = origFetch;
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
    }
  });
});

test("Modules B & C: dual view, unified time filter, zero extra probes on timeline, neutral archive badges, and 5-stage review panel in both drawer & timeline", async () => {
  await withMiniDom(async (_doc, container) => {
    const origFetch = globalThis.fetch;
    let diffFetchCount = 0;
    let worktreeFetchCount = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method || "GET").toUpperCase();
      if (url.includes("/diff")) {
        diffFetchCount += 1;
      }
      if (url.startsWith("/api/workflows/worktrees")) {
        worktreeFetchCount += 1;
      }
      return new Response(JSON.stringify({ error: `Unexpected ${method} ${url}` }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const nowMs = Date.parse("2026-12-19T06:00:00.000Z"); // Beijing 2026-12-19 14:00:00 (Sat)
    const openedSubRooms: string[] = [];
    const openedProjectRooms: string[] = [];

    const makeStageState = (
      status: WorkflowStageRuntimeState["status"],
      activeSubRoomId: string | null,
      supersededSubRoomIds: string[] = [],
      excerpt: string | null = null,
    ): WorkflowStageRuntimeState => ({
      status,
      activeSubRoomId,
      supersededSubRoomIds,
      attempts: activeSubRoomId
        ? [
            {
              attempt: 1,
              subRoomId: activeSubRoomId,
              mode: "codex",
              model: "gpt-5.4",
              effort: "high",
              outcome: status === "running" ? "running" : "ok",
              error: null,
              startedAt: "2026-12-19T02:00:00.000Z",
              completedAt: status === "running" ? null : "2026-12-19T02:05:00.000Z",
            },
          ]
        : [],
      latestOutputExcerpt: excerpt,
    });

    const todayRun: WorkflowRunState = {
      schemaVersion: 1,
      runId: "wf_today_live",
      revision: 3,
      projectRoomId: "room_tedcub",
      projectSlug: "tedcub",
      projectRoot: "/home/martin/tedcub",
      profileName: "default",
      task: "今天活跃的 Worktree 时间线升级",
      title: "Worktree 时间线升级",
      proposalId: "20261219-1157",
      proposalTitle: "Worktree 时间线与五阶段回顾",
      options: {
        skipFrontend: false,
        skipBackend: false,
        useWorktree: true,
        baseRef: "main",
        maxRounds: 5,
        gateMode: "bot-auto",
      },
      status: "running",
      currentStage: "dev",
      currentRound: 1,
      autoRoundsUsed: 0,
      worktrees: {
        backend: {
          branch: "wf/wf_today_live/backend",
          path: "/home/martin/.tedcub/worktrees/tedcub/wf_today_live/backend",
          baseCommit: "204e1a7",
          status: "active",
        },
        frontend: {
          branch: "wf/wf_today_live/frontend",
          path: "/home/martin/.tedcub/worktrees/tedcub/wf_today_live/frontend",
          baseCommit: "204e1a7",
          status: "active",
        },
      },
      stages: {
        research: makeStageState("done", "sub_today_res", [], "调研完成：确认 A/B/C 三模块边界"),
        backend: makeStageState("done", "sub_today_be_2", ["sub_today_be_1"], "后端完成双空校验"),
        frontend: makeStageState("running", "sub_today_fe_1", [], "前端构建时间线与五阶段面板"),
        review: makeStageState("pending", null),
        summary: makeStageState("pending", null),
      },
      reviews: [
        {
          round: 1,
          subRoomId: "sub_today_rev_1",
          verdict: "CHANGES_REQUESTED",
          blockingCount: 99,
          noteCount: 1,
          contractCheck: "核对中",
          requiredChecks: ["npm run typecheck"],
          summary: "第 1 轮审阅发现 1 个 P0 与 1 个 P2",
          findings: [
            {
              severity: "P0",
              owner: "backend",
              location: "workflow-worktree-health.ts:300",
              problem: "注册表失败分支未隔离",
              suggestion: "补齐标志位",
            },
            {
              severity: "P2",
              owner: "frontend",
              location: "WorktreeTimelineView.tsx:100",
              problem: "文案优化",
              suggestion: "统一术语",
            },
          ],
          recordedAt: "2026-12-19T03:00:00.000Z",
        },
      ],
      activeGate: null,
      gateDecisions: [],
      finalReview: {
        summarySubRoomId: null,
        summaryExcerpt: null,
        overlappingFiles: [],
        finalizedBy: null,
        finalizedAt: null,
      },
      createdAt: "2026-12-19T01:30:00.000Z", // Beijing 2026-12-19 09:30 (Today)
      updatedAt: "2026-12-19T05:30:00.000Z",
    };

    const novArchivedRun = {
      ...todayRun,
      runId: "wf_nov_archived",
      title: "上月已归档实验功能",
      proposalId: "20261115-0800",
      proposalTitle: "十一月归档提案",
      status: "done" as const,
      currentStage: null,
      worktrees: {
        backend: {
          branch: "wf/wf_nov_archived/backend",
          path: "/home/martin/.tedcub/worktrees/tedcub/wf_nov_archived/backend",
          baseCommit: "111aaaa",
          status: "cleaned" as const,
          cleanedAt: "2026-11-16T08:00:00.000Z",
          archiveSummary: {
            headCommit: makeCommitInfo("999ffff", "feat: nov merged"),
            aheadCount: 4,
            changedFileCount: 3,
            changedFilesSample: ["packages/server/a.ts", "packages/server/b.ts"],
            mergedIntoMain: true,
          },
        },
        frontend: {
          branch: "wf/wf_nov_archived/frontend",
          path: "/home/martin/.tedcub/worktrees/tedcub/wf_nov_archived/frontend",
          baseCommit: "111aaaa",
          status: "cleaned" as const,
        },
      },
      stages: {
        research: makeStageState("done", "sub_nov_res", [], "十一月调研结论"),
        backend: makeStageState("done", "sub_nov_be", [], "十一月后端交付"),
        frontend: makeStageState("done", "sub_nov_fe", [], "十一月前端交付"),
        review: makeStageState("done", "sub_nov_rev", [], "审阅通过"),
        summary: makeStageState("done", "sub_nov_sum", [], "已合并归档"),
      },
      reviews: [
        {
          round: 1,
          subRoomId: "sub_nov_rev",
          verdict: "PASS" as const,
          blockingCount: 0,
          noteCount: 0,
          contractCheck: "通过",
          requiredChecks: [],
          summary: "全部通过",
          findings: [],
          recordedAt: "2026-11-15T10:00:00.000Z",
        },
      ],
      finalReview: {
        summarySubRoomId: "sub_nov_sum",
        summaryExcerpt: "十一月提案总结完成",
        overlappingFiles: [],
        finalizedBy: "human" as const,
        finalizedAt: "2026-11-16T07:50:00.000Z",
      },
      createdAt: "2026-11-15T04:00:00.000Z", // Beijing 2026-11-15 12:00 (2026-11)
      updatedAt: "2026-11-16T08:00:00.000Z",
    } as WorkflowRunState;

    const stoppedArchivedRun = {
      ...todayRun,
      runId: "wf_stopped_old",
      projectRoomId: "room_enzyme",
      projectSlug: "enzymeagent",
      projectRoot: "/home/martin/AI/EnzymeAgent",
      title: "已中止的探索分支",
      proposalId: undefined,
      proposalTitle: undefined,
      status: "stopped" as const,
      currentStage: null,
      worktrees: {
        backend: {
          branch: "wf/wf_stopped_old/backend",
          path: "/home/martin/.tedcub/worktrees/enzymeagent/wf_stopped_old/backend",
          baseCommit: "222bbbb",
          status: "cleaned" as const,
        },
        frontend: null,
      },
      createdAt: "2026-12-18T02:00:00.000Z", // Beijing 2026-12-18 10:00 (Yesterday)
      updatedAt: "2026-12-18T03:00:00.000Z",
    } as WorkflowRunState;

    const liveProjects: WorktreeProjectSnapshot[] = [
      {
        projectRoot: "/home/martin/tedcub",
        projectSlug: "tedcub",
        mainRepo: {
          branch: "main",
          headCommit: makeCommitInfo("204e1a7", "feat: main"),
          mainDirtyCount: 0,
        },
        trunkCommits: [{ ...makeCommitInfo("204e1a7", "feat: main"), behindMainCount: 0 }],
        items: [
          {
            runId: "wf_today_live",
            displayTitle: "Worktree 时间线升级",
            proposalId: "20261219-1157",
            proposalTitle: "Worktree 时间线与五阶段回顾",
            projectRoomId: "room_tedcub",
            runStatus: "running",
            stageSubRoomId: "sub_today_be_2",
            role: "backend",
            branch: "wf/wf_today_live/backend",
            path: "/home/martin/.tedcub/worktrees/tedcub/wf_today_live/backend",
            exists: true,
            registeredInGit: true,
            baseCommit: makeCommitInfo("204e1a7", "feat: main"),
            headCommit: makeCommitInfo("aaa1111", "feat: reconcile"),
            aheadCount: 2,
            behindMainCount: 0,
            dirtyCount: 0,
            changedFiles: [
              { path: "packages/server/src/workflow-worktree-health.ts", status: "M", additions: 80, deletions: 10 },
            ],
            overlappingFiles: [],
            healthState: "running",
            runCreatedAt: todayRun.createdAt,
            runUpdatedAt: todayRun.updatedAt,
            finalizedAt: null,
          },
        ],
        orphans: [],
        warnings: [],
      },
    ];

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          <WorktreeTopologyWorkspace
            projects={liveProjects}
            workflowRuns={[todayRun, novArchivedRun, stoppedArchivedRun]}
            nowMs={nowMs}
            generatedAt="2026-12-19T06:00:00.000Z"
            loading={false}
            error={null}
            isZh
            onRetry={async () => {}}
            onAfterMutation={async () => {}}
            onOpenStageSubRoom={(id) => openedSubRooms.push(id)}
            onOpenProjectRoom={(id) => openedProjectRooms.push(id)}
          />,
        );
      });

      // 1. Defaults to topology view + all time range
      assert.equal(
        findByTestId(container, "worktree-view-topology")!.getAttribute("aria-pressed"),
        "true",
      );
      assert.equal(
        findByTestId(container, "worktree-time-all")!.getAttribute("aria-pressed"),
        "true",
      );

      // 2. Entry 1 (Topology drawer): select node -> switch to 5-stage tab -> verify P0/P1/P2 counts & superseded sub-room
      await act(async () => {
        findByTestId(container, "worktree-node-wf_today_live-backend")!.click();
      });
      const drawer = findByTestId(container, "worktree-node-drawer")!;
      assert.ok(drawer);
      await act(async () => {
        findByTestId(drawer, "drawer-tab-stages")!.click();
      });
      const drawerPanel = findByTestId(drawer, "worktree-run-stages-panel-wf_today_live")!;
      assert.ok(drawerPanel);
      await act(async () => {
        findByTestId(drawerPanel, "stages-toggle-wf_today_live")!.click();
      });
      assert.ok(drawerPanel.textContent.includes("P0:1"));
      assert.ok(drawerPanel.textContent.includes("P1:0"));
      assert.ok(drawerPanel.textContent.includes("P2:1"));
      assert.ok(!drawerPanel.textContent.includes("P0:99"), "must count findings[].severity, not blockingCount");

      // Expand superseded sub-rooms in backend stage & click it
      await act(async () => {
        findByTestId(drawerPanel, "stage-superseded-toggle-wf_today_live-backend")!.click();
      });
      await act(async () => {
        findByTestId(drawerPanel, "stage-superseded-room-sub_today_be_1")!.click();
      });
      assert.deepEqual(openedSubRooms, ["sub_today_be_1"]);

      // 3. Switching time filter to 2026-11 closes open drawer & filters out today's live topology node
      const monthSelect = findByTestId(container, "worktree-time-month-select")!;
      await act(async () => {
        monthSelect.value = "2026-11";
        monthSelect.dispatchEvent(new MiniEvent("change", { bubbles: true }));
      });
      assert.equal(
        findByTestId(container, "worktree-node-drawer"),
        undefined,
        "changing time range must close stale node drawer",
      );
      assert.equal(findByTestId(container, "worktree-node-wf_today_live-backend"), undefined);

      // 4. Switch to Timeline view -> shows 2026-11 archived run with ZERO extra fetch calls
      await act(async () => {
        findByTestId(container, "worktree-view-timeline")!.click();
      });
      assert.equal(worktreeFetchCount, 0, "timeline view must reuse in-memory runs with zero extra Git probes");
      assert.equal(diffFetchCount, 0);

      const novCard = findByTestId(container, "timeline-run-card-wf_nov_archived");
      assert.ok(novCard, "2026-11 archived run must appear in timeline under 2026-11 month filter");
      assert.ok(novCard.textContent.includes("已合并归档"), "merged archive must show neutral merged badge");
      assert.ok(novCard.textContent.includes("已完成归档"), "legacy cleaned done role shows honest neutral badge");
      assert.ok(!novCard.textContent.includes("目录缺失"), "archived roles must never show missing_dir warning");
      assert.equal(findByTestId(container, "timeline-run-card-wf_today_live"), undefined);

      // 5. Entry 2 (Timeline card): expand 5-stage panel in place -> check archive snapshot & legacy fallback & project room
      const novStages = findByTestId(novCard, "worktree-run-stages-panel-wf_nov_archived")!;
      await act(async () => {
        findByTestId(novStages, "stages-toggle-wf_nov_archived")!.click();
      });
      assert.ok(novStages.textContent.includes("999ffff"));
      assert.ok(novStages.textContent.includes("历史工作树已清理归档，可进子房查看原交付记录"));
      assert.equal(
        findByTestId(novStages, "stage-open-diff-backend"),
        undefined,
        "archived roles must not expose live Diff buttons",
      );
      await act(async () => {
        findByTestId(novStages, "stages-open-project-room-wf_nov_archived")!.click();
      });
      assert.deepEqual(openedProjectRooms, ["room_tedcub"]);

      // 6. Switch time range back to "all" -> verify all 3 runs, neutral "已中止归档" badge, and secondary project filter
      await act(async () => {
        findByTestId(container, "worktree-time-all")!.click();
      });
      assert.ok(findByTestId(container, "timeline-run-card-wf_today_live"));
      assert.ok(findByTestId(container, "timeline-run-card-wf_nov_archived"));
      const stoppedCard = findByTestId(container, "timeline-run-card-wf_stopped_old")!;
      assert.ok(stoppedCard);
      assert.ok(stoppedCard.textContent.includes("已中止归档"));

      // Filter by projectSlug = enzymeagent
      const projectSelect = findByTestId(container, "timeline-project-filter")!;
      await act(async () => {
        projectSelect.value = "enzymeagent";
        projectSelect.dispatchEvent(new MiniEvent("change", { bubbles: true }));
      });
      assert.ok(findByTestId(container, "timeline-run-card-wf_stopped_old"));
      assert.equal(findByTestId(container, "timeline-run-card-wf_today_live"), undefined);
      assert.equal(diffFetchCount, 0);
      assert.equal(worktreeFetchCount, 0);
    } finally {
      globalThis.fetch = origFetch;
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
    }
  });
});

test("rework P1 #1: timeline and drawer 5-stage panels render unknown_probe (not archived) when probe times out or snapshot is stale", async () => {
  await withMiniDom(async (doc) => {
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const nowMs = Date.parse("2026-12-19T06:00:00.000Z");
    let retryCount = 0;

    const runningActiveRun = {
      schemaVersion: 1,
      runId: "wf_timeout_running",
      revision: 2,
      projectRoomId: "room_tedcub",
      projectSlug: "tedcub",
      projectRoot: "/home/martin/tedcub",
      profileName: "default",
      task: "运行中待体检任务",
      options: {
        skipFrontend: true,
        skipBackend: false,
        useWorktree: true,
        baseRef: "main",
        maxRounds: 5,
        gateMode: "bot-auto",
      },
      status: "running",
      currentStage: "backend",
      currentRound: 0,
      autoRoundsUsed: 0,
      worktrees: {
        backend: {
          branch: "wf/wf_timeout_running/backend",
          path: "/home/martin/.tedcub/worktrees/tedcub/wf_timeout_running/backend",
          baseCommit: "204e1a7",
          status: "active",
        },
        frontend: null,
      },
      stages: {},
      reviews: [],
      activeGate: null,
      gateHistory: [],
      finalReview: { status: "not_ready", summaryExcerpt: null, finalizedAt: null, finalizedBy: null },
      createdAt: "2026-12-19T03:00:00.000Z",
      updatedAt: "2026-12-19T05:00:00.000Z",
    } as unknown as WorkflowRunState;

    const doneActiveRun = {
      ...runningActiveRun,
      runId: "wf_timeout_done",
      task: "已完成但体检超时任务",
      status: "done",
      currentStage: null,
      worktrees: {
        backend: {
          branch: "wf/wf_timeout_done/backend",
          path: "/home/martin/.tedcub/worktrees/tedcub/wf_timeout_done/backend",
          baseCommit: "204e1a7",
          status: "active",
        },
        frontend: {
          branch: "wf/wf_timeout_done/frontend",
          path: "/home/martin/.tedcub/worktrees/tedcub/wf_timeout_done/frontend",
          baseCommit: "204e1a7",
          status: "active",
        },
      },
      finalReview: {
        status: "done",
        summaryExcerpt: "done",
        finalizedAt: "2026-12-19T05:10:00.000Z",
        finalizedBy: "user",
      },
    } as unknown as WorkflowRunState;

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);

      // 1. Timeline entry with GIT_TIMEOUT and empty projects -> both running & done show unknown_probe
      await act(async () => {
        root!.render(
          <WorktreeTopologyWorkspace
            projects={[]}
            workflowRuns={[runningActiveRun, doneActiveRun]}
            nowMs={nowMs}
            generatedAt={null}
            stale={false}
            loading={false}
            error="GIT_TIMEOUT"
            isZh={true}
            onRetry={async () => {
              retryCount += 1;
            }}
            onAfterMutation={async () => {}}
            onOpenStageSubRoom={() => {}}
            onOpenProjectRoom={() => {}}
          />,
        );
      });

      await act(async () => {
        findByTestId(container, "worktree-view-timeline")!.click();
      });

      const runningCard = findByTestId(container, "timeline-run-card-wf_timeout_running")!;
      const doneCard = findByTestId(container, "timeline-run-card-wf_timeout_done")!;
      assert.ok(runningCard);
      assert.ok(doneCard);

      // Expand 5-stage panels in both cards
      await act(async () => {
        findByTestId(runningCard, "stages-toggle-wf_timeout_running")!.click();
        findByTestId(doneCard, "stages-toggle-wf_timeout_done")!.click();
      });

      const runningPanel = findByTestId(runningCard, "worktree-run-stages-panel-wf_timeout_running")!;
      const donePanel = findByTestId(doneCard, "worktree-run-stages-panel-wf_timeout_done")!;

      assert.ok(findByTestId(runningPanel, "stage-worktree-unknown-backend"));
      assert.equal(findByTestId(runningPanel, "stage-worktree-archived-backend"), undefined);
      assert.ok(!runningPanel.textContent.includes("已清理归档"));
      assert.ok(!runningPanel.textContent.includes("已完成归档"));
      assert.ok(!runningPanel.textContent.includes("历史工作树已清理归档"));

      assert.ok(findByTestId(donePanel, "stage-worktree-unknown-backend"));
      assert.equal(findByTestId(donePanel, "stage-worktree-archived-backend"), undefined);
      assert.ok(!donePanel.textContent.includes("已完成归档"));
      assert.ok(!donePanel.textContent.includes("已清理归档"));
      assert.ok(!donePanel.textContent.includes("历史工作树已清理归档"));

      await act(async () => {
        findByTestId(runningPanel, "stage-retry-probe-backend")!.click();
      });
      assert.equal(retryCount, 1);

      // 2. Drawer entry with stale snapshot where backend is live and frontend is missing from snapshot
      const staleSnapshot: WorktreeProjectSnapshot[] = [
        {
          projectRoot: "/home/martin/tedcub",
          projectSlug: "tedcub",
          mainRepo: {
            branch: "main",
            headCommit: {
              hash: "204e1a7000000000000000000000000000000000",
              shortHash: "204e1a7",
              subject: "main",
              committedAt: "2026-12-19T02:00:00.000Z",
            },
            mainDirtyCount: 0,
          },
          trunkCommits: [],
          items: [
            {
              runId: "wf_timeout_done",
              displayTitle: "已完成但体检超时任务",
              projectRoomId: "room_tedcub",
              runStatus: "done",
              stageSubRoomId: null,
              role: "backend",
              branch: "wf/wf_timeout_done/backend",
              path: "/home/martin/.tedcub/worktrees/tedcub/wf_timeout_done/backend",
              exists: true,
              registeredInGit: true,
              baseCommit: {
                hash: "204e1a7000000000000000000000000000000000",
                shortHash: "204e1a7",
                subject: "main",
                committedAt: "2026-12-19T02:00:00.000Z",
              },
              headCommit: null,
              aheadCount: 1,
              behindMainCount: 0,
              dirtyCount: 0,
              changedFiles: [],
              overlappingFiles: [],
              healthState: "merged_cleanable",
              runCreatedAt: "2026-12-19T03:00:00.000Z",
              runUpdatedAt: "2026-12-19T05:00:00.000Z",
              finalizedAt: "2026-12-19T05:10:00.000Z",
            },
          ],
          orphans: [],
          warnings: [],
        },
      ];

      await act(async () => {
        root!.render(
          <WorktreeTopologyWorkspace
            projects={staleSnapshot}
            workflowRuns={[doneActiveRun]}
            nowMs={nowMs}
            generatedAt="2026-12-19T05:30:00.000Z"
            stale={true}
            loading={false}
            error={null}
            isZh={true}
            onRetry={async () => {}}
            onAfterMutation={async () => {}}
            onOpenStageSubRoom={() => {}}
            onOpenProjectRoom={() => {}}
          />,
        );
      });

      await act(async () => {
        findByTestId(container, "worktree-view-topology")!.click();
      });
      await act(async () => {
        findByTestId(container, "worktree-node-wf_timeout_done-backend")!.click();
      });
      const drawer = findByTestId(container, "worktree-node-drawer")!;
      await act(async () => {
        findByTestId(drawer, "drawer-tab-stages")!.click();
      });
      const drawerPanel = findByTestId(drawer, "worktree-run-stages-panel-wf_timeout_done")!;
      await act(async () => {
        findByTestId(drawerPanel, "stages-toggle-wf_timeout_done")!.click();
      });
      assert.ok(findByTestId(drawerPanel, "stage-worktree-live-backend"));
      assert.ok(
        findByTestId(drawerPanel, "stage-worktree-unknown-frontend"),
        "drawer 5-stage panel must render unknown_probe (not archived) for missing active role under stale snapshot",
      );
      assert.equal(findByTestId(drawerPanel, "stage-worktree-archived-frontend"), undefined);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
    }
  });
});

test("rework P1 #2: stale snapshot missing_dir disappears in all-time & specific-month topology as soon as workflowRuns marks role cleaned, closing drawer & clearing confirm", async () => {
  await withMiniDom(async (doc) => {
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const nowMs = Date.parse("2026-12-19T06:00:00.000Z");
    const origFetch = globalThis.fetch;

    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method || "GET").toUpperCase();
      if (url === "/api/workflows/runs/wf_stale_reconcile/finalize" && method === "POST") {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        assert.equal(body.action, "cleanup_worktrees");
        assert.equal(body.force, false);
        return new Response(
          JSON.stringify({
            ok: false,
            code: "CONFIRMATION_REQUIRED",
            requiresConfirmation: true,
            confirmationId: "conf_stale_reconcile_1",
            message: "检测到未合并风险",
            warnings: ["分支存在未合并提交"],
          }),
          { status: 409, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const staleProjects: WorktreeProjectSnapshot[] = [
      {
        projectRoot: "/home/martin/tedcub",
        projectSlug: "tedcub",
        mainRepo: {
          branch: "main",
          headCommit: {
            hash: "204e1a7000000000000000000000000000000000",
            shortHash: "204e1a7",
            subject: "main",
            committedAt: "2026-12-19T02:00:00.000Z",
          },
          mainDirtyCount: 0,
        },
        trunkCommits: [],
        items: [
          {
            runId: "wf_stale_reconcile",
            displayTitle: "已归档但旧快照滞后任务",
            projectRoomId: "room_tedcub",
            runStatus: "done",
            stageSubRoomId: "sub_be_1",
            role: "backend",
            branch: "wf/wf_stale_reconcile/backend",
            path: "/home/martin/.tedcub/worktrees/tedcub/wf_stale_reconcile/backend",
            exists: false,
            registeredInGit: false,
            baseCommit: {
              hash: "204e1a7000000000000000000000000000000000",
              shortHash: "204e1a7",
              subject: "main",
              committedAt: "2026-12-19T02:00:00.000Z",
            },
            headCommit: null,
            aheadCount: null,
            behindMainCount: null,
            dirtyCount: null,
            changedFiles: [],
            overlappingFiles: [],
            healthState: "missing_dir",
            runCreatedAt: "2026-12-19T03:00:00.000Z",
            runUpdatedAt: "2026-12-19T05:00:00.000Z",
            finalizedAt: "2026-12-19T05:00:00.000Z",
          },
          {
            runId: "wf_unlisted_live",
            displayTitle: "未在 runs 中的真实活跃工作树",
            projectRoomId: "room_tedcub",
            runStatus: "running",
            stageSubRoomId: null,
            role: "frontend",
            branch: "wf/wf_unlisted_live/frontend",
            path: "/home/martin/.tedcub/worktrees/tedcub/wf_unlisted_live/frontend",
            exists: true,
            registeredInGit: true,
            baseCommit: {
              hash: "204e1a7000000000000000000000000000000000",
              shortHash: "204e1a7",
              subject: "main",
              committedAt: "2026-12-19T02:00:00.000Z",
            },
            headCommit: null,
            aheadCount: 1,
            behindMainCount: 0,
            dirtyCount: 0,
            changedFiles: [],
            overlappingFiles: [],
            healthState: "running",
            runCreatedAt: "2026-12-19T04:00:00.000Z",
            runUpdatedAt: "2026-12-19T05:30:00.000Z",
            finalizedAt: null,
          },
        ],
        orphans: [
          {
            kind: "empty_residual_dir",
            path: "/home/martin/.tedcub/worktrees/tedcub/wf_empty_keep",
            branch: null,
          },
        ],
        warnings: [],
      },
    ];

    const runBeforeCleaned = {
      schemaVersion: 1,
      runId: "wf_stale_reconcile",
      revision: 3,
      projectRoomId: "room_tedcub",
      projectSlug: "tedcub",
      projectRoot: "/home/martin/tedcub",
      profileName: "default",
      task: "已归档但旧快照滞后任务",
      options: {
        skipFrontend: true,
        skipBackend: false,
        useWorktree: true,
        baseRef: "main",
        maxRounds: 5,
        gateMode: "bot-auto",
      },
      status: "done",
      currentStage: null,
      currentRound: 1,
      autoRoundsUsed: 0,
      worktrees: {
        backend: {
          branch: "wf/wf_stale_reconcile/backend",
          path: "/home/martin/.tedcub/worktrees/tedcub/wf_stale_reconcile/backend",
          baseCommit: "204e1a7",
          status: "active",
        },
        frontend: null,
      },
      stages: {},
      reviews: [],
      activeGate: null,
      gateHistory: [],
      finalReview: {
        status: "done",
        summaryExcerpt: "done",
        finalizedAt: "2026-12-19T05:00:00.000Z",
        finalizedBy: "user",
      },
      createdAt: "2026-12-19T03:00:00.000Z",
      updatedAt: "2026-12-19T05:00:00.000Z",
    } as unknown as WorkflowRunState;

    const runAfterCleaned = {
      ...runBeforeCleaned,
      revision: 4,
      worktrees: {
        backend: {
          ...runBeforeCleaned.worktrees.backend!,
          status: "cleaned",
        },
        frontend: null,
      },
    } as unknown as WorkflowRunState;

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);

      // 1. Initial render: node is active in run -> click node & trigger 409 confirmation in drawer
      await act(async () => {
        root!.render(
          <WorktreeTopologyWorkspace
            projects={staleProjects}
            workflowRuns={[runBeforeCleaned]}
            nowMs={nowMs}
            generatedAt="2026-12-19T05:30:00.000Z"
            stale={false}
            loading={false}
            error={null}
            isZh={true}
            onRetry={async () => {}}
            onAfterMutation={async () => {}}
            onOpenStageSubRoom={() => {}}
            onOpenProjectRoom={() => {}}
          />,
        );
      });

      const node = findByTestId(container, "worktree-node-wf_stale_reconcile-backend");
      assert.ok(node);
      await act(async () => {
        node.click();
      });
      const drawer = findByTestId(container, "worktree-node-drawer")!;
      assert.ok(drawer);
      const cleanBtn = findButtonsByText(drawer, "安全清理本工作流全部 WT")[0]!;
      assert.ok(cleanBtn);
      await act(async () => {
        cleanBtn.click();
      });
      assert.ok(
        findByTestId(container, "drawer-cleanup-confirm"),
        "409 cleanup confirmation must appear before role is cleaned",
      );

      // 2. Update ONLY workflowRuns (role -> cleaned) while keeping exact same staleProjects snapshot
      await act(async () => {
        root!.render(
          <WorktreeTopologyWorkspace
            projects={staleProjects}
            workflowRuns={[runAfterCleaned]}
            nowMs={nowMs}
            generatedAt="2026-12-19T05:30:00.000Z"
            stale={true}
            loading={false}
            error={null}
            isZh={true}
            onRetry={async () => {}}
            onAfterMutation={async () => {}}
            onOpenStageSubRoom={() => {}}
            onOpenProjectRoom={() => {}}
          />,
        );
      });

      // Under All-Time: stale missing_dir node, drawer, confirm, Diff, run cleanup must all be gone
      assert.equal(
        findByTestId(container, "worktree-node-wf_stale_reconcile-backend"),
        undefined,
        "cleaned role must be stripped from all-time topology even with stale snapshot",
      );
      assert.equal(
        findByTestId(container, "worktree-node-drawer"),
        undefined,
        "drawer must close automatically when selected role becomes cleaned",
      );
      assert.equal(
        findByTestId(container, "drawer-cleanup-confirm"),
        undefined,
        "pending cleanup confirm must be revoked when selected role becomes cleaned",
      );
      assert.ok(!container.textContent.includes("目录缺失"));
      assert.equal(findButtonsByText(container, "安全清理本工作流全部 WT").length, 0);

      // Unassociated live run and orphan strip must remain intact
      assert.ok(
        findByTestId(container, "worktree-node-wf_unlisted_live-frontend"),
        "unassociated live item must be preserved",
      );
      assert.ok(
        findByTestId(container, "worktree-orphans-tedcub"),
        "orphan residuals must be preserved",
      );

      // 3. Switch to specific month 2026-12: still zero missing_dir / drawer / cleanup for cleaned role
      const monthSelect = findByTestId(container, "worktree-time-month-select")!;
      await act(async () => {
        monthSelect.value = "2026-12";
        monthSelect.dispatchEvent(new MiniEvent("change", { bubbles: true }));
      });
      assert.equal(findByTestId(container, "worktree-node-wf_stale_reconcile-backend"), undefined);
      assert.equal(findByTestId(container, "worktree-node-drawer"), undefined);
      assert.ok(!container.textContent.includes("目录缺失"));
      assert.equal(findButtonsByText(container, "安全清理本工作流全部 WT").length, 0);
      assert.ok(findByTestId(container, "worktree-node-wf_unlisted_live-frontend"));
    } finally {
      globalThis.fetch = origFetch;
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
    }
  });
});

test("rework r2 P2 #1 & #2: aborted/zero-ahead badges render accurately and switching project filter revokes existing & late 409 confirmations", async () => {
  await withMiniDom(async (_doc, container) => {
    const origFetch = globalThis.fetch;
    const nowMs = Date.parse("2026-12-19T06:00:00.000Z");

    interface Deferred409 {
      kind: "finalize" | "orphan";
      signal: AbortSignal | null | undefined;
      resolve: (res: Response) => void;
    }
    const deferredResponses: Deferred409[] = [];
    let deferNextRequests = false;
    let finalizeCallCount = 0;
    let orphanCallCount = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method || "GET").toUpperCase();

      if (url === "/api/workflows/runs/wf_proj_a_live/finalize" && method === "POST") {
        finalizeCallCount += 1;
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        const allowedKeys = new Set(["action", "force", "confirmationId"]);
        assert.equal(body.action, "cleanup_worktrees");
        assert.equal(typeof body.force, "boolean");
        for (const key of Object.keys(body)) {
          assert.ok(allowedKeys.has(key), `Unexpected finalize body key: ${key}`);
        }
        const make409 = () =>
          new Response(
            JSON.stringify({
              ok: false,
              code: "CONFIRMATION_REQUIRED",
              requiresConfirmation: true,
              confirmationId: `confirm-run-${finalizeCallCount}`,
              warnings: ["项目 A 存在未合入提交"],
              message: "需要二次确认",
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          );
        if (deferNextRequests) {
          return new Promise<Response>((resolve) => {
            deferredResponses.push({
              kind: "finalize",
              signal: init?.signal,
              resolve: () => resolve(make409()),
            });
          });
        }
        return make409();
      }

      if (url === "/api/workflows/worktrees/cleanup-orphan" && method === "POST") {
        orphanCallCount += 1;
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        const allowedKeys = new Set(["projectRoot", "targetPath", "force", "confirmationId"]);
        assert.equal(body.projectRoot, "/home/martin/tedcub");
        assert.equal(body.targetPath, "/home/martin/.tedcub/worktrees/tedcub/wf_orphan_a/backend");
        assert.equal(typeof body.force, "boolean");
        for (const key of Object.keys(body)) {
          assert.ok(allowedKeys.has(key), `Unexpected orphan cleanup body key: ${key}`);
        }
        const make409 = () =>
          new Response(
            JSON.stringify({
              ok: false,
              code: "CONFIRMATION_REQUIRED",
              requiresConfirmation: true,
              confirmationId: `confirm-orphan-${orphanCallCount}`,
              warnings: ["孤儿分支存在未合入提交"],
              message: "需要孤儿二次确认",
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          );
        if (deferNextRequests) {
          return new Promise<Response>((resolve) => {
            deferredResponses.push({
              kind: "orphan",
              signal: init?.signal,
              resolve: () => resolve(make409()),
            });
          });
        }
        return make409();
      }

      return new Response(JSON.stringify({ error: `Unexpected ${method} ${url}` }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const projALiveRun = {
      schemaVersion: 1,
      runId: "wf_proj_a_live",
      revision: 2,
      projectRoomId: "room_tedcub",
      projectRoot: "/home/martin/tedcub",
      projectSlug: "tedcub",
      profileName: "default",
      task: "项目 A 活跃可清理任务",
      options: {
        skipFrontend: true,
        skipBackend: false,
        useWorktree: true,
        baseRef: "main",
        maxRounds: 5,
        gateMode: "bot-auto",
      },
      status: "done",
      currentStage: null,
      currentRound: 1,
      autoRoundsUsed: 0,
      worktrees: {
        backend: {
          branch: "wf/wf_proj_a_live/backend",
          path: "/home/martin/.tedcub/worktrees/tedcub/wf_proj_a_live/backend",
          baseCommit: "204e1a7",
          status: "active",
        },
        frontend: null,
      },
      stages: {},
      reviews: [],
      activeGate: null,
      gateHistory: [],
      finalReview: {
        status: "done",
        summaryExcerpt: "done",
        finalizedAt: "2026-12-19T05:00:00.000Z",
        finalizedBy: "user",
      },
      createdAt: "2026-12-19T04:00:00.000Z",
      updatedAt: "2026-12-19T05:00:00.000Z",
    } as unknown as WorkflowRunState;

    const projAAbortedRun = {
      ...projALiveRun,
      runId: "wf_proj_a_aborted",
      task: "项目 A 中止零提交归档任务",
      status: "stopped",
      worktrees: {
        backend: {
          branch: "wf/wf_proj_a_aborted/backend",
          path: "/home/martin/.tedcub/worktrees/tedcub/wf_proj_a_aborted/backend",
          baseCommit: "204e1a7",
          status: "cleaned",
          cleanedAt: "2026-12-19T04:30:00.000Z",
          archiveSummary: {
            aheadCount: 0,
            changedFileCount: 35,
            changedFilesSample: ["packages/web-chat/src/a.ts"],
            mergedIntoMain: true,
          },
        },
        frontend: null,
      },
      createdAt: "2026-12-19T03:00:00.000Z",
      updatedAt: "2026-12-19T04:30:00.000Z",
    } as unknown as WorkflowRunState;

    const projBRun = {
      ...projALiveRun,
      runId: "wf_proj_b_archived",
      projectRoomId: "room_enzyme",
      projectRoot: "/home/martin/AI/EnzymeAgent",
      projectSlug: "enzymeagent",
      task: "项目 B 归档任务",
      worktrees: {
        backend: {
          branch: "wf/wf_proj_b_archived/backend",
          path: "/home/martin/.tedcub/worktrees/enzymeagent/wf_proj_b_archived/backend",
          baseCommit: "204e1a7",
          status: "cleaned",
          archiveSummary: {
            aheadCount: 0,
            changedFileCount: 12,
            mergedIntoMain: true,
          },
        },
        frontend: null,
      },
      createdAt: "2026-12-19T02:00:00.000Z",
      updatedAt: "2026-12-19T02:30:00.000Z",
    } as unknown as WorkflowRunState;

    const snapshotProjects: WorktreeProjectSnapshot[] = [
      {
        projectRoot: "/home/martin/tedcub",
        projectSlug: "tedcub",
        mainRepo: {
          branch: "main",
          headCommit: makeCommitInfo("204e1a7", "feat: main"),
          mainDirtyCount: 0,
        },
        trunkCommits: [{ ...makeCommitInfo("204e1a7", "feat: main"), behindMainCount: 0 }],
        warnings: [],
        items: [
          {
            runId: "wf_proj_a_live",
            displayTitle: "项目 A 活跃可清理任务",
            projectRoomId: "room_tedcub",
            runStatus: "done",
            stageSubRoomId: "room_sub_a",
            role: "backend",
            branch: "wf/wf_proj_a_live/backend",
            path: "/home/martin/.tedcub/worktrees/tedcub/wf_proj_a_live/backend",
            exists: true,
            registeredInGit: true,
            baseCommit: makeCommitInfo("204e1a7", "base"),
            headCommit: makeCommitInfo("a1b2c3d", "feat: a"),
            aheadCount: 1,
            behindMainCount: 0,
            dirtyCount: 0,
            changedFiles: [{ path: "src/a.ts", status: "M", additions: 1, deletions: 0 }],
            overlappingFiles: [],
            healthState: "merged_cleanable",
            runCreatedAt: "2026-12-19T04:00:00.000Z",
            runUpdatedAt: "2026-12-19T05:00:00.000Z",
            finalizedAt: "2026-12-19T05:00:00.000Z",
          },
        ],
        orphans: [
          {
            kind: "untracked_git_worktree",
            path: "/home/martin/.tedcub/worktrees/tedcub/wf_orphan_a/backend",
            branch: "wf/orphan-a/backend",
          },
        ],
      },
      {
        projectRoot: "/home/martin/AI/EnzymeAgent",
        projectSlug: "enzymeagent",
        mainRepo: {
          branch: "main",
          headCommit: makeCommitInfo("204e1a7", "feat: enzyme"),
          mainDirtyCount: 0,
        },
        trunkCommits: [{ ...makeCommitInfo("204e1a7", "feat: enzyme"), behindMainCount: 0 }],
        warnings: [],
        items: [],
        orphans: [],
      },
    ];

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          <WorktreeTopologyWorkspace
            projects={snapshotProjects}
            workflowRuns={[projALiveRun, projAAbortedRun, projBRun]}
            nowMs={nowMs}
            generatedAt="2026-12-19T05:55:00.000Z"
            stale={false}
            loading={false}
            error={null}
            isZh={true}
            onRetry={async () => {}}
            onAfterMutation={async () => {}}
            onOpenStageSubRoom={() => {}}
            onOpenProjectRoom={() => {}}
          />,
        );
      });

      // Switch to timeline view
      await act(async () => {
        findByTestId(container, "worktree-view-timeline")!.click();
      });

      // Verify P2 #1 in timeline UI & embedded 5-stage panel
      const abortedBadge = findByTestId(container, "timeline-archive-badge-wf_proj_a_aborted-backend")!;
      assert.ok(abortedBadge.textContent.includes("已中止归档"));
      assert.ok(!abortedBadge.textContent.includes("已合并归档"));
      const abortedDetail = findByTestId(container, "timeline-archive-detail-wf_proj_a_aborted-backend")!;
      assert.ok(abortedDetail.textContent.includes("HEAD 仍在主干，未提交改动未合入"));

      const projBBadge = findByTestId(container, "timeline-archive-badge-wf_proj_b_archived-backend")!;
      assert.ok(projBBadge.textContent.includes("已清理归档 · 无新增提交"));
      assert.ok(!projBBadge.textContent.includes("已合并归档"));

      // Expand aborted card's 5-stage panel -> backend stage also shows aborted badge + detail
      const abortedCard = findByTestId(container, "timeline-run-card-wf_proj_a_aborted")!;
      await act(async () => {
        findByTestId(abortedCard, "stages-toggle-wf_proj_a_aborted")!.click();
      });
      const stageArchived = findByTestId(abortedCard, "stage-worktree-archived-backend")!;
      assert.ok(stageArchived.textContent.includes("已中止归档"));
      assert.ok(!stageArchived.textContent.includes("已合并归档"));
      assert.ok(findByTestId(stageArchived, "stage-archive-detail-backend")!.textContent.includes("HEAD 仍在主干"));

      // --- P2 #2 Part 1: Existing 409 confirmations under "All projects" MUST clear when filtering to project A ---
      await act(async () => {
        findByTestId(container, "timeline-clean-run-wf_proj_a_live")!.click();
      });
      assert.ok(
        findByTestId(container, "timeline-cleanup-confirm-wf_proj_a_live"),
        "run cleanup confirmation must appear under all projects",
      );

      const orphanStrip = findByTestId(container, "worktree-orphans-tedcub")!;
      await act(async () => {
        findButtonsByText(orphanStrip, "孤儿残留 (1)")[0].click();
      });
      await act(async () => {
        findButtonsByText(orphanStrip, "安全清理")[0].click();
      });
      assert.ok(
        findByTestId(orphanStrip, "orphan-cleanup-confirm"),
        "orphan cleanup confirmation must appear under all projects",
      );

      // Filter from All ("") -> Project A ("tedcub")
      const projectSelect = findByTestId(container, "timeline-project-filter")!;
      await act(async () => {
        projectSelect.value = "tedcub";
        projectSelect.dispatchEvent(new MiniEvent("change", { bubbles: true }));
      });
      assert.ok(findByTestId(container, "timeline-run-card-wf_proj_a_live"), "Project A card remains mounted");
      assert.equal(
        findByTestId(container, "timeline-cleanup-confirm-wf_proj_a_live"),
        undefined,
        "switching All -> Project A must revoke existing run cleanup confirmation",
      );
      assert.equal(
        findByTestId(container, "orphan-cleanup-confirm"),
        undefined,
        "switching All -> Project A must revoke existing orphan confirmation",
      );

      // --- P2 #2 Part 2: In-flight late 409 started under Project A MUST be aborted & ignored after switching back to All ---
      deferNextRequests = true;
      await act(async () => {
        findByTestId(container, "timeline-clean-run-wf_proj_a_live")!.click();
        findButtonsByText(findByTestId(container, "worktree-orphans-tedcub")!, "安全清理")[0].click();
      });
      assert.equal(deferredResponses.length, 2);

      // Switch Project A ("tedcub") -> All ("") BEFORE the two 409 responses arrive
      await act(async () => {
        projectSelect.value = "";
        projectSelect.dispatchEvent(new MiniEvent("change", { bubbles: true }));
      });
      assert.equal(deferredResponses[0].signal?.aborted, true, "finalize request signal must abort on Project A -> All");
      assert.equal(deferredResponses[1].signal?.aborted, true, "orphan request signal must abort on Project A -> All");

      // Resolve both late 409 responses
      await act(async () => {
        for (const pending of deferredResponses.splice(0)) {
          pending.resolve(new Response());
        }
        await Promise.resolve();
      });
      assert.equal(
        findByTestId(container, "timeline-cleanup-confirm-wf_proj_a_live"),
        undefined,
        "late 409 from Project A must NOT render confirmation after switching back to All",
      );
      assert.equal(
        findByTestId(container, "orphan-cleanup-confirm"),
        undefined,
        "late orphan 409 from Project A must NOT render confirmation after switching back to All",
      );

      // --- P2 #2 Part 3: In-flight late 409 started under All MUST be aborted & ignored after switching to Project A ---
      await act(async () => {
        findByTestId(container, "timeline-clean-run-wf_proj_a_live")!.click();
        findButtonsByText(findByTestId(container, "worktree-orphans-tedcub")!, "安全清理")[0].click();
      });
      assert.equal(deferredResponses.length, 2);

      await act(async () => {
        projectSelect.value = "tedcub";
        projectSelect.dispatchEvent(new MiniEvent("change", { bubbles: true }));
      });
      assert.equal(deferredResponses[0].signal?.aborted, true, "finalize request signal must abort on All -> Project A");
      assert.equal(deferredResponses[1].signal?.aborted, true, "orphan request signal must abort on All -> Project A");

      await act(async () => {
        for (const pending of deferredResponses.splice(0)) {
          pending.resolve(new Response());
        }
        await Promise.resolve();
      });
      assert.equal(
        findByTestId(container, "timeline-cleanup-confirm-wf_proj_a_live"),
        undefined,
        "late 409 from All must NOT render confirmation after filtering to Project A",
      );
      assert.equal(
        findByTestId(container, "orphan-cleanup-confirm"),
        undefined,
        "late orphan 409 from All must NOT render confirmation after filtering to Project A",
      );
    } finally {
      globalThis.fetch = origFetch;
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
    }
  });
});
