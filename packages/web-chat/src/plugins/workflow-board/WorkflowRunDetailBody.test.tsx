import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type {
  VirtualRoom,
  WorkflowGateChoice,
  WorkflowGateState,
  WorkflowLongTaskRecord,
  WorkflowReviewFinding,
  WorkflowRunState,
  WorkflowStageRuntimeState,
} from "@chat-sop/sop-kernel/types";
import { api } from "../../api";
import { WorkflowOverviewStage } from "../../components/WorkflowOverviewStage";
import { WorkflowBoardTab } from "./WorkflowBoardTab";
import {
  WorkflowRunDetailBody,
  canSubmitForcedCleanup,
  extractCleanupConfirmationWarnings,
} from "./WorkflowRunDetailBody";
import {
  getLongTaskIsolationMode,
  longTaskIsolationBadge,
} from "./workflow-view-helpers";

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
    if (idx === -1) {
      this.childNodes.push(child);
    } else {
      this.childNodes.splice(idx, 0, child);
    }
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

  contains(other: MiniNode | null): boolean {
    let cur: MiniNode | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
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
        for (const fn of Array.from(set)) {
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
    this.childNodes = [];
    if (val) {
      this.appendChild(new MiniText(String(val), this.ownerDocument));
    }
  }
}

class MiniText extends MiniNode {
  nodeValue: string;
  constructor(text: string, doc: MiniDocument) {
    super(3, "#text", doc);
    this.nodeValue = text;
  }
  get textContent(): string {
    return this.nodeValue;
  }
  set textContent(val: string) {
    this.nodeValue = String(val);
  }
}

class MiniComment extends MiniNode {
  data: string;
  constructor(data: string, doc: MiniDocument) {
    super(8, "#comment", doc);
    this.data = data;
  }
  get textContent(): string {
    return "";
  }
}

class MiniElement extends MiniNode {
  tagName: string;
  namespaceURI: string;
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  private _value = "";
  checked = false;
  disabled = false;
  type = "";

  constructor(tagName: string, doc: MiniDocument, ns = "http://www.w3.org/1999/xhtml") {
    super(1, tagName.toUpperCase(), doc);
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = ns;
  }

  get value(): string {
    return this._value;
  }
  set value(val: string) {
    this._value = String(val);
  }

  get className(): string {
    return this.attributes.get("class") ?? "";
  }
  set className(val: string) {
    this.attributes.set("class", val);
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
    if (name === "disabled") this.disabled = true;
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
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
      if (cur instanceof MiniElement && tags.includes(cur.tagName)) {
        return cur;
      }
      cur = cur.parentNode;
    }
    return null;
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  blur() {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = null;
    }
  }
  attachEvent(_eventName: string, _listener: unknown) {}
  detachEvent(_eventName: string, _listener: unknown) {}
  scrollIntoView() {}
  click() {
    if (this.disabled) return;
    this.dispatchEvent(new MiniEvent("click", { bubbles: true, cancelable: true }));
  }
}

class MiniDocument extends MiniNode {
  documentElement: MiniElement;
  body: MiniElement;
  defaultView: Record<string, unknown> = {};
  activeElement: MiniElement | null = null;

  constructor() {
    super(9, "#document", null as unknown as MiniDocument);
    this.ownerDocument = this;
    this.documentElement = new MiniElement("html", this);
    this.body = new MiniElement("body", this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string) {
    return new MiniElement(tag, this);
  }
  createElementNS(ns: string, tag: string) {
    return new MiniElement(tag, this, ns);
  }
  createTextNode(text: string) {
    return new MiniText(text, this);
  }
  createComment(data: string) {
    return new MiniComment(data, this);
  }
}

function findButtonsByText(root: MiniNode, textFragment: string): MiniElement[] {
  const out: MiniElement[] = [];
  const walk = (node: MiniNode) => {
    if (
      node instanceof MiniElement &&
      node.tagName === "BUTTON" &&
      node.textContent.includes(textFragment)
    ) {
      out.push(node);
    }
    for (const child of node.childNodes) walk(child);
  };
  walk(root);
  return out;
}

function findElementsByTag(root: MiniNode, tagName: string): MiniElement[] {
  const target = tagName.toUpperCase();
  const out: MiniElement[] = [];
  const walk = (node: MiniNode) => {
    if (node instanceof MiniElement && node.tagName === target) {
      out.push(node);
    }
    for (const child of node.childNodes) walk(child);
  };
  walk(root);
  return out;
}

function setElementValue(el: MiniElement, nextValue: string) {
  el.focus();
  el.dispatchEvent(new MiniEvent("focusin", { bubbles: true, cancelable: false }));
  const protoSetter = Object.getOwnPropertyDescriptor(MiniElement.prototype, "value")?.set;
  if (protoSetter) {
    protoSetter.call(el, nextValue);
  } else {
    el.value = nextValue;
  }
  el.dispatchEvent(new MiniEvent("input", { bubbles: true, cancelable: true }));
  el.dispatchEvent(new MiniEvent("keyup", { bubbles: true, cancelable: true }));
  el.dispatchEvent(new MiniEvent("change", { bubbles: true, cancelable: true }));
}

function withMiniDom<T>(fn: (doc: MiniDocument, container: MiniElement) => Promise<T>): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const saved = {
    window: g.window,
    document: g.document,
    navigator: g.navigator,
    HTMLElement: g.HTMLElement,
    HTMLIFrameElement: g.HTMLIFrameElement,
    Node: g.Node,
    Element: g.Element,
    Event: g.Event,
    CustomEvent: g.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
  };

  class MiniIFrameElement extends MiniElement {}
  const doc = new MiniDocument();
  const nav = { userAgent: "node-test", language: "zh-CN", languages: ["zh-CN"] };
  const activeTimers = new Set<ReturnType<typeof setInterval>>();
  const win: Record<string, unknown> = {
    document: doc,
    navigator: nav,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    setInterval: (cb: () => void, ms?: number) => {
      const id = setInterval(cb, ms);
      activeTimers.add(id);
      return id;
    },
    clearInterval: (id: ReturnType<typeof setInterval>) => {
      activeTimers.delete(id);
      clearInterval(id);
    },
    HTMLElement: MiniElement,
    HTMLIFrameElement: MiniIFrameElement,
    Element: MiniElement,
    Node: MiniNode,
    Event: MiniEvent,
    CustomEvent: MiniEvent,
    getComputedStyle: () => ({}),
    getSelection: () => ({
      rangeCount: 0,
      anchorNode: null,
      anchorOffset: 0,
      focusNode: null,
      focusOffset: 0,
    }),
  };
  doc.defaultView = win;

  g.window = win;
  g.document = doc;
  try {
    Object.defineProperty(g, "navigator", { value: nav, configurable: true, writable: true });
  } catch {
    // ignore if non-configurable in this runtime
  }
  g.HTMLElement = MiniElement;
  g.HTMLIFrameElement = MiniIFrameElement;
  g.Element = MiniElement;
  g.Node = MiniNode;
  g.Event = MiniEvent;
  g.CustomEvent = MiniEvent;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  const container = doc.createElement("div");
  doc.body.appendChild(container);

  return fn(doc, container).finally(() => {
    for (const id of activeTimers) {
      clearInterval(id);
    }
    activeTimers.clear();
    for (const [key, val] of Object.entries(saved)) {
      if (val === undefined) {
        delete g[key];
      } else {
        try {
          g[key] = val;
        } catch {
          Object.defineProperty(g, key, { value: val, configurable: true, writable: true });
        }
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeStage(
  status: WorkflowStageRuntimeState["status"] = "done",
): WorkflowStageRuntimeState {
  return {
    status,
    activeSubRoomId: null,
    supersededSubRoomIds: [],
    attempts: [],
    latestOutputExcerpt: null,
  };
}

function makeCleanableRun(runId: string, task: string, updatedAt: string): WorkflowRunState {
  return {
    schemaVersion: 1,
    runId,
    revision: 1,
    projectRoomId: "room_proj_1",
    projectSlug: "tedcub",
    projectRoot: "/tmp/tedcub",
    profileName: "default",
    task,
    options: {
      skipFrontend: false,
      skipBackend: false,
      useWorktree: true,
      baseRef: "main",
      maxRounds: 5,
      gateMode: "bot-auto",
    },
    status: "awaiting_final_review",
    currentStage: "summary",
    currentRound: 1,
    autoRoundsUsed: 0,
    worktrees: {
      backend: {
        path: `/tmp/wt/${runId}/backend`,
        branch: `tedcub/wf-${runId}-backend`,
        baseCommit: "abc1234",
        status: "active",
      },
      frontend: {
        path: `/tmp/wt/${runId}/frontend`,
        branch: `tedcub/wf-${runId}-frontend`,
        baseCommit: "abc1234",
        status: "active",
      },
    },
    stages: {
      research: makeStage("done"),
      backend: makeStage("done"),
      frontend: makeStage("done"),
      review: makeStage("done"),
      summary: makeStage("done"),
    },
    reviews: [],
    activeGate: null,
    gateDecisions: [],
    finalReview: {
      summarySubRoomId: null,
      summaryExcerpt: `Summary for ${runId}`,
      overlappingFiles: [],
      finalizedBy: null,
      finalizedAt: null,
    },
    createdAt: updatedAt,
    updatedAt,
  };
}

const PROJECT_ROOM: VirtualRoom = {
  id: "room_proj_1",
  name: "tedcub · 项目 bot",
  description: "Project room",
  icon: "🚀",
  kind: "direct",
  personas: [],
  activePersonaId: "p1",
  activeSegmentId: "seg_001",
  segments: [],
  runState: {
    activeSopName: "default",
    goal: "test",
    status: "idle",
    currentStep: "ready",
    steps: [],
    lastDecision: "",
    updatedAt: "2026-12-17T08:00:00.000Z",
  },
  assets: [],
  createdAt: "2026-12-17T08:00:00.000Z",
  updatedAt: "2026-12-17T08:00:00.000Z",
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("canSubmitForcedCleanup and extractCleanupConfirmationWarnings enforce strict runId binding", () => {
  assert.equal(canSubmitForcedCleanup("wf_b", null), false);
  assert.equal(
    canSubmitForcedCleanup("wf_b", { runId: "wf_a", warnings: ["A dirty"] }),
    false,
  );
  assert.equal(
    canSubmitForcedCleanup("wf_b", { runId: "wf_b", warnings: ["B dirty"] }, "wf_a"),
    false,
  );
  assert.equal(
    canSubmitForcedCleanup("wf_b", { runId: "wf_b", warnings: ["B dirty"] }, "wf_b"),
    true,
  );

  const fromJson = extractCleanupConfirmationWarnings(
    new Error(
      JSON.stringify({
        ok: false,
        requiresConfirmation: true,
        warnings: ["backend 有 2 个未提交文件"],
      }),
    ),
  );
  assert.deepEqual(fromJson, ["backend 有 2 个未提交文件"]);

  const fromText = extractCleanupConfirmationWarnings(
    new Error("检测到未提交/未合并改动，禁止直接清理"),
  );
  assert.deepEqual(fromText, ["检测到未提交/未合并改动，禁止直接清理"]);

  assert.equal(extractCleanupConfirmationWarnings(new Error("network timeout")), null);
});

test("WorkflowBoardTab isolates detail instances: delayed 409 from A after switching to B never surfaces A warnings or allows forced cleanup on B", async () => {
  await withMiniDom(async (_doc, container) => {
    const runA = makeCleanableRun("wf_run_aaaa", "Task A", "2026-12-17T10:00:00.000Z");
    const runB = makeCleanableRun("wf_run_bbbb", "Task B", "2026-12-17T09:00:00.000Z");

    const finalizeCalls: Array<{ runId: string; body: Record<string, unknown> }> = [];
    let resolveRunACleanup!: (res: Response) => void;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/workflows/profiles")) {
        return new Response(
          JSON.stringify({ profiles: { active: "default", profiles: { default: {} } } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      const match = url.match(/\/api\/workflows\/runs\/([^/]+)\/finalize$/);
      if (match) {
        const runId = decodeURIComponent(match[1]);
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        finalizeCalls.push({ runId, body });

        if (runId === "wf_run_aaaa") {
          return await new Promise<Response>((resolve) => {
            resolveRunACleanup = resolve;
          });
        }
        if (runId === "wf_run_bbbb") {
          if (!body.force) {
            return new Response(
              JSON.stringify({
                ok: false,
                requiresConfirmation: true,
                message: "B 存在未提交/未合并改动",
                warnings: ["B-UNCOMMITTED-WARNING"],
              }),
              { status: 409, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({ ok: true, message: "已强制清理 B worktree" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          <WorkflowBoardTab
            activeRoom={PROJECT_ROOM}
            allRooms={[PROJECT_ROOM]}
            workflowRuns={[runA, runB]}
            liveStageByKey={{}}
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {}}
          />,
        );
      });

      // Initially showing runA (newer awaiting_final_review)
      assert.ok(container.textContent.includes("wf_run_aaaa"));

      // 1. Trigger cleanup_worktrees on A (request stays inflight)
      const cleanupBtnA = findButtonsByText(container, "清理 worktree")[0];
      assert.ok(cleanupBtnA, "expected cleanup button on run A");
      await act(async () => {
        cleanupBtnA.click();
      });
      assert.equal(finalizeCalls.length, 1);
      assert.equal(finalizeCalls[0].runId, "wf_run_aaaa");
      assert.equal(finalizeCalls[0].body.action, "cleanup_worktrees");
      assert.notEqual(finalizeCalls[0].body.force, true);

      // 2. Switch to runB BEFORE A's 409 response arrives
      const switchToBBtn = findButtonsByText(container, "Task B")[0];
      assert.ok(switchToBBtn, "expected switcher button for run B");
      await act(async () => {
        switchToBBtn.click();
      });
      assert.ok(container.textContent.includes("wf_run_bbbb"));

      // 3. Now resolve A's delayed 409 confirmation response
      await act(async () => {
        resolveRunACleanup(
          new Response(
            JSON.stringify({
              ok: false,
              requiresConfirmation: true,
              message: "A 存在未提交/未合并改动",
              warnings: ["A-UNCOMMITTED-WARNING"],
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          ),
        );
        await Promise.resolve();
      });

      // 4. B MUST NOT show A's warning or any forced cleanup confirmation button
      assert.equal(
        container.textContent.includes("A-UNCOMMITTED-WARNING"),
        false,
        "run B must never render run A's delayed warning",
      );
      assert.equal(
        findButtonsByText(container, "强制清理 worktree").length,
        0,
        "run B must not show force-cleanup confirmation from run A",
      );

      // 5. Clicking cleanup on B MUST first send an unforced pre-check for B
      const cleanupBtnB = findButtonsByText(container, "清理 worktree")[0];
      assert.ok(cleanupBtnB, "expected cleanup button on run B");
      await act(async () => {
        cleanupBtnB.click();
      });

      assert.equal(finalizeCalls.length, 2);
      assert.equal(finalizeCalls[1].runId, "wf_run_bbbb");
      assert.equal(finalizeCalls[1].body.action, "cleanup_worktrees");
      assert.notEqual(
        finalizeCalls[1].body.force,
        true,
        "first cleanup call for run B must NOT have force=true",
      );

      // B now shows B's own warning
      assert.ok(container.textContent.includes("B-UNCOMMITTED-WARNING"));

      // 6. Only after B's own warning appears can force=true be submitted for B
      const forceBtnB = findButtonsByText(container, "强制清理 worktree")[0];
      assert.ok(forceBtnB, "expected force cleanup confirm button for run B");
      await act(async () => {
        forceBtnB.click();
      });

      assert.equal(finalizeCalls.length, 3);
      assert.equal(finalizeCalls[2].runId, "wf_run_bbbb");
      assert.equal(finalizeCalls[2].body.force, true);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      globalThis.fetch = origFetch;
    }
  });
});

test("WorkflowRunDetailBody guards against delayed 409 even when parent reuses the same component instance without key", async () => {
  await withMiniDom(async (_doc, container) => {
    const runA = makeCleanableRun("wf_reuse_a", "Reuse A", "2026-12-17T10:00:00.000Z");
    const runB = makeCleanableRun("wf_reuse_b", "Reuse B", "2026-12-17T09:00:00.000Z");

    const finalizeCalls: Array<{ runId: string; body: Record<string, unknown> }> = [];
    let resolveRunA!: (res: Response) => void;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const match = url.match(/\/api\/workflows\/runs\/([^/]+)\/finalize$/);
      if (match) {
        const runId = decodeURIComponent(match[1]);
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        finalizeCalls.push({ runId, body });
        if (runId === "wf_reuse_a") {
          return await new Promise<Response>((resolve) => {
            resolveRunA = resolve;
          });
        }
        return new Response(
          JSON.stringify({
            ok: false,
            requiresConfirmation: true,
            message: "B 存在未提交/未合并改动",
            warnings: ["REUSE-B-WARNING"],
          }),
          { status: 409, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          <WorkflowRunDetailBody
            run={runA}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {}}
          />,
        );
      });

      const cleanupBtnA = findButtonsByText(container, "清理 worktree")[0];
      await act(async () => {
        cleanupBtnA.click();
      });

      // Re-render SAME instance with runB (intentionally omitting key)
      await act(async () => {
        root!.render(
          <WorkflowRunDetailBody
            run={runB}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {}}
          />,
        );
      });

      // Resolve A's delayed 409
      await act(async () => {
        resolveRunA(
          new Response(
            JSON.stringify({
              ok: false,
              requiresConfirmation: true,
              message: "A 存在未提交/未合并改动",
              warnings: ["REUSE-A-WARNING"],
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          ),
        );
        await Promise.resolve();
      });

      assert.equal(container.textContent.includes("REUSE-A-WARNING"), false);
      assert.equal(findButtonsByText(container, "强制清理 worktree").length, 0);

      // B's cleanup button is enabled (not stuck busy from A) and sends unforced check for B
      const cleanupBtnB = findButtonsByText(container, "清理 worktree")[0];
      assert.equal(cleanupBtnB.disabled, false);
      await act(async () => {
        cleanupBtnB.click();
      });

      assert.equal(finalizeCalls.length, 2);
      assert.equal(finalizeCalls[1].runId, "wf_reuse_b");
      assert.notEqual(finalizeCalls[1].body.force, true);
      assert.ok(container.textContent.includes("REUSE-B-WARNING"));
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      globalThis.fetch = origFetch;
    }
  });
});

test("jsonFetch extracts human-readable message on 409 pause conflict while preserving structured payload for cleanup warnings", async () => {
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: false,
          message: "当前状态为 paused，仅 running 状态支持暂停",
        }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch;

    await assert.rejects(
      () => api.pauseWorkflowRun("wf_conflict_1", "paused_by_user"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, "当前状态为 paused，仅 running 状态支持暂停");
        assert.equal(err.message.includes("{"), false);
        return true;
      },
    );

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: false,
          requiresConfirmation: true,
          message: "检测到未提交改动",
          warnings: ["backend 存在未提交改动", "frontend 存在未合并提交"],
        }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch;

    let caughtErr: unknown = null;
    try {
      await api.finalizeWorkflowRun("wf_conflict_2", { action: "cleanup_worktrees" });
    } catch (err) {
      caughtErr = err;
    }
    assert.ok(caughtErr instanceof Error);
    assert.equal(caughtErr.message, "检测到未提交改动");
    assert.deepEqual(extractCleanupConfirmationWarnings(caughtErr), [
      "backend 存在未提交改动",
      "frontend 存在未合并提交",
    ]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// Host Verification Gate & Direct Re-Review Regressions
// ---------------------------------------------------------------------------

function makeHostVerificationRun(overrides?: {
  runId?: string;
  gateId?: string;
  task?: string;
  humanOnly?: boolean;
  used?: number;
  max?: number;
  remaining?: number;
  allowedChoices?: string[];
  gateKind?: string;
  gateMode?: "bot-auto" | "human";
}): WorkflowRunState {
  const runId = overrides?.runId ?? "wf_host_ver_1";
  const gateId = overrides?.gateId ?? "gate-r12";
  const used = overrides?.used ?? 1;
  const max = overrides?.max ?? 3;
  const remaining = overrides?.remaining ?? Math.max(0, max - used);
  const humanOnly = overrides?.humanOnly ?? false;
  const gateKind = overrides?.gateKind ?? "host_verification";
  const allowedChoices = overrides?.allowedChoices ?? [
    "re-review",
    "summarize",
    "stop",
    "instruct-backend",
    "instruct-frontend",
  ];

  const base = makeCleanableRun(runId, overrides?.task ?? "GPU 实机验证任务", "2026-12-18T08:40:00.000Z");
  const envFinding: WorkflowReviewFinding = {
    severity: "P1",
    owner: "backend",
    location: "evaluation/run_qwen4_nvfp4_regression.py",
    problem: "沙盒缺少 /dev/nvidia*，待宿主机补齐真机评测回执",
    suggestion: "在宿主机运行评测并将 result.json 路径填入直接复审说明",
    category: "environment_blocker" as WorkflowReviewFinding["category"],
    introducedInRound: false,
  };

  return {
    ...base,
    options: {
      ...base.options,
      gateMode: overrides?.gateMode ?? "bot-auto",
      ...({ maxBotAutoHostReReviews: max } as Record<string, unknown>),
    },
    status: "waiting_gate",
    currentStage: "review",
    currentRound: 2,
    operationalCounters: {
      botAutoHandoffRetriesUsed: 0,
      botAutoLongTaskContinuesUsed: 0,
      ...({ botAutoHostReReviewsUsed: used } as Record<string, unknown>),
    },
    reviews: [
      {
        round: 2,
        subRoomId: "sub_rev_2",
        verdict: "CHANGES_REQUESTED",
        summary: "代码无缺陷，仅待宿主机真机验证证据",
        contractCheck: "OK",
        findings: [envFinding],
        requiredChecks: ["nvidia-smi & qwen4 regression"],
        blockingCount: 1,
        noteCount: 0,
        recordedAt: "2026-12-18T08:40:00.000Z",
      },
    ],
    activeGate: {
      gateId,
      gateKind: gateKind as WorkflowGateState["gateKind"],
      round: 2,
      reason: "代码已收敛，仅剩宿主机验证阻塞",
      humanOnly,
      recommendedChoice: "re-review" as WorkflowGateState["recommendedChoice"],
      allowedChoices: allowedChoices as WorkflowGateState["allowedChoices"],
      summary: "仅环境阻塞",
      blockingCount: 1,
      noteCount: 0,
      openedAt: "2026-12-18T08:40:00.000Z",
      authority: {
        gateMode: overrides?.gateMode ?? "bot-auto",
        authority: humanOnly ? "human" : "project-bot",
        mustEscalateToHuman: humanOnly,
        escalationReasons: humanOnly ? ["项目 bot 自主宿主复审次数已达上限（3/3）"] : [],
        allowedBotChoices: humanOnly
          ? []
          : (["re-review"] as ReadonlyArray<WorkflowGateChoice | "re-review"> as WorkflowGateState["allowedChoices"]),
        recommendedAction: "re-review",
        recommendedReason: "补齐宿主机回执后直接复审",
        ...({
          botAutoHostReReviewsUsed: used,
          maxBotAutoHostReReviews: max,
          botAutoHostReReviewsRemaining: remaining,
        } as Record<string, unknown>),
      },
    },
  };
}

test("WorkflowRunDetailBody renders host_verification hint, quota, suppresses fix-all, enforces evidence, and prevents duplicate re-review submit", async () => {
  await withMiniDom(async (_doc, container) => {
    // Intentionally include malformed "fix-all" in allowedChoices to verify UI never renders it on host_verification
    const run = makeHostVerificationRun({
      used: 1,
      max: 3,
      remaining: 2,
      humanOnly: false,
      allowedChoices: ["re-review", "fix-all", "summarize", "instruct-backend", "stop"],
    });

    const gateCalls: Array<{ runId: string; body: Record<string, unknown> }> = [];
    let resolveGateReq!: (res: Response) => void;
    let refreshCount = 0;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const match = url.match(/\/api\/workflows\/runs\/([^/]+)\/gate$/);
      if (match) {
        gateCalls.push({
          runId: decodeURIComponent(match[1]),
          body: JSON.parse(String(init?.body || "{}")) as Record<string, unknown>,
        });
        return await new Promise<Response>((resolve) => {
          resolveGateReq = resolve;
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          <WorkflowRunDetailBody
            run={run}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {
              refreshCount += 1;
            }}
          />,
        );
      });

      // Dedicated hint, quota, and environment_blocker label
      assert.ok(
        container.textContent.includes("代码已就绪，仅待宿主机或外部验证证据"),
        "expected dedicated host verification hint",
      );
      assert.ok(container.textContent.includes("1/3"), "expected bot re-review used/max count");
      assert.ok(container.textContent.includes("环境阻塞"), "expected environment_blocker badge");

      // Never render fix-all even if malformed allowedChoices includes it
      assert.equal(
        findButtonsByText(container, "按全部问题再修一轮").length,
        0,
        "host_verification gate must never render fix-all",
      );

      // Confirm button disabled when evidence is blank or whitespace
      const confirmBtn = findButtonsByText(container, "确认直接复审")[0];
      assert.ok(confirmBtn, "expected confirm re-review button");
      assert.equal(confirmBtn.disabled, true, "confirm button must be disabled when blank");

      const textarea = findElementsByTag(container, "textarea")[0];
      assert.ok(textarea, "expected host verification evidence textarea");

      await act(async () => {
        setElementValue(textarea, "   \n  ");
      });
      assert.equal(confirmBtn.disabled, true, "confirm button must remain disabled for whitespace");
      await act(async () => {
        confirmBtn.click();
      });
      assert.equal(gateCalls.length, 0, "blank evidence must never fire gate request");

      // Fill valid evidence and click confirm twice while inflight
      await act(async () => {
        setElementValue(textarea, "  宿主机回执位于 evidence/qwen4.json，指标全绿  ");
      });
      assert.equal(confirmBtn.disabled, false);

      await act(async () => {
        confirmBtn.click();
      });
      assert.equal(gateCalls.length, 1);
      assert.equal(confirmBtn.disabled, true, "confirm button must disable while submitting");

      await act(async () => {
        confirmBtn.click();
      });
      assert.equal(gateCalls.length, 1, "double click while inflight must not duplicate submit");

      assert.equal(gateCalls[0].runId, "wf_host_ver_1");
      assert.deepEqual(gateCalls[0].body, {
        gateId: "gate-r12",
        choice: "re-review",
        decidedBy: "human",
        reason: "宿主机回执位于 evidence/qwen4.json，指标全绿",
      });

      // Resolve success
      await act(async () => {
        resolveGateReq(
          new Response(
            JSON.stringify({ ok: true, statusCode: 200, message: "已触发新一轮独立复审" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
        await Promise.resolve();
      });
      assert.equal(refreshCount, 1);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      globalThis.fetch = origFetch;
    }
  });
});

test("WorkflowRunDetailBody shows human takeover, preserves input on 400, and refreshes on 403/404/409", async () => {
  await withMiniDom(async (_doc, container) => {
    const run = makeHostVerificationRun({
      used: 3,
      max: 3,
      remaining: 0,
      humanOnly: true,
    });

    let nextResponse: { status: number; body: Record<string, unknown> } = {
      status: 400,
      body: { ok: false, statusCode: 400, message: "回执摘要格式不完整" },
    };
    let fetchCount = 0;
    let refreshCount = 0;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      return new Response(JSON.stringify(nextResponse.body), {
        status: nextResponse.status,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          <WorkflowRunDetailBody
            run={run}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {
              refreshCount += 1;
            }}
          />,
        );
      });

      assert.ok(container.textContent.includes("3/3"));
      assert.ok(container.textContent.includes("主人接管"), "expected human takeover label");

      const textarea = findElementsByTag(container, "textarea")[0];
      const confirmBtn = findButtonsByText(container, "确认直接复审")[0];
      await act(async () => {
        setElementValue(textarea, "宿主机已完成测试 evidence/log.txt");
      });

      // 400: displays error, preserves input, no refresh, no auto-retry
      await act(async () => {
        confirmBtn.click();
      });
      assert.equal(fetchCount, 1);
      assert.equal(refreshCount, 0);
      assert.ok(container.textContent.includes("回执摘要格式不完整"));
      assert.equal(textarea.value, "宿主机已完成测试 evidence/log.txt");

      // 403: displays backend reason, refreshes once, no auto-retry
      nextResponse = {
        status: 403,
        body: { ok: false, statusCode: 403, message: "越权或需主人接管" },
      };
      await act(async () => {
        confirmBtn.click();
      });
      assert.equal(fetchCount, 2);
      assert.equal(refreshCount, 1);
      assert.ok(container.textContent.includes("越权或需主人接管"));

      // 409: displays backend reason, refreshes once, preserves input on same gate, no auto-retry
      nextResponse = {
        status: 409,
        body: { ok: false, statusCode: 409, message: "关口已变更或重复提交，请核对最新状态" },
      };
      await act(async () => {
        confirmBtn.click();
      });
      assert.equal(fetchCount, 3);
      assert.equal(refreshCount, 2);
      assert.ok(container.textContent.includes("关口已变更或重复提交，请核对最新状态"));
      assert.equal(textarea.value, "宿主机已完成测试 evidence/log.txt");

      nextResponse = {
        status: 404,
        body: { ok: false, statusCode: 404, message: "未找到当前工作流" },
      };
      await act(async () => {
        confirmBtn.click();
      });
      assert.equal(fetchCount, 4);
      assert.equal(refreshCount, 3);
      assert.ok(container.textContent.includes("未找到当前工作流"));
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      globalThis.fetch = origFetch;
    }
  });
});

test("WorkflowRunDetailBody isolates evidence draft and async responses by runId + gateId", async () => {
  await withMiniDom(async (_doc, container) => {
    const runGate1 = makeHostVerificationRun({ runId: "wf_iso_1", gateId: "gate-r11" });
    const runGate2 = makeHostVerificationRun({ runId: "wf_iso_1", gateId: "gate-r12" });

    let resolveGate1!: (res: Response) => void;
    let refreshCount = 0;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      return await new Promise<Response>((resolve) => {
        resolveGate1 = resolve;
      });
    }) as typeof fetch;

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          <WorkflowRunDetailBody
            run={runGate1}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {
              refreshCount += 1;
            }}
          />,
        );
      });

      const textarea1 = findElementsByTag(container, "textarea")[0];
      const confirmBtn1 = findButtonsByText(container, "确认直接复审")[0];
      await act(async () => {
        setElementValue(textarea1, "gate-r11 的旧证据");
      });
      await act(async () => {
        confirmBtn1.click();
      });

      // Switch to new gateId on the SAME runId while gate-r11 request is inflight
      await act(async () => {
        root!.render(
          <WorkflowRunDetailBody
            run={runGate2}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {
              refreshCount += 1;
            }}
          />,
        );
      });

      // Draft MUST be cleared on gate switch
      const textarea2 = findElementsByTag(container, "textarea")[0];
      assert.equal(textarea2.value, "", "switching gateId must clear old evidence draft");

      // Type new draft for gate-r12
      await act(async () => {
        setElementValue(textarea2, "gate-r12 的新证据");
      });

      // Resolve a 404 for the obsolete gate after switching to its replacement.
      await act(async () => {
        resolveGate1(
          new Response(
            JSON.stringify({ ok: false, statusCode: 404, message: "STALE-GATE-R11-ERROR" }),
            { status: 404, headers: { "Content-Type": "application/json" } },
          ),
        );
        await Promise.resolve();
      });

      // Stale response from gate-r11 must be ignored completely
      assert.equal(container.textContent.includes("STALE-GATE-R11-ERROR"), false);
      assert.equal(refreshCount, 0);
      assert.equal(textarea2.value, "gate-r12 的新证据");
      const confirmBtn2 = findButtonsByText(container, "确认直接复审")[0];
      assert.equal(confirmBtn2.disabled, false);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      globalThis.fetch = origFetch;
    }
  });
});

test("Ordinary review gates keep fix-all and never render host_verification hint or re-review", async () => {
  await withMiniDom(async (_doc, container) => {
    const ordinaryRun = makeHostVerificationRun({
      runId: "wf_norm_1",
      gateId: "gate-r1",
      gateKind: "review",
      allowedChoices: ["fix-all", "re-review", "summarize", "stop"],
    });

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          <WorkflowRunDetailBody
            run={ordinaryRun}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {}}
          />,
        );
      });

      assert.equal(
        container.textContent.includes("代码已就绪，仅待宿主机或外部验证证据"),
        false,
      );
      assert.equal(findButtonsByText(container, "按全部问题再修一轮").length, 1);
      assert.equal(findButtonsByText(container, "直接复审").length, 0);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
    }
  });
});

test("WorkflowBoardTab switcher shows host-verification badge and WorkflowOverviewStage collapsed card opens and focuses evidence input", async () => {
  await withMiniDom(async (doc, container) => {
    const hostRun = makeHostVerificationRun({
      runId: "wf_ov_host",
      gateId: "gate-r3",
      task: "宿主机评测工作流",
      used: 2,
      max: 3,
      remaining: 1,
      humanOnly: false,
    });
    const normalGateRun = makeHostVerificationRun({
      runId: "wf_ov_norm",
      gateId: "gate-r1",
      task: "常规代码审阅关口",
      gateKind: "review",
      humanOnly: true,
      allowedChoices: ["fix-all", "stop"],
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ profiles: { active: "default", profiles: { default: {} } } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    let root: Root | null = null;
    try {
      // 1. Check WorkflowBoardTab run switcher hint
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          <WorkflowBoardTab
            activeRoom={PROJECT_ROOM}
            allRooms={[PROJECT_ROOM]}
            workflowRuns={[hostRun]}
            liveStageByKey={{}}
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {}}
          />,
        );
      });
      const switcherBtn = findButtonsByText(container, "宿主机评测工作流")[0];
      assert.ok(switcherBtn, "expected switcher button for host_verification run");
      assert.ok(
        switcherBtn.textContent.includes("待宿主验证"),
        "expected host verification waiting badge in board run switcher",
      );

      // 2. Check WorkflowOverviewStage collapsed card hint + expand & focus evidence input
      await act(async () => {
        root!.render(
          <WorkflowOverviewStage
            workflowRuns={[hostRun, normalGateRun]}
            liveStageByKey={{}}
            rooms={[PROJECT_ROOM]}
            onRefreshRuns={async () => {}}
            onOpenProjectRoom={() => {}}
            onOpenStageSubRoom={() => {}}
          />,
        );
      });

      // Collapsed card displays dedicated host verification hint and quota before expanding
      assert.ok(container.textContent.includes("代码已就绪，仅待宿主机或外部验证证据"));
      assert.ok(container.textContent.includes("2/3"));
      // Normal gate keeps generic "处理关口" button; host verification gate shows dedicated button
      assert.equal(findButtonsByText(container, "处理关口").length, 1);
      const hostQuickBtn = findButtonsByText(container, "提交证据并复审")[0];
      assert.ok(hostQuickBtn, "expected host verification quick action button on overview card");

      // Click quick action button -> expands card and focuses evidence textarea
      await act(async () => {
        hostQuickBtn.click();
      });

      const evidenceTextareas = findElementsByTag(container, "textarea");
      assert.equal(evidenceTextareas.length, 1, "expected evidence textarea after expanding");
      assert.equal(
        doc.activeElement,
        evidenceTextareas[0],
        "clicking host verification quick action must focus evidence textarea",
      );
      assert.equal(findButtonsByText(container, "按全部问题再修一轮").length, 0);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      globalThis.fetch = origFetch;
    }
  });
});

type LongTaskRecordWithIsolation = WorkflowLongTaskRecord & {
  isolationMode?: "bwrap" | "host-native";
};

function makeLongTask(
  overrides: Partial<LongTaskRecordWithIsolation> & Pick<WorkflowLongTaskRecord, "taskId">,
): LongTaskRecordWithIsolation {
  return {
    runId: "wf_lt_1",
    stage: "backend",
    command: "python3 bench.py",
    cwd: "/tmp/wt/wf_lt_1/backend",
    launchMode: "systemd-user",
    unitName: "tedcub-wf-lt-1.service",
    logPath: "/tmp/wf_lt_1/longtasks/lt.log",
    metaPath: "/tmp/wf_lt_1/longtasks/lt.meta.json",
    status: "running",
    exitCode: null,
    ownedByRun: true,
    startedAt: "2026-12-18T11:55:00.000Z",
    completedAt: null,
    ...overrides,
  };
}

function findElementByTestId(root: MiniNode, testId: string): MiniElement | null {
  let found: MiniElement | null = null;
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

test("longTaskIsolationBadge resolves host-native, explicit bwrap, and legacy omitted records", () => {
  const hostNativeTask = makeLongTask({
    taskId: "lt-host",
    launchMode: "detached",
    isolationMode: "host-native",
  });
  const bwrapTask = makeLongTask({
    taskId: "lt-bwrap",
    launchMode: "systemd-user",
    isolationMode: "bwrap",
  });
  const legacyTask = makeLongTask({
    taskId: "lt-legacy",
    launchMode: "systemd-user",
  });

  assert.equal(getLongTaskIsolationMode(hostNativeTask), "host-native");
  assert.deepEqual(longTaskIsolationBadge(hostNativeTask), {
    mode: "host-native",
    label: "宿主机直跑",
    className: "bg-amber-100 text-amber-800",
    title: "隔离模式：宿主机直跑 (host-native)",
  });

  assert.equal(getLongTaskIsolationMode(bwrapTask), "bwrap");
  assert.deepEqual(longTaskIsolationBadge(bwrapTask), {
    mode: "bwrap",
    label: "bwrap 沙盒",
    className: "bg-slate-100 text-slate-600",
    title: "隔离模式：bwrap 沙盒 (bwrap)",
  });

  assert.equal(getLongTaskIsolationMode(legacyTask), "bwrap");
  assert.deepEqual(longTaskIsolationBadge(legacyTask), {
    mode: "bwrap",
    label: "bwrap 沙盒",
    className: "bg-slate-100 text-slate-600",
    title: "隔离模式：bwrap 沙盒 (bwrap)",
  });
});

test("WorkflowRunDetailBody renders isolation badges for host-native, bwrap, and legacy long tasks without guessing from hostAccess", async () => {
  await withMiniDom(async (_doc, container) => {
    const baseRun = makeCleanableRun("wf_lt_1", "真机压测长任务展示", "2026-12-18T12:00:00.000Z");
    const runWithTasks: WorkflowRunState = {
      ...baseRun,
      status: "running",
      currentStage: "dev",
      options: {
        ...baseRun.options,
        hostAccess: true,
      },
      longTasks: [
        makeLongTask({
          taskId: "lt-host-gpu",
          stage: "backend",
          launchMode: "systemd-user",
          unitName: "tedcub-wf-host-gpu.service",
          status: "running",
          isolationMode: "host-native",
        }),
        makeLongTask({
          taskId: "lt-bwrap-unit",
          stage: "frontend",
          launchMode: "detached",
          unitName: undefined,
          pid: 4242,
          status: "done",
          exitCode: 0,
          isolationMode: "bwrap",
        }),
        makeLongTask({
          taskId: "lt-legacy-no-mode",
          stage: "backend",
          launchMode: "systemd-user",
          unitName: "tedcub-wf-legacy.service",
          status: "failed",
          exitCode: 1,
          processLostCount: 2,
        }),
      ],
    };

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          <WorkflowRunDetailBody
            run={runWithTasks}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {}}
          />,
        );
      });

      assert.ok(container.textContent.includes("受管长任务 (3)"));

      const hostBadge = findElementByTestId(container, "longtask-isolation-lt-host-gpu");
      assert.ok(hostBadge, "expected isolation badge for host-native task");
      assert.equal(hostBadge.textContent, "宿主机直跑");
      assert.ok(hostBadge.className.includes("bg-amber-100"));
      assert.ok(hostBadge.className.includes("text-amber-800"));

      const bwrapBadge = findElementByTestId(container, "longtask-isolation-lt-bwrap-unit");
      assert.ok(bwrapBadge, "expected isolation badge for bwrap task");
      assert.equal(bwrapBadge.textContent, "bwrap 沙盒");
      assert.ok(bwrapBadge.className.includes("bg-slate-100"));
      assert.ok(bwrapBadge.className.includes("text-slate-600"));

      // Even with run.options.hostAccess === true and systemd-user launchMode, omitted isolationMode must display bwrap 沙盒
      const legacyBadge = findElementByTestId(container, "longtask-isolation-lt-legacy-no-mode");
      assert.ok(legacyBadge, "expected fallback isolation badge for legacy task");
      assert.equal(legacyBadge.textContent, "bwrap 沙盒");
      assert.ok(legacyBadge.className.includes("bg-slate-100"));
      assert.ok(legacyBadge.className.includes("text-slate-600"));

      // Existing status, exitCode, unitName, pid, and processLostCount details remain intact
      assert.ok(container.textContent.includes("systemd: tedcub-wf-host-gpu.service"));
      assert.ok(container.textContent.includes("detached pid=4242"));
      assert.ok(container.textContent.includes("done (exit=0)"));
      assert.ok(container.textContent.includes("failed (exit=1)"));
      assert.ok(container.textContent.includes("失联探针 2"));

      // Empty longTasks hides the managed long tasks card
      await act(async () => {
        root!.render(
          <WorkflowRunDetailBody
            run={{ ...runWithTasks, longTasks: [] }}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {}}
          />,
        );
      });
      assert.equal(container.textContent.includes("受管长任务"), false);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
    }
  });
});

test("WorkflowRunDetailBody probes managed long tasks with server tasks schema, guards busy state, handles errors, and ignores stale run responses", async () => {
  await withMiniDom(async (_doc, container) => {
    const baseRunA = makeCleanableRun("wf_probe_a", "探活测试 A", "2026-12-18T12:00:00.000Z");
    const runA: WorkflowRunState = {
      ...baseRunA,
      status: "running",
      currentStage: "dev",
      longTasks: [
        makeLongTask({
          runId: "wf_probe_a",
          taskId: "lt-probe-a",
          isolationMode: "host-native",
        }),
      ],
    };
    const baseRunB = makeCleanableRun("wf_probe_b", "探活测试 B", "2026-12-18T12:01:00.000Z");
    const runB: WorkflowRunState = {
      ...baseRunB,
      status: "running",
      currentStage: "dev",
      longTasks: [
        makeLongTask({
          runId: "wf_probe_b",
          taskId: "lt-probe-b",
          isolationMode: "bwrap",
        }),
      ],
    };

    const origFetch = globalThis.fetch;
    const fetchedUrls: string[] = [];
    let resolveProbe!: (res: Response) => void;
    let mode: "ok" | "error" | "deferred" = "ok";

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (mode === "error") {
        return new Response(JSON.stringify({ ok: false, error: "探活服务暂时不可用" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (mode === "deferred") {
        return new Promise<Response>((resolve) => {
          resolveProbe = resolve;
        });
      }
      return new Response(
        JSON.stringify({
          ok: true,
          statusCode: 200,
          tasks: runA.longTasks,
          run: runA,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    let refreshCount = 0;
    const notices: string[] = [];
    let root: Root | null = null;
    try {
      // 1. Direct API contract check: response uses `tasks` and required `statusCode: number` without requiring `message`
      const directResult = await api.probeWorkflowLongTasks("wf_probe_a");
      const statusCode: number = directResult.statusCode;
      assert.equal(directResult.ok, true);
      assert.equal(statusCode, 200);
      assert.equal(directResult.tasks.length, 1);
      assert.equal(directResult.tasks[0]?.taskId, "lt-probe-a");

      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          <WorkflowRunDetailBody
            run={runA}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {
              refreshCount += 1;
            }}
            onNotice={(msg) => notices.push(msg)}
          />,
        );
      });

      // 2. Click probe button -> refreshes run
      const probeBtn = findButtonsByText(container, "立即探活")[0];
      assert.ok(probeBtn, "expected probe button");
      await act(async () => {
        probeBtn.click();
      });
      assert.equal(refreshCount, 1);
      assert.equal(fetchedUrls[fetchedUrls.length - 1], "/api/workflows/runs/wf_probe_a/longtasks");
      assert.equal(probeBtn.disabled, false);

      // 3. Error path -> invokes onNotice and re-enables button
      mode = "error";
      await act(async () => {
        probeBtn.click();
      });
      assert.equal(notices.length, 1);
      assert.ok(notices[0].includes("探活服务暂时不可用"));
      assert.equal(probeBtn.disabled, false);

      // 4. In-flight busy state + stale response guard after switching run
      mode = "deferred";
      await act(async () => {
        probeBtn.click();
      });
      assert.equal(probeBtn.disabled, true);
      assert.equal(probeBtn.getAttribute("aria-busy"), "true");

      await act(async () => {
        root!.render(
          <WorkflowRunDetailBody
            run={runB}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {
              refreshCount += 1;
            }}
            onNotice={(msg) => notices.push(msg)}
          />,
        );
      });

      await act(async () => {
        resolveProbe(
          new Response(
            JSON.stringify({ ok: false, error: "STALE-PROBE-A" }),
            { status: 500, headers: { "Content-Type": "application/json" } },
          ),
        );
        await Promise.resolve();
      });

      assert.equal(refreshCount, 1);
      assert.equal(notices.some((n) => n.includes("STALE-PROBE-A")), false);
      const probeBtnB = findButtonsByText(container, "立即探活")[0];
      assert.equal(probeBtnB.disabled, false);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      globalThis.fetch = origFetch;
    }
  });
});
