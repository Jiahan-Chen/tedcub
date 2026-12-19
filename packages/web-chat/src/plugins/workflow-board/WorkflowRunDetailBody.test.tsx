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
import {
  api,
  type WorkflowBotInterventionRecord,
  type WorkflowBotInterventionTrigger,
  type WorkflowDeliveryState,
} from "../../api";
import { WorkflowOverviewStage } from "../../components/WorkflowOverviewStage";
import { WorkflowBoardTab } from "./WorkflowBoardTab";
import {
  WorkflowRunDetailBody,
  canSubmitForcedCleanup,
} from "./WorkflowRunDetailBody";
import { extractCleanupConfirmation } from "./worktree-cleanup";
import {
  areAllExistingWorktreesMergedCleanable,
  formatBotInterventionBadgeLabel,
  getBotInterventionQuota,
  getGateAllowedChoices,
  getLongTaskIsolationMode,
  longTaskIsolationBadge,
  parseManualMergedCommitsInput,
  shouldRefreshOnDeliveryError,
  validateDeliveryTextInput,
  validateInterventionPrepareInput,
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
  selected = false;
  defaultSelected = false;
  multiple = false;
  type = "";

  constructor(tagName: string, doc: MiniDocument, ns = "http://www.w3.org/1999/xhtml") {
    super(1, tagName.toUpperCase(), doc);
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = ns;
  }

  get options(): MiniElement[] {
    return this.childNodes.filter(
      (child): child is MiniElement => child instanceof MiniElement && child.tagName === "OPTION",
    );
  }

  get value(): string {
    return this._value;
  }
  set value(val: string) {
    this._value = String(val);
    if (this.tagName === "SELECT") {
      for (const opt of this.options) {
        opt.selected = opt.value === this._value;
      }
    }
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
    setTimeout,
    clearTimeout,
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

test("workflow detail title reports clipboard failure and writes the ID only once on success", async () => {
  await withMiniDom(async (_doc, container) => {
    const notices: string[] = [];
    const writes: string[] = [];
    const run = makeCleanableRun("wf_copy", "测试复制", "2026-12-18T08:00:00Z");
    const root = createRoot(container as unknown as Element);
    const navigatorWithClipboard = globalThis.navigator as unknown as {
      clipboard?: { writeText(value: string): Promise<void> };
    };
    try {
      await act(async () => {
        root.render(
          <WorkflowRunDetailBody
            run={run}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {}}
            onNotice={(message) => notices.push(message)}
          />,
        );
      });
      const button = findElementByAriaLabel(container, "复制 Run ID wf_copy");
      assert.ok(button);
      await act(async () => button.click());
      assert.match(notices.at(-1) ?? "", /无法复制/);

      navigatorWithClipboard.clipboard = {
        writeText: async (value) => {
          writes.push(value);
          throw new Error("permission denied");
        },
      };
      await act(async () => button.click());
      assert.match(notices.at(-1) ?? "", /无法复制/);
      assert.deepEqual(writes, ["wf_copy"]);

      navigatorWithClipboard.clipboard = {
        writeText: async (value) => { writes.push(value); },
      };
      await act(async () => button.click());
      assert.match(notices.at(-1) ?? "", /已复制.*wf_copy/);
      assert.deepEqual(writes, ["wf_copy", "wf_copy"]);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

test("cleanup confirmation requires a structured 409 and strictly binds the displayed run and ID", () => {
  const confirmation = { runId: "wf_b", confirmationId: "id-b", warnings: ["B dirty"] };
  assert.equal(canSubmitForcedCleanup("wf_b", null, confirmation), false);
  assert.equal(canSubmitForcedCleanup("wf_a", confirmation, confirmation), false);
  assert.equal(canSubmitForcedCleanup("wf_b", confirmation, { ...confirmation, confirmationId: "old" }), false);
  assert.equal(canSubmitForcedCleanup("wf_b", confirmation, confirmation), true);

  const payload = {
    code: "CONFIRMATION_REQUIRED",
    requiresConfirmation: true,
    confirmationId: "id-b",
    warnings: ["B dirty"],
  };
  assert.deepEqual(extractCleanupConfirmation({ status: 409, payload }), { confirmationId: "id-b", warnings: ["B dirty"] });
  for (const variant of [{ confirmationId: undefined }, { confirmationId: " " }, { warnings: [] },
    { warnings: [1] }, { warnings: [" "] }, { requiresConfirmation: false }, { code: "TARGET_CHANGED" }]) {
    assert.equal(extractCleanupConfirmation({ status: 409, payload: { ...payload, ...variant } }), null);
  }
  assert.equal(extractCleanupConfirmation({ status: 200, payload }), null);
  assert.equal(extractCleanupConfirmation(new Error(JSON.stringify(payload))), null);
  assert.equal(extractCleanupConfirmation(new Error("检测到未提交/未合并改动，禁止直接清理")), null);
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
                code: "CONFIRMATION_REQUIRED",
                confirmationId: "board-b",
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
              code: "CONFIRMATION_REQUIRED",
              confirmationId: "board-a",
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
        forceBtnB.click();
      });

      assert.equal(finalizeCalls.length, 3);
      assert.equal(finalizeCalls[2].runId, "wf_run_bbbb");
      assert.deepEqual(finalizeCalls[2].body, { action: "cleanup_worktrees", force: true, confirmationId: "board-b" });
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
            code: "CONFIRMATION_REQUIRED",
            confirmationId: "reuse-b",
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
              code: "CONFIRMATION_REQUIRED",
              confirmationId: "reuse-a",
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
          code: "CONFIRMATION_REQUIRED",
          confirmationId: "fetch-409",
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
    assert.deepEqual(extractCleanupConfirmation(caughtErr), {
      confirmationId: "fetch-409",
      warnings: ["backend 存在未提交改动", "frontend 存在未合并提交"],
    });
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

test("Ordinary review gates follow server allowedChoices for fix-all/re-review and never render host_verification hint", async () => {
  await withMiniDom(async (_doc, container) => {
    const ordinaryWithReReview = makeHostVerificationRun({
      runId: "wf_norm_1",
      gateId: "gate-r1",
      gateKind: "review",
      allowedChoices: ["fix-all", "re-review", "summarize", "stop"],
    });
    const ordinaryWithoutReReview = makeHostVerificationRun({
      runId: "wf_norm_2",
      gateId: "gate-r2",
      gateKind: "review",
      allowedChoices: ["fix-all", "summarize", "stop"],
    });

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          <WorkflowRunDetailBody
            run={ordinaryWithReReview}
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
      assert.equal(findButtonsByText(container, "直接复审").length, 1);

      await act(async () => {
        root!.render(
          <WorkflowRunDetailBody
            run={ordinaryWithoutReReview}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {}}
          />,
        );
      });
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

// ---------------------------------------------------------------------------
// Bot Intervention Gate, Escalation Root Cause & Strict API Mock Regressions
// ---------------------------------------------------------------------------

function makeBotInterventionRun(overrides?: {
  runId?: string;
  gateId?: string;
  task?: string;
  humanOnly?: boolean;
  used?: number;
  max?: number;
  remaining?: number;
  allowedChoices?: string[];
  triggers?: WorkflowBotInterventionTrigger[];
  rootCauseReport?: string;
  escalationReasons?: string[];
  botInterventions?: WorkflowBotInterventionRecord[];
  status?: WorkflowRunState["status"];
}): WorkflowRunState {
  const runId = overrides?.runId ?? "wf_bot_int_1";
  const gateId = overrides?.gateId ?? "gate-intervention-r2";
  const used = overrides?.used ?? 1;
  const max = overrides?.max ?? 3;
  const remaining = overrides?.remaining ?? Math.max(0, max - used);
  const humanOnly = overrides?.humanOnly ?? false;
  const triggers = overrides?.triggers ?? ["stagnant", "persistent_blocker"];
  const allowedChoices = overrides?.allowedChoices ?? [
    "instruct-backend",
    "instruct-frontend",
    "instruct-contract",
    "fix-all",
    "re-review",
    "summarize",
    "escalate",
    "stop",
  ];
  const base = makeCleanableRun(
    runId,
    overrides?.task ?? "双端返修接口对齐任务",
    "2026-12-18T12:30:00.000Z",
  );
  const status = overrides?.status ?? "waiting_gate";

  return {
    ...base,
    options: {
      ...base.options,
      gateMode: "bot-auto",
      ...({
        repairParallelMode: "serial_on_both",
        sharedContractPaths: ["packages/shared"],
        botInterventionAfterRound: 2,
        maxBotInterventions: max,
      } as Record<string, unknown>),
    },
    status,
    currentStage: status === "awaiting_final_review" ? "summary" : "review",
    currentRound: 2,
    operationalCounters: {
      botAutoHandoffRetriesUsed: 0,
      botAutoLongTaskContinuesUsed: 0,
      ...({ botInterventionsUsed: used } as Record<string, unknown>),
    },
    ...({
      botInterventions: overrides?.botInterventions,
    } as Record<string, unknown>),
    activeGate:
      status === "waiting_gate"
        ? {
            gateId,
            gateKind: "bot_intervention" as WorkflowGateState["gateKind"],
            round: 2,
            reason: humanOnly
              ? "自主干预已达上限，需主人结合根因报告拍板"
              : "连续 2 轮停滞且同位阻断未消，已静默唤醒项目 bot 诊断",
            humanOnly,
            recommendedChoice: "re-review" as WorkflowGateState["recommendedChoice"],
            allowedChoices: allowedChoices as WorkflowGateState["allowedChoices"],
            summary: "分页参数不一致导致集成失败",
            blockingCount: 1,
            noteCount: 0,
            openedAt: "2026-12-18T12:30:00.000Z",
            ...({
              interventionTriggers: triggers,
              rootCauseReport: overrides?.rootCauseReport,
            } as Record<string, unknown>),
            authority: {
              gateMode: "bot-auto",
              authority: humanOnly ? "human" : "project-bot",
              mustEscalateToHuman: humanOnly,
              escalationReasons:
                overrides?.escalationReasons ??
                (humanOnly ? ["项目 bot 自主干预次数已达上限（3/3）"] : []),
              allowedBotChoices: humanOnly
                ? []
                : ([
                    "instruct-backend",
                    "instruct-frontend",
                    "fix-all",
                    "re-review",
                    "stop",
                  ] as WorkflowGateState["allowedChoices"]),
              recommendedAction: "re-review",
              recommendedReason: "定位并修复 worktree 卡点后提交直接复审",
              ...({
                botInterventionsUsed: used,
                maxBotInterventions: max,
                botInterventionsRemaining: remaining,
              } as Record<string, unknown>),
            },
          }
        : null,
    finalReview:
      status === "awaiting_final_review"
        ? {
            summarySubRoomId: "sub_summary_1",
            summaryExcerpt: "所有阻断已清零，等待主人提交前总审。",
            overlappingFiles: [],
            finalizedBy: null,
            finalizedAt: null,
          }
        : base.finalReview,
  };
}

function createStrictWorkflowFetchMock(handlers: {
  onStart?: (body: Record<string, unknown>) => Response | Promise<Response>;
  onGate?: (runId: string, body: Record<string, unknown>) => Response | Promise<Response>;
}) {
  const START_REQUIRED_KEYS = new Set(["projectRoomId", "projectRoot", "task"]);
  const START_ALLOWED_KEYS = new Set([
    "projectRoomId",
    "projectRoot",
    "task",
    "title",
    "constraints",
    "proposalId",
    "profile",
    "useWorktree",
    "baseRef",
    "maxRounds",
    "gateMode",
    "maxBotAutoGateRounds",
    "maxBotAutoHandoffRetries",
    "maxBotAutoLongTaskContinues",
    "maxBotAutoHostReReviews",
    "repairParallelMode",
    "sharedContractPaths",
    "botInterventionAfterRound",
    "maxBotInterventions",
    "maxTotalRepairRounds",
    "maxConsecutiveStagnantBotInterventions",
    "skillMode",
    "skills",
    "skipFrontend",
    "skipBackend",
    "hostAccess",
    "extraAllowedDirectories",
    "reviewLoopbackUrls",
  ]);
  const GATE_REQUIRED_KEYS = new Set(["gateId", "choice", "decidedBy"]);
  const GATE_ALLOWED_KEYS = new Set([
    "gateId",
    "choice",
    "decidedBy",
    "reason",
    "switchModel",
    "interventionEdits",
    "interventionTests",
  ]);
  const EDIT_REQUIRED_KEYS = new Set(["role", "file", "before", "after"]);
  const EDIT_ALLOWED_KEYS = new Set(["role", "file", "before", "after"]);
  const TEST_ALLOWED_KEYS = new Set(["backend", "frontend"]);

  const validateStrictObject = (
    body: Record<string, unknown>,
    requiredKeys: Set<string>,
    allowedKeys: Set<string>,
  ): string | null => {
    for (const key of requiredKeys) {
      if (!(key in body) || body[key] === undefined || body[key] === null || body[key] === "") {
        return `Missing required field: ${key}`;
      }
    }
    for (const key of Object.keys(body)) {
      if (!allowedKeys.has(key)) {
        return `Unknown field rejected by strict schema: ${key}`;
      }
    }
    return null;
  };

  const validateInterventionPayload = (body: Record<string, unknown>): string | null => {
    if ("interventionEdits" in body && body.interventionEdits !== undefined) {
      if (!Array.isArray(body.interventionEdits) || body.interventionEdits.length === 0) {
        return "Invalid field: interventionEdits must be a non-empty array";
      }
      for (const item of body.interventionEdits) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          return "Invalid field: interventionEdits entry must be an object";
        }
        const editErr = validateStrictObject(
          item as Record<string, unknown>,
          EDIT_REQUIRED_KEYS,
          EDIT_ALLOWED_KEYS,
        );
        if (editErr) return editErr;
      }
    }
    if ("interventionTests" in body && body.interventionTests !== undefined) {
      if (
        !body.interventionTests ||
        typeof body.interventionTests !== "object" ||
        Array.isArray(body.interventionTests)
      ) {
        return "Invalid field: interventionTests must be an object";
      }
      for (const key of Object.keys(body.interventionTests as Record<string, unknown>)) {
        if (!TEST_ALLOWED_KEYS.has(key)) {
          return `Unknown field rejected by strict schema: interventionTests.${key}`;
        }
      }
    }
    return null;
  };

  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : ({} as Record<string, unknown>);

    if (url === "/api/workflows/runs" && method === "POST") {
      const err = validateStrictObject(body, START_REQUIRED_KEYS, START_ALLOWED_KEYS);
      if (err) {
        return new Response(JSON.stringify({ error: err }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (handlers.onStart) return await handlers.onStart(body);
    }

    const gateMatch = url.match(/^\/api\/workflows\/runs\/([^/]+)\/gate$/);
    if (gateMatch && method === "POST") {
      const err =
        validateStrictObject(body, GATE_REQUIRED_KEYS, GATE_ALLOWED_KEYS) ||
        validateInterventionPayload(body);
      if (err) {
        return new Response(JSON.stringify({ error: err }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (handlers.onGate) {
        return await handlers.onGate(decodeURIComponent(gateMatch[1]), body);
      }
    }

    return new Response(JSON.stringify({ error: `Unexpected ${method} ${url}` }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}

function findElementByAriaLabel(root: MiniElement, label: string): MiniElement | undefined {
  let found: MiniElement | undefined;
  const walk = (node: MiniNode) => {
    if (found) return;
    if (node instanceof MiniElement && node.getAttribute("aria-label") === label) {
      found = node;
      return;
    }
    for (const child of node.childNodes) walk(child);
  };
  walk(root);
  return found;
}

/**
 * Stateful simulator faithfully mirroring backend WorkflowRunner.answerGate + verifyIntervention
 * two-step protocol for bot_intervention re-review:
 * - Step 1 (with interventionEdits / interventionTests) -> 202 with passed verification receipt on current gate
 * - Step 2 (without edits/tests) -> requires current gate passed receipt & unchanged disk, else 409; valid -> 200
 */
function createBotInterventionRunnerStateMachine(initialRun: WorkflowRunState) {
  let currentRun: WorkflowRunState = structuredClone(initialRun);
  let diskDrifted = false;
  const calls: Array<{ runId: string; body: Record<string, unknown>; statusCode: number }> = [];

  const ensureActiveRecord = (gateId: string): WorkflowBotInterventionRecord => {
    const existingList = (
      currentRun as WorkflowRunState & { botInterventions?: WorkflowBotInterventionRecord[] }
    ).botInterventions;
    const list: WorkflowBotInterventionRecord[] = Array.isArray(existingList) ? existingList : [];
    (currentRun as WorkflowRunState & { botInterventions?: WorkflowBotInterventionRecord[] }).botInterventions =
      list;
    let rec = list.find((item) => item.gateId === gateId && !item.resolvedAt);
    if (!rec) {
      rec = {
        gateId,
        round: currentRun.activeGate?.round ?? currentRun.currentRound,
        triggers: ["stagnant"],
        openedAt: currentRun.activeGate?.openedAt ?? new Date().toISOString(),
      };
      list.push(rec);
    }
    return rec;
  };

  return {
    getRun: () => structuredClone(currentRun),
    getCalls: () => calls,
    setDiskDrifted: (drifted: boolean) => {
      diskDrifted = drifted;
    },
    reopenHumanGate: (nextGateId: string, reason = "越权后重开主人专属关口") => {
      if (!currentRun.activeGate) return;
      currentRun = {
        ...currentRun,
        revision: (currentRun.revision ?? 1) + 1,
        activeGate: {
          ...currentRun.activeGate,
          gateId: nextGateId,
          humanOnly: true,
          reason,
          openedAt: new Date().toISOString(),
          authority: currentRun.activeGate.authority
            ? {
                ...currentRun.activeGate.authority,
                authority: "human",
                mustEscalateToHuman: true,
                allowedBotChoices: [],
              }
            : undefined,
        },
      };
      ensureActiveRecord(nextGateId);
    },
    handleGate: (runId: string, body: Record<string, unknown>): Response => {
      const reply = (statusCode: number, payload: Record<string, unknown>) => {
        calls.push({ runId, body: structuredClone(body), statusCode });
        return new Response(JSON.stringify(payload), {
          status: statusCode,
          headers: { "Content-Type": "application/json" },
        });
      };

      const gate = currentRun.activeGate;
      if (currentRun.status !== "waiting_gate" || !gate) {
        return reply(409, { ok: false, statusCode: 409, message: "当前没有打开的关口。" });
      }
      if (body.gateId !== gate.gateId) {
        return reply(409, {
          ok: false,
          statusCode: 409,
          message: `关口 ID 不匹配：当前为 ${gate.gateId}，收到 ${String(body.gateId)}。`,
          run: structuredClone(currentRun),
        });
      }
      const reason = typeof body.reason === "string" ? body.reason.trim() : "";
      if (body.choice !== "stop" && !reason) {
        return reply(400, {
          ok: false,
          statusCode: 400,
          message: "干预动作需要在 reason 中提供根因与处理依据。",
        });
      }

      const prepare = body.interventionEdits !== undefined || body.interventionTests !== undefined;
      if (prepare && body.choice !== "re-review") {
        return reply(400, {
          ok: false,
          statusCode: 400,
          message: "定向验证仅用于干预关口的直接复审。",
        });
      }

      if (body.choice === "re-review") {
        const record = ensureActiveRecord(gate.gateId);
        if (prepare) {
          if (record.verification?.status === "passed" || record.verification?.status === "running") {
            return reply(409, {
              ok: false,
              statusCode: 409,
              message: "当前关口无法准备新的直接修复，请核对已有回执或选择定向返修。",
              run: structuredClone(currentRun),
            });
          }
          const edits = body.interventionEdits as Array<{
            role: "backend" | "frontend";
            file: string;
            before: string;
            after: string;
          }>;
          const tests = (body.interventionTests ?? {}) as {
            backend?: string[];
            frontend?: string[];
          };
          const touchedRoles = [...new Set(edits.map((e) => e.role))];
          for (const role of touchedRoles) {
            const roleTests = tests[role];
            if (!Array.isArray(roleTests) || roleTests.length === 0) {
              return reply(409, {
                ok: false,
                statusCode: 409,
                message: "每个实际改动端需要提供 1 至 8 个定向测试文件。",
                run: structuredClone(currentRun),
              });
            }
          }
          record.verification = {
            status: "passed",
            files: edits.map((e, idx) => ({
              role: e.role,
              path: e.file,
              sha256: `sha256_${gate.gateId}_${idx}_verified`,
            })),
            checks: touchedRoles.map((role) => ({
              role,
              testFiles: tests[role]!,
              testFileDigests: tests[role]!.map((_, idx) => `test_digest_${idx}`),
              passed: true,
              testsPassed: tests[role]!.length,
              checkedAt: "2026-12-18T13:50:00.000Z",
            })),
          };
          currentRun.revision = (currentRun.revision ?? 1) + 1;
          return reply(202, {
            ok: true,
            statusCode: 202,
            message: `定向测试已通过，请使用同一 gateId 提交直接复审。回执：${JSON.stringify(record.verification.checks)}`,
            run: structuredClone(currentRun),
          });
        }

        if (record.verification?.status !== "passed" || diskDrifted) {
          return reply(409, {
            ok: false,
            statusCode: 409,
            message:
              "直接复审需要当前关口实际改动与通过的定向测试回执，请先提交替换和测试文件，或选择定向返修。",
            run: structuredClone(currentRun),
          });
        }

        record.choice = "re-review";
        record.decidedBy = "human";
        record.reason = reason;
        record.resolvedAt = "2026-12-18T13:51:00.000Z";
        currentRun.status = "running";
        currentRun.activeGate = null;
        currentRun.revision = (currentRun.revision ?? 1) + 1;
        return reply(200, {
          ok: true,
          statusCode: 200,
          message: "已提交直接复审",
          run: structuredClone(currentRun),
        });
      }

      return reply(200, {
        ok: true,
        statusCode: 200,
        message: `accepted ${String(body.choice)}`,
        run: structuredClone(currentRun),
      });
    },
  };
}

test("WorkflowRunDetailBody renders auto bot_intervention badge, collapsible records, respects server summarize, and enforces two-step 202->200 re-review takeover", async () => {
  await withMiniDom(async (_doc, container) => {
    const initialRun = makeBotInterventionRun({
      used: 1,
      max: 3,
      remaining: 2,
      humanOnly: false,
      triggers: ["stagnant", "persistent_blocker"],
      allowedChoices: [
        "instruct-backend",
        "instruct-frontend",
        "fix-all",
        "re-review",
        "summarize",
        "escalate",
        "stop",
      ],
      botInterventions: [
        {
          gateId: "gate-intervention-r1",
          round: 1,
          triggers: ["auto_round_threshold"],
          openedAt: "2026-12-18T12:15:00.000Z",
          resolvedAt: "2026-12-18T12:18:00.000Z",
          decidedBy: "project-bot",
          choice: "re-review",
          diagnosis: "前端发送 offset 字段，后端严格校验只接收 cursor。",
          reason: "已在前端 worktree 改用 cursor 并补齐严格校验单测。",
          changedFiles: {
            backend: [],
            frontend: ["packages/web-chat/src/api.ts"],
          },
          reviewResult: {
            round: 2,
            verdict: "CHANGES_REQUESTED",
            blockingCount: 1,
            summary: "分页已对齐，剩余排序边界问题",
          },
        },
      ],
    });

    // Helper unit assertions (1322: frontend follows server allowedChoices rather than stripping summarize)
    const allowed = getGateAllowedChoices(initialRun.activeGate);
    assert.ok(allowed.includes("re-review"), "bot_intervention must allow re-review");
    assert.equal(allowed.includes("summarize"), true, "bot_intervention follows server allowedChoices for summarize");
    const quota = getBotInterventionQuota(initialRun);
    assert.equal(quota.current, 2);
    assert.equal(
      formatBotInterventionBadgeLabel(quota, true),
      "项目 bot 诊断干预中（第 2/3 次）",
    );

    const runnerMachine = createBotInterventionRunnerStateMachine(initialRun);
    let resolveStep1!: (res: Response) => void;
    let step1Inflight = true;
    let refreshCount = 0;

    const origFetch = globalThis.fetch;
    globalThis.fetch = createStrictWorkflowFetchMock({
      onGate: (runId, body) => {
        if (step1Inflight) {
          step1Inflight = false;
          const resp = runnerMachine.handleGate(runId, body);
          return new Promise<Response>((resolve) => {
            resolveStep1 = () => resolve(resp);
          });
        }
        return runnerMachine.handleGate(runId, body);
      },
    });

    let root: Root | null = null;
    const renderLatestSync = () => {
      root!.render(
        <WorkflowRunDetailBody
          run={runnerMachine.getRun()}
          liveStageByKey={{}}
          showOverviewHeader
          onOpenStageSubRoom={() => {}}
          onRefreshRuns={async () => {
            refreshCount += 1;
            renderLatestSync();
          }}
        />,
      );
    };
    const renderLatest = async () => {
      await act(async () => {
        renderLatestSync();
      });
    };

    try {
      root = createRoot(container as unknown as Element);
      await renderLatest();

      // Badge & trigger labels
      assert.ok(
        container.textContent.includes("项目 bot 诊断干预中（第 2/3 次）"),
        "expected current/max bot intervention badge",
      );
      assert.ok(container.textContent.includes("连续停滞"));
      assert.ok(container.textContent.includes("同位久修未消"));

      // Renders summarize when server allowedChoices includes it (1322 contract)
      assert.equal(
        findButtonsByText(container, "进入最终总结").length,
        1,
        "bot_intervention renders summarize when server allows it",
      );

      // Collapsible bot intervention records accordion starts collapsed for non-humanOnly
      const accordionBtn = findButtonsByText(container, "项目 bot 干预记录 (1)")[0];
      assert.ok(accordionBtn, "expected bot intervention history accordion button");
      assert.equal(accordionBtn.getAttribute("aria-expanded"), "false");
      assert.equal(container.textContent.includes("前端发送 offset 字段"), false);

      await act(async () => {
        accordionBtn.click();
      });
      assert.equal(accordionBtn.getAttribute("aria-expanded"), "true");
      assert.ok(container.textContent.includes("前端发送 offset 字段"));
      assert.ok(container.textContent.includes("packages/web-chat/src/api.ts"));
      assert.ok(container.textContent.includes("复审第 2 轮 · CHANGES_REQUESTED"));

      // Open re-review takeover panel
      const reReviewBtn = findButtonsByText(container, "直接复审")[0];
      assert.ok(reReviewBtn, "expected re-review takeover button");
      await act(async () => {
        reReviewBtn.click();
      });

      const confirmBtn = findButtonsByText(container, "确认直接复审")[0];
      assert.ok(confirmBtn);
      assert.equal(confirmBtn.disabled, true, "re-review submit must stay disabled when empty");

      // Plain text reason ALONE must NEVER enable confirm (no plain-text bypass!)
      const reasonTextarea = findElementsByTag(container, "textarea")[0];
      await act(async () => {
        setElementValue(reasonTextarea, "根因已定位，通过受控替换修复排序边界并跑通定向单测");
      });
      assert.equal(
        confirmBtn.disabled,
        true,
        "plain text reason without passed verification receipt must NOT enable confirm re-review",
      );
      assert.ok(
        findElementByTestId(container, "bot-intervention-prepare-form"),
        "expected controlled prepare form when no passed receipt exists",
      );

      // Fill controlled edit & targeted test file for Step 1 (202)
      const roleSelect = findElementByAriaLabel(container, "替换端 #1")!;
      const fileInput = findElementByAriaLabel(container, "替换文件路径 #1")!;
      const beforeInput = findElementByAriaLabel(container, "原文本 #1")!;
      const afterInput = findElementByAriaLabel(container, "替换后文本 #1")!;
      assert.ok(roleSelect && fileInput && beforeInput && afterInput);

      await act(async () => {
        setElementValue(roleSelect, "frontend");
        setElementValue(fileInput, "packages/web-chat/src/api.ts");
        setElementValue(beforeInput, "offset: page");
        setElementValue(afterInput, "cursor: nextCursor");
      });

      const frontendTestsInput = findElementByAriaLabel(container, "前端定向测试文件")!;
      assert.ok(frontendTestsInput, "expected frontend targeted test input once role=frontend");
      await act(async () => {
        setElementValue(
          frontendTestsInput,
          "packages/web-chat/src/utils/workflow-overview-model.test.ts",
        );
      });

      const prepareBtn = findButtonsByText(container, "应用替换并运行定向测试")[0];
      assert.ok(prepareBtn);
      assert.equal(prepareBtn.disabled, false);

      // Double-click Step 1 while inflight must not duplicate POST
      await act(async () => {
        prepareBtn.click();
      });
      await act(async () => {
        prepareBtn.click();
      });
      assert.equal(runnerMachine.getCalls().length, 1);
      assert.equal(runnerMachine.getCalls()[0].statusCode, 202);
      assert.deepEqual(runnerMachine.getCalls()[0].body, {
        gateId: "gate-intervention-r2",
        choice: "re-review",
        decidedBy: "human",
        reason: "根因已定位，通过受控替换修复排序边界并跑通定向单测",
        interventionEdits: [
          {
            role: "frontend",
            file: "packages/web-chat/src/api.ts",
            before: "offset: page",
            after: "cursor: nextCursor",
          },
        ],
        interventionTests: {
          frontend: ["packages/web-chat/src/utils/workflow-overview-model.test.ts"],
        },
      });

      // Resolve Step 1 (202): gate MUST stay open, receipt card renders, and Step 2 button becomes enabled
      await act(async () => {
        resolveStep1(new Response());
        await new Promise((r) => setTimeout(r, 0));
      });
      assert.equal(refreshCount, 1);
      assert.equal(
        runnerMachine.getRun().status,
        "waiting_gate",
        "202 prepare must NOT close the gate",
      );
      assert.ok(
        findElementByTestId(container, "bot-intervention-verification-receipt"),
        "expected passed verification receipt card after 202",
      );
      const confirmAfter202 = findButtonsByText(container, "确认直接复审")[0];
      assert.ok(confirmAfter202);
      assert.equal(confirmAfter202.disabled, false, "confirm must enable once 202 receipt passes");

      // Step 2 (200): submit confirm WITHOUT interventionEdits / interventionTests
      await act(async () => {
        confirmAfter202.click();
        await new Promise((r) => setTimeout(r, 0));
      });
      assert.equal(runnerMachine.getCalls().length, 2);
      assert.equal(runnerMachine.getCalls()[1].statusCode, 200);
      assert.deepEqual(runnerMachine.getCalls()[1].body, {
        gateId: "gate-intervention-r2",
        choice: "re-review",
        decidedBy: "human",
        reason: "根因已定位，通过受控替换修复排序边界并跑通定向单测",
      });
      assert.equal(runnerMachine.getRun().status, "running");
      assert.equal(runnerMachine.getRun().activeGate, null);
      assert.equal(refreshCount, 2);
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

test("WorkflowRunDetailBody two-step re-review covers reopened humanOnly gate, pre-existing receipt direct confirm, receipt invalidation 409, and mid-flight gate switch", async () => {
  await withMiniDom(async (_doc, container) => {
    const origFetch = globalThis.fetch;
    let root: Root | null = null;

    try {
      // Scenario A: Escalated humanOnly gate reopened after overreach MUST NOT reuse old gate's passed receipt;
      // completing 202->200 on the new gateId succeeds.
      const reopenedRun = makeBotInterventionRun({
        runId: "wf_reopened_human",
        gateId: "gate-intervention-r2-human",
        used: 1,
        max: 3,
        humanOnly: true,
        triggers: ["security_overreach"],
        rootCauseReport: "越权修改已拦截，转主人接管。",
        botInterventions: [
          {
            gateId: "gate-intervention-r2",
            round: 2,
            triggers: ["stagnant"],
            openedAt: "2026-12-18T12:20:00.000Z",
            verification: {
              status: "passed",
              files: [{ role: "backend", path: "packages/server/src/index.ts", sha256: "old_sha" }],
              checks: [
                {
                  role: "backend",
                  testFiles: ["packages/server/src/workflow-runner.test.ts"],
                  passed: true,
                  testsPassed: 5,
                  checkedAt: "2026-12-18T12:21:00.000Z",
                },
              ],
            },
          },
        ],
      });
      const machineA = createBotInterventionRunnerStateMachine(reopenedRun);
      globalThis.fetch = createStrictWorkflowFetchMock({
        onGate: (runId, body) => machineA.handleGate(runId, body),
      });

      root = createRoot(container as unknown as Element);
      const renderASync = () => {
        root!.render(
          <WorkflowRunDetailBody
            run={machineA.getRun()}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {
              renderASync();
            }}
          />,
        );
      };
      const renderA = async () => {
        await act(async () => {
          renderASync();
        });
      };
      await renderA();

      await act(async () => {
        findButtonsByText(container, "直接复审")[0].click();
      });
      await act(async () => {
        setElementValue(
          findElementsByTag(container, "textarea")[0],
          "主人核对新关口并执行受控替换",
        );
      });
      // Old gate's passed receipt must NOT unlock new gate-intervention-r2-human
      assert.equal(
        findButtonsByText(container, "确认直接复审")[0].disabled,
        true,
        "reopened humanOnly gate must not inherit passed receipt from previous gateId",
      );
      await act(async () => {
        setElementValue(findElementByAriaLabel(container, "替换端 #1")!, "backend");
        setElementValue(
          findElementByAriaLabel(container, "替换文件路径 #1")!,
          "packages/server/src/workflow-http.ts",
        );
        setElementValue(findElementByAriaLabel(container, "原文本 #1")!, "status: 500");
        setElementValue(findElementByAriaLabel(container, "替换后文本 #1")!, "status: 400");
        setElementValue(
          findElementByAriaLabel(container, "后端定向测试文件")!,
          "packages/server/src/workflow-runner.test.ts",
        );
      });
      await act(async () => {
        findButtonsByText(container, "应用替换并运行定向测试")[0].click();
        await new Promise((r) => setTimeout(r, 0));
      });
      assert.equal(machineA.getCalls().length, 1);
      assert.equal(machineA.getCalls()[0].statusCode, 202);
      assert.equal(findButtonsByText(container, "确认直接复审")[0].disabled, false);

      await act(async () => {
        findButtonsByText(container, "确认直接复审")[0].click();
        await new Promise((r) => setTimeout(r, 0));
      });
      assert.equal(machineA.getCalls().length, 2);
      assert.equal(machineA.getCalls()[1].statusCode, 200);
      assert.equal(machineA.getRun().status, "running");

      // Scenario B: Pre-existing passed receipt on current gate allows direct confirm (200) without re-preparing
      const preVerifiedRun = makeBotInterventionRun({
        runId: "wf_preverified",
        gateId: "gate-intervention-r3",
        humanOnly: true,
        botInterventions: [
          {
            gateId: "gate-intervention-r3",
            round: 3,
            triggers: ["persistent_blocker"],
            openedAt: "2026-12-18T13:00:00.000Z",
            verification: {
              status: "passed",
              files: [
                {
                  role: "frontend",
                  path: "packages/web-chat/src/api.ts",
                  sha256: "verified_pre_sha",
                },
              ],
              checks: [
                {
                  role: "frontend",
                  testFiles: ["packages/web-chat/src/utils/workflow-overview-model.test.ts"],
                  passed: true,
                  testsPassed: 10,
                  checkedAt: "2026-12-18T13:01:00.000Z",
                },
              ],
            },
          },
        ],
      });
      const machineB = createBotInterventionRunnerStateMachine(preVerifiedRun);
      globalThis.fetch = createStrictWorkflowFetchMock({
        onGate: (runId, body) => machineB.handleGate(runId, body),
      });
      const renderBSync = () => {
        root!.render(
          <WorkflowRunDetailBody
            run={machineB.getRun()}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {
              renderBSync();
            }}
          />,
        );
      };
      const renderB = async () => {
        await act(async () => {
          renderBSync();
        });
      };
      await renderB();

      await act(async () => {
        findButtonsByText(container, "直接复审")[0].click();
      });
      assert.ok(
        findElementByTestId(container, "bot-intervention-verification-receipt"),
        "expected existing passed receipt immediately visible",
      );
      assert.equal(
        findElementByTestId(container, "bot-intervention-prepare-form"),
        null,
        "prepare form should not render when valid receipt already exists",
      );
      await act(async () => {
        setElementValue(
          findElementsByTag(container, "textarea")[0],
          "已核对现有通过回执，确认直接复审",
        );
      });
      assert.equal(findButtonsByText(container, "确认直接复审")[0].disabled, false);
      await act(async () => {
        findButtonsByText(container, "确认直接复审")[0].click();
        await new Promise((r) => setTimeout(r, 0));
      });
      assert.equal(machineB.getCalls().length, 1);
      assert.equal(machineB.getCalls()[0].statusCode, 200);
      assert.equal(machineB.getRun().status, "running");

      // Scenario C: Receipt invalidation on disk (202 -> 409) disables confirm, surfaces invalidation alert & refreshes
      const driftRun = makeBotInterventionRun({
        runId: "wf_receipt_drift",
        gateId: "gate-intervention-drift",
        humanOnly: false,
      });
      const machineC = createBotInterventionRunnerStateMachine(driftRun);
      let refreshC = 0;
      globalThis.fetch = createStrictWorkflowFetchMock({
        onGate: (runId, body) => machineC.handleGate(runId, body),
      });
      const renderCSync = () => {
        root!.render(
          <WorkflowRunDetailBody
            run={machineC.getRun()}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {
              refreshC += 1;
              renderCSync();
            }}
          />,
        );
      };
      const renderC = async () => {
        await act(async () => {
          renderCSync();
        });
      };
      await renderC();

      await act(async () => {
        findButtonsByText(container, "直接复审")[0].click();
      });
      await act(async () => {
        setElementValue(findElementsByTag(container, "textarea")[0], "修复后再测回执失效场景");
        setElementValue(findElementByAriaLabel(container, "替换端 #1")!, "frontend");
        setElementValue(
          findElementByAriaLabel(container, "替换文件路径 #1")!,
          "packages/web-chat/src/api.ts",
        );
        setElementValue(findElementByAriaLabel(container, "原文本 #1")!, "oldKey");
        setElementValue(findElementByAriaLabel(container, "替换后文本 #1")!, "newKey");
        setElementValue(
          findElementByAriaLabel(container, "前端定向测试文件")!,
          "packages/web-chat/src/utils/workflow-overview-model.test.ts",
        );
      });
      await act(async () => {
        findButtonsByText(container, "应用替换并运行定向测试")[0].click();
        await new Promise((r) => setTimeout(r, 0));
      });
      assert.equal(machineC.getCalls()[0].statusCode, 202);
      assert.equal(findButtonsByText(container, "确认直接复审")[0].disabled, false);

      // Simulate external file change invalidating verification digest before Step 2
      machineC.setDiskDrifted(true);
      await act(async () => {
        findButtonsByText(container, "确认直接复审")[0].click();
        await new Promise((r) => setTimeout(r, 0));
      });
      assert.equal(machineC.getCalls()[1].statusCode, 409);
      assert.ok(refreshC >= 2, "409 on stale receipt must trigger refresh");
      assert.ok(
        findElementByTestId(container, "bot-intervention-receipt-invalidated"),
        "expected receipt invalidation warning after 409",
      );
      assert.equal(
        findButtonsByText(container, "确认直接复审")[0].disabled,
        true,
        "confirm button must be disabled after 409 receipt invalidation",
      );

      // Scenario D: Mid-flight gate switch during Step 1 — late 202 for old gateId MUST NOT enable new gate
      const switchRun = makeBotInterventionRun({
        runId: "wf_midflight_switch",
        gateId: "gate-intervention-old",
        humanOnly: false,
      });
      const machineD = createBotInterventionRunnerStateMachine(switchRun);
      let resolveDelayedPrepare!: () => void;
      globalThis.fetch = createStrictWorkflowFetchMock({
        onGate: (runId, body) => {
          const resp = machineD.handleGate(runId, body);
          return new Promise<Response>((resolve) => {
            resolveDelayedPrepare = () => resolve(resp);
          });
        },
      });
      const renderDSync = () => {
        root!.render(
          <WorkflowRunDetailBody
            run={machineD.getRun()}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {
              renderDSync();
            }}
          />,
        );
      };
      const renderD = async () => {
        await act(async () => {
          renderDSync();
        });
      };
      await renderD();

      await act(async () => {
        findButtonsByText(container, "直接复审")[0].click();
      });
      await act(async () => {
        setElementValue(findElementsByTag(container, "textarea")[0], "准备旧关口替换");
        setElementValue(findElementByAriaLabel(container, "替换端 #1")!, "frontend");
        setElementValue(
          findElementByAriaLabel(container, "替换文件路径 #1")!,
          "packages/web-chat/src/api.ts",
        );
        setElementValue(findElementByAriaLabel(container, "原文本 #1")!, "a");
        setElementValue(findElementByAriaLabel(container, "替换后文本 #1")!, "b");
        setElementValue(
          findElementByAriaLabel(container, "前端定向测试文件")!,
          "packages/web-chat/src/utils/workflow-overview-model.test.ts",
        );
      });
      await act(async () => {
        findButtonsByText(container, "应用替换并运行定向测试")[0].click();
      });

      // Switch to a brand-new reopened gate BEFORE the old Step-1 202 resolves
      machineD.reopenHumanGate("gate-intervention-old-human");
      await renderD();

      // Now let the stale 202 from gate-intervention-old resolve
      await act(async () => {
        resolveDelayedPrepare();
        await new Promise((r) => setTimeout(r, 0));
      });

      // Re-open re-review on the new gate: must NOT show receipt or allow confirm without preparing for new gate
      await act(async () => {
        findButtonsByText(container, "直接复审")[0].click();
      });
      assert.equal(
        findElementByTestId(container, "bot-intervention-verification-receipt"),
        null,
        "stale 202 from previous gateId must never attach receipt to new gateId",
      );
      await act(async () => {
        setElementValue(findElementsByTag(container, "textarea")[0], "新关口仅填文字");
      });
      assert.equal(
        findButtonsByText(container, "确认直接复审")[0].disabled,
        true,
        "new gate must keep confirm disabled until prepared for new gateId",
      );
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

test("WorkflowRunDetailBody pins rootCauseReport on humanOnly escalation, auto-expands history, handles {error} 400 and 409 refresh, and enforces reason on fix-all", async () => {
  await withMiniDom(async (_doc, container) => {
    const run = makeBotInterventionRun({
      runId: "wf_bot_int_esc",
      gateId: "gate-intervention-r4",
      used: 3,
      max: 3,
      remaining: 0,
      humanOnly: true,
      triggers: ["quota_exhausted"],
      rootCauseReport: "根因：后端 schema 严格校验字段名，需主人拍板是否保留旧字段兼容。",
      escalationReasons: ["项目 bot 自主干预已达上限（3/3）"],
      botInterventions: [
        {
          gateId: "gate-intervention-r2",
          round: 2,
          triggers: ["consecutive_regressions"],
          openedAt: "2026-12-18T12:10:00.000Z",
          decidedBy: "project-bot",
          choice: "escalate",
          diagnosis: "存在需求歧义，需主人确认兼容策略。",
          escalatedToHuman: true,
        },
      ],
    });

    const gateCalls: Array<Record<string, unknown>> = [];
    let nextResp: { status: number; body: Record<string, unknown> } = {
      status: 400,
      body: { error: "fix-all 需要提供具体根因与修复指示" },
    };
    let refreshCount = 0;

    const origFetch = globalThis.fetch;
    globalThis.fetch = createStrictWorkflowFetchMock({
      onGate: (_runId, body) => {
        gateCalls.push(body);
        return new Response(JSON.stringify(nextResp.body), {
          status: nextResp.status,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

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

      // Pinned root cause report & auto-expanded intervention history
      assert.ok(container.textContent.includes("项目 bot 根因诊断摘要（已升级主人）"));
      assert.ok(container.textContent.includes("根因：后端 schema 严格校验字段名"));
      assert.ok(container.textContent.includes("已用干预额度 3/3"));
      assert.ok(
        container.textContent.includes("存在需求歧义，需主人确认兼容策略"),
        "expected intervention history auto-expanded on humanOnly escalation",
      );

      // Clicking fix-all on bot_intervention opens instruction input instead of firing blank POST
      const fixAllBtn = findButtonsByText(container, "按全部问题再修一轮")[0];
      assert.ok(fixAllBtn);
      await act(async () => {
        fixAllBtn.click();
      });
      assert.equal(gateCalls.length, 0, "fix-all on bot_intervention must ask for instruction first");

      const textarea = findElementsByTag(container, "textarea")[0];
      const submitBtn = findButtonsByText(container, "确认派发")[0];
      assert.equal(submitBtn.disabled, true);

      await act(async () => {
        setElementValue(textarea, "后端与前端统一采用 cursor 字段，移除兼容分支");
      });

      // 400 with { error } format displays message, preserves draft, does NOT refresh
      await act(async () => {
        submitBtn.click();
      });
      assert.equal(gateCalls.length, 1);
      assert.equal(refreshCount, 0);
      assert.ok(container.textContent.includes("fix-all 需要提供具体根因与修复指示"));
      assert.equal(textarea.value, "后端与前端统一采用 cursor 字段，移除兼容分支");

      // 409 refreshes once and does not replay
      nextResp = {
        status: 409,
        body: { ok: false, statusCode: 409, message: "关口已被其他操作关闭，请刷新" },
      };
      await act(async () => {
        submitBtn.click();
      });
      assert.equal(gateCalls.length, 2);
      assert.equal(refreshCount, 1);
      assert.ok(container.textContent.includes("关口已被其他操作关闭，请刷新"));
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

test("WorkflowBoardTab and WorkflowOverviewStage differentiate quiet bot_intervention from humanOnly escalation and show final_review summary", async () => {
  await withMiniDom(async (_doc, container) => {
    const quietBotRun = makeBotInterventionRun({
      runId: "wf_bi_quiet",
      task: "静默诊断任务",
      used: 0,
      max: 3,
      humanOnly: false,
      triggers: ["stagnant"],
      botInterventions: [],
    });
    const escalatedRun = makeBotInterventionRun({
      runId: "wf_bi_escalated",
      task: "熔断升级任务",
      used: 3,
      max: 3,
      humanOnly: true,
      triggers: ["quota_exhausted"],
      rootCauseReport: "3 次自主干预后仍有回归，附完整轨迹待拍板。",
    });
    const finalRun = makeBotInterventionRun({
      runId: "wf_bi_final",
      task: "已收敛待总审任务",
      status: "awaiting_final_review",
      botInterventions: [
        {
          gateId: "gate-intervention-r2",
          round: 2,
          triggers: ["auto_round_threshold"],
          openedAt: "2026-12-18T12:00:00.000Z",
          decidedBy: "project-bot",
          choice: "re-review",
          diagnosis: "修复参数校验后独立审阅通过。",
        },
      ],
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ profiles: { active: "default", profiles: { default: {} } } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    let root: Root | null = null;
    try {
      // 1. WorkflowBoardTab switcher pills + empty intervention state
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          <WorkflowBoardTab
            activeRoom={PROJECT_ROOM}
            allRooms={[PROJECT_ROOM]}
            workflowRuns={[quietBotRun, escalatedRun]}
            liveStageByKey={{}}
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {}}
          />,
        );
      });
      const quietSwitcher = findButtonsByText(container, "静默诊断任务")[0];
      assert.ok(quietSwitcher);
      assert.ok(quietSwitcher.textContent.includes("bot 干预 1/3"));

      const escSwitcher = findButtonsByText(container, "熔断升级任务")[0];
      assert.ok(escSwitcher);
      assert.ok(escSwitcher.textContent.includes("干预·待接管"));

      // 2. WorkflowOverviewStage non-red takeover button for quiet bot_intervention vs rose button for escalated
      await act(async () => {
        root!.render(
          <WorkflowOverviewStage
            workflowRuns={[quietBotRun, escalatedRun]}
            liveStageByKey={{}}
            rooms={[PROJECT_ROOM]}
            onRefreshRuns={async () => {}}
            onOpenProjectRoom={() => {}}
            onOpenStageSubRoom={() => {}}
          />,
        );
      });

      assert.ok(container.textContent.includes("项目 bot 诊断干预中（第 1/3 次）"));
      assert.ok(container.textContent.includes("3 次自主干预后仍有回归，附完整轨迹待拍板。"));
      const takeoverBtn = findButtonsByText(container, "随时接管")[0];
      assert.ok(takeoverBtn, "expected non-alarming takeover button for quiet bot_intervention");
      assert.equal(
        String(takeoverBtn.className || "").includes("bg-rose-600"),
        false,
        "quiet bot_intervention button must not use red rose-600 alert styling",
      );

      const inspectBtn = findButtonsByText(container, "查看根因并处理")[0];
      assert.ok(inspectBtn, "expected escalated action button for humanOnly bot_intervention");
      assert.ok(String(inspectBtn.className || "").includes("bg-rose-600"));

      // Clicking takeover expands detail with empty intervention history accordion
      await act(async () => {
        takeoverBtn.click();
      });
      const emptyAccordionBtn = findButtonsByText(container, "项目 bot 干预记录 (0)")[0];
      assert.ok(emptyAccordionBtn);
      await act(async () => {
        emptyAccordionBtn.click();
      });
      assert.ok(container.textContent.includes("尚无已落盘的历史干预轨迹"));

      // 3. awaiting_final_review displays intervention summary notice
      await act(async () => {
        root!.render(
          <WorkflowRunDetailBody
            run={finalRun}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {}}
          />,
        );
      });
      assert.ok(container.textContent.includes("本次运行包含 1 次项目 bot 干预记录"));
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

test("Strict API contract mock accepts new startWorkflowRun/answerWorkflowGate keys and rejects unknown or missing keys", async () => {
  const capturedStart: Array<Record<string, unknown>> = [];
  const capturedGate: Array<Record<string, unknown>> = [];

  const origFetch = globalThis.fetch;
  globalThis.fetch = createStrictWorkflowFetchMock({
    onStart: (body) => {
      capturedStart.push(body);
      return new Response(
        JSON.stringify({ run: makeBotInterventionRun({ runId: "wf_strict_start" }), rooms: [] }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    },
    onGate: (_runId, body) => {
      capturedGate.push(body);
      return new Response(
        JSON.stringify({ ok: true, statusCode: 200, message: "accepted" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });

  try {
    // 1. Valid startWorkflowRun payload with all 4 new 0912 options passes strict schema
    const startRes = await api.startWorkflowRun({
      projectRoomId: "room_proj_1",
      projectRoot: "/home/martin/tedcub",
      task: "验证串行返修与干预参数",
      repairParallelMode: "serial_on_both",
      sharedContractPaths: ["packages/shared", "packages/sop-kernel/src"],
      botInterventionAfterRound: 2,
      maxBotInterventions: 3,
    });
    assert.equal(startRes.run.runId, "wf_strict_start");
    assert.equal(capturedStart.length, 1);
    assert.equal(capturedStart[0].repairParallelMode, "serial_on_both");
    assert.deepEqual(capturedStart[0].sharedContractPaths, [
      "packages/shared",
      "packages/sop-kernel/src",
    ]);
    assert.equal(capturedStart[0].botInterventionAfterRound, 2);
    assert.equal(capturedStart[0].maxBotInterventions, 3);

    // 2. Unknown key in startWorkflowRun fails with 400 (no silent parameter swallowing)
    await assert.rejects(
      () =>
        api.startWorkflowRun({
          projectRoomId: "room_proj_1",
          projectRoot: "/home/martin/tedcub",
          task: "错误键名测试",
          ...({ offset: 10 } as Record<string, unknown>),
        }),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("Unknown field rejected by strict schema: offset") &&
        (err as { status?: number }).status === 400,
    );

    // 3. Valid answerWorkflowGate payload passes strict schema
    const gateRes = await api.answerWorkflowGate("wf_strict_start", {
      gateId: "gate-intervention-r2",
      choice: "escalate",
      decidedBy: "human",
      reason: "测试 escalate 契约键名",
    });
    assert.equal(gateRes.ok, true);
    assert.equal(capturedGate.length, 1);
    assert.deepEqual(capturedGate[0], {
      gateId: "gate-intervention-r2",
      choice: "escalate",
      decidedBy: "human",
      reason: "测试 escalate 契约键名",
    });

    // 3b. Valid answerWorkflowGate payload with interventionEdits + interventionTests passes strict schema
    const prepareGateRes = await api.answerWorkflowGate("wf_strict_start", {
      gateId: "gate-intervention-r2",
      choice: "re-review",
      decidedBy: "human",
      reason: "测试受控替换与定向测试契约键名",
      interventionEdits: [
        {
          role: "frontend",
          file: "packages/web-chat/src/api.ts",
          before: "old",
          after: "new",
        },
      ],
      interventionTests: {
        frontend: ["packages/web-chat/src/utils/workflow-overview-model.test.ts"],
      },
    });
    assert.equal(prepareGateRes.ok, true);
    assert.equal(capturedGate.length, 2);
    assert.deepEqual(capturedGate[1].interventionEdits, [
      {
        role: "frontend",
        file: "packages/web-chat/src/api.ts",
        before: "old",
        after: "new",
      },
    ]);
    assert.deepEqual(capturedGate[1].interventionTests, {
      frontend: ["packages/web-chat/src/utils/workflow-overview-model.test.ts"],
    });

    // 4. Missing required key or unknown key in answerWorkflowGate fails with 400
    await assert.rejects(
      () =>
        api.answerWorkflowGate("wf_strict_start", {
          gateId: "",
          choice: "re-review",
          reason: "缺少 gateId",
        }),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("Missing required field: gateId") &&
        (err as { status?: number }).status === 400,
    );
    await assert.rejects(
      () =>
        api.answerWorkflowGate("wf_strict_start", {
          gateId: "gate-intervention-r2",
          choice: "re-review",
          reason: "携带非法未知键",
          ...({ unexpectedField: true } as Record<string, unknown>),
        }),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("Unknown field rejected by strict schema: unexpectedField") &&
        (err as { status?: number }).status === 400,
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("validateInterventionPrepareInput allows .tsx/.jsx test suffixes while rejecting dangerous or non-test suffixes", () => {
  const baseEdit = {
    role: "frontend" as const,
    file: "packages/web-chat/src/plugins/workflow-board/WorkflowRunDetailBody.tsx",
    before: "oldLabel",
    after: "newLabel",
  };

  const allowedFiles = [
    "packages/web-chat/src/plugins/workflow-board/WorkflowRunDetailBody.test.tsx",
    "packages/web-chat/src/plugins/workflow-board/WorkflowBoardTab.spec.tsx",
    "packages/web-chat/src/components/WorkflowOverviewStage.test.jsx",
    "packages/web-chat/src/components/WorkflowOverviewStage.spec.jsx",
    "packages/web-chat/src/utils/workflow-overview-model.test.ts",
    "packages/web-chat/src/utils/workflow-overview-model.spec.js",
    "packages/web-chat/src/utils/workflow-overview-model.test.mts",
    "packages/web-chat/src/utils/workflow-overview-model.spec.cjs",
  ];

  const validRes = validateInterventionPrepareInput({
    edits: [baseEdit],
    testsRaw: {
      backend: "",
      frontend: allowedFiles.join("\n"),
    },
    activeRoles: ["backend", "frontend"],
  });
  assert.equal(validRes.ok, true);
  if (validRes.ok) {
    assert.deepEqual(validRes.tests.frontend, allowedFiles);
  }

  const rejectedFiles = [
    "packages/web-chat/src/plugins/workflow-board/WorkflowRunDetailBody.tsx",
    "packages/web-chat/src/plugins/workflow-board/WorkflowRunDetailBody.jsx",
    "packages/web-chat/src/plugins/workflow-board/run.test.sh",
    "packages/web-chat/src/plugins/workflow-board/WorkflowRunDetailBody.test.tsx.bak",
    "packages/web-chat/src/plugins/workflow-board/WorkflowRunDetailBody.test.mtsx",
    "packages/web-chat/src/plugins/workflow-board/WorkflowRunDetailBody.test.tsx; rm -rf /",
    "packages/web-chat/src/plugins/workflow-board/config.spec.json",
  ];

  for (const badFile of rejectedFiles) {
    const res = validateInterventionPrepareInput({
      edits: [baseEdit],
      testsRaw: {
        backend: "",
        frontend: badFile,
      },
      activeRoles: ["backend", "frontend"],
    });
    assert.equal(res.ok, false, `expected suffix validator to reject: ${badFile}`);
    if (!res.ok) {
      assert.ok(
        res.error.includes("定向测试文件无效") && res.error.includes("jsx/tsx"),
        `unexpected error for ${badFile}: ${res.error}`,
      );
    }
  }
});

test("Proposal 1322 D01: convergence fuse uses neutral badge, reads custom thresholds, preserves takeover buttons, and surfaces 409 fingerprint/fuse errors", async () => {
  await withMiniDom(async (_doc, container) => {
    const fuseRun: WorkflowRunState = {
      ...makeCleanableRun("wf_fuse_ui_1", "防烧光收口测试任务", "2026-12-18T14:20:00.000Z"),
      projectRoomId: PROJECT_ROOM.id,
      status: "waiting_gate",
      currentStage: "review",
      currentRound: 12,
      options: {
        useWorktree: true,
        maxRounds: 5,
        gateMode: "bot-auto",
        skipFrontend: false,
        skipBackend: false,
        ...({
          maxTotalRepairRounds: 12,
          maxConsecutiveStagnantBotInterventions: 4,
        } as Record<string, unknown>),
      } as WorkflowRunState["options"],
      operationalCounters: {
        consecutiveStagnantBotInterventions: 2,
      } as unknown as WorkflowRunState["operationalCounters"],
      activeGate: {
        gateId: "gate-r12",
        gateKind: "review",
        round: 12,
        reason: "累计返修达到 12 轮，进入防烧光收口审查。",
        summary: "已触发防烧光收敛保险丝",
        blockingCount: 1,
        noteCount: 0,
        recommendedChoice: "summarize",
        allowedChoices: ["fix-all", "re-review", "summarize", "stop"],
        humanOnly: false,
        openedAt: "2026-12-18T14:20:00.000Z",
        authority: {
          gateMode: "bot-auto",
          authority: "project-bot",
          mustEscalateToHuman: false,
          escalationReasons: [],
          allowedBotChoices: ["summarize", "stop", "escalate"],
          ...({
            convergenceFuseTriggered: true,
            convergenceFuseReason: "max_total_repair_rounds",
            fuseSoftRetries: 1,
          } as Record<string, unknown>),
        } as unknown as NonNullable<WorkflowRunState["activeGate"]>["authority"],
      },
    };

    let refreshCount = 0;
    const gateCalls: Array<Record<string, unknown>> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = createStrictWorkflowFetchMock({
      onGate: (_runId, body) => {
        gateCalls.push(body);
        return new Response(
          JSON.stringify({
            ok: false,
            statusCode: 409,
            message: "检测到工作区指纹变化，禁止跳过独立审阅直接 summarize，请先执行 re-review。",
          }),
          { status: 409, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          <WorkflowRunDetailBody
            run={fuseRun}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {
              refreshCount += 1;
            }}
          />,
        );
      });

      const statusBadge = findElementByTestId(container, "active-gate-status-badge");
      assert.ok(statusBadge, "expected active gate status badge");
      assert.ok(statusBadge.textContent.includes("防烧光收口审查中"));
      assert.equal(
        String(statusBadge.className || "").includes("bg-rose-600"),
        false,
        "convergence fuse badge must be neutral, not red rose-600",
      );

      const fuseBanner = findElementByTestId(container, "convergence-fuse-banner");
      assert.ok(fuseBanner, "expected convergence fuse banner");
      assert.ok(fuseBanner.textContent.includes("累计返修 12/12 轮 · 连续无进展干预 2/4 次"));
      assert.ok(fuseBanner.textContent.includes("已触发 1 次非法续修 409 自纠拦截"));

      // Human takeover buttons remain available even when fuse is triggered
      const summarizeBtn = findButtonsByText(container, "进入最终总结")[0];
      assert.ok(summarizeBtn, "expected summarize takeover button");
      assert.ok(findButtonsByText(container, "直接复审")[0], "expected re-review button");
      assert.ok(findButtonsByText(container, "停止并保留现场")[0], "expected stop button");

      // Submitting summarize on 409 surfaces server message in alert and refreshes
      await act(async () => {
        summarizeBtn.click();
      });
      assert.equal(gateCalls.length, 1);
      assert.equal(gateCalls[0].choice, "summarize");
      assert.equal(refreshCount, 1);
      assert.ok(
        container.textContent.includes("检测到工作区指纹变化"),
        "409 fingerprint error must remain visible after refresh",
      );

      // WorkflowBoardTab switcher shows neutral fuse badge, and WorkflowOverviewStage shows neutral fuse strip
      await act(async () => {
        root!.render(
          <WorkflowBoardTab
            activeRoom={PROJECT_ROOM}
            allRooms={[PROJECT_ROOM]}
            workflowRuns={[fuseRun]}
            liveStageByKey={{}}
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {}}
          />,
        );
      });
      assert.ok(container.textContent.includes("防烧光收口"));

      await act(async () => {
        root!.render(
          <WorkflowOverviewStage
            workflowRuns={[fuseRun]}
            liveStageByKey={{}}
            rooms={[PROJECT_ROOM]}
            onRefreshRuns={async () => {}}
            onOpenProjectRoom={() => {}}
            onOpenStageSubRoom={() => {}}
          />,
        );
      });
      const overviewFuseStrip = findElementByTestId(container, "overview-convergence-fuse-strip");
      assert.ok(overviewFuseStrip, "expected neutral overview convergence fuse strip");
      assert.ok(overviewFuseStrip.textContent.includes("防烧光收口审查中"));
      assert.ok(overviewFuseStrip.textContent.includes("累计返修 12/12 轮 · 连续无进展干预 2/4 次"));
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

test("Proposal 1322 D02: finalReview.botSignoff is pinned at top of awaiting_final_review, omitted on legacy runs, and cleared after request_changes", async () => {
  await withMiniDom(async (_doc, container) => {
    const signedSummary =
      "已逐条核对核心功能验收与 29 项回归单测，剩余 1 项为宿主机外部依赖验证限制，已记录风险。";
    const signedRun: WorkflowRunState = {
      ...makeCleanableRun("wf_signoff_1", "签署总审任务", "2026-12-18T14:40:00.000Z"),
      projectRoomId: PROJECT_ROOM.id,
      status: "awaiting_final_review",
      currentStage: "summary",
      currentRound: 7,
      finalReview: {
        summarySubRoomId: null,
        overlappingFiles: [],
        finalizedBy: null,
        finalizedAt: null,
        summaryExcerpt: "主线改动汇总摘要文本",
        ...({
          botSignoff: {
            decidedAt: "2026-12-18T14:40:00.000Z",
            round: 7,
            gateId: "gate-r7",
            summary: signedSummary,
          },
        } as Record<string, unknown>),
      } as WorkflowRunState["finalReview"],
    };

    const clearedOrLegacyRun: WorkflowRunState = {
      ...makeCleanableRun("wf_signoff_1", "签署总审任务", "2026-12-18T14:45:00.000Z"),
      projectRoomId: PROJECT_ROOM.id,
      status: "awaiting_final_review",
      currentStage: "summary",
      currentRound: 8,
      finalReview: {
        summarySubRoomId: null,
        overlappingFiles: [],
        finalizedBy: null,
        finalizedAt: null,
        summaryExcerpt: "追加返修后的新摘要",
      },
    };

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          <WorkflowRunDetailBody
            run={signedRun}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {}}
          />,
        );
      });

      const signoffCard = findElementByTestId(container, "final-review-bot-signoff");
      assert.ok(signoffCard, "expected pinned botSignoff card on awaiting_final_review");
      assert.ok(signoffCard.textContent.includes("项目 Bot 自主把关审查结论"));
      assert.ok(signoffCard.textContent.includes("第 7 轮 · gate-r7"));
      assert.ok(signoffCard.textContent.includes(signedSummary));
      assert.ok(
        container.textContent.indexOf(signedSummary) <
          container.textContent.indexOf("主线改动汇总摘要文本"),
        "botSignoff card must be pinned above summaryExcerpt",
      );

      // Overview card also previews botSignoff
      await act(async () => {
        root!.render(
          <WorkflowOverviewStage
            workflowRuns={[signedRun]}
            liveStageByKey={{}}
            rooms={[PROJECT_ROOM]}
            onRefreshRuns={async () => {}}
            onOpenProjectRoom={() => {}}
            onOpenStageSubRoom={() => {}}
          />,
        );
      });
      const overviewSignoff = findElementByTestId(container, "overview-bot-signoff-strip");
      assert.ok(overviewSignoff, "expected overview botSignoff strip");
      assert.ok(overviewSignoff.textContent.includes(signedSummary));

      // After request_changes (or on legacy run without botSignoff), no blank signoff card renders
      await act(async () => {
        root!.render(
          <WorkflowRunDetailBody
            run={clearedOrLegacyRun}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {}}
          />,
        );
      });
      assert.equal(
        findElementByTestId(container, "final-review-bot-signoff"),
        null,
        "legacy or post-request_changes run without botSignoff must not render blank signoff card",
      );
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
    }
  });
});

test("Proposal 1322 start form validates and submits maxTotalRepairRounds and maxConsecutiveStagnantBotInterventions", async () => {
  await withMiniDom(async (_doc, container) => {
    const startPayloads: Array<Record<string, unknown>> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = createStrictWorkflowFetchMock({
      onStart: (body) => {
        startPayloads.push(body);
        return new Response(
          JSON.stringify({
            run: {
              ...makeCleanableRun("wf_started_1322", String(body.task || ""), "2026-12-18T14:50:00.000Z"),
              projectRoomId: PROJECT_ROOM.id,
            },
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          <WorkflowBoardTab
            activeRoom={PROJECT_ROOM}
            allRooms={[PROJECT_ROOM]}
            workflowRuns={[]}
            liveStageByKey={{}}
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {}}
          />,
        );
      });

      const openFormBtn = findButtonsByText(container, "新草案")[0];
      assert.ok(openFormBtn);
      await act(async () => {
        openFormBtn.click();
      });

      const taskTextarea = findElementsByTag(container, "textarea")[0];
      const inputs = findElementsByTag(container, "input");
      const rootInput = inputs.find((el) => el.type === "text");
      const totalFuseInput = findElementByAriaLabel(container, "累计返修保险丝");
      const stagnantFuseInput = findElementByAriaLabel(container, "连续无进展干预保险丝");
      assert.ok(rootInput && taskTextarea && totalFuseInput && stagnantFuseInput);

      await act(async () => {
        setElementValue(rootInput, "/home/martin/tedcub");
        setElementValue(taskTextarea, "实施防烧光保险丝测试任务");
        setElementValue(totalFuseInput, "0");
      });

      const launchBtn = findButtonsByText(container, "立即启动")[0];
      assert.ok(launchBtn);
      await act(async () => {
        launchBtn.click();
      });
      assert.equal(startPayloads.length, 0, "invalid fuse threshold must block submit");
      assert.ok(container.textContent.includes("累计返修保险丝上限须为 1–50 的整数"));

      await act(async () => {
        setElementValue(totalFuseInput, "18");
        setElementValue(stagnantFuseInput, "4");
      });
      await act(async () => {
        launchBtn.click();
      });

      assert.equal(startPayloads.length, 1);
      assert.equal(startPayloads[0].maxTotalRepairRounds, 18);
      assert.equal(startPayloads[0].maxConsecutiveStagnantBotInterventions, 4);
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

test("Proposal 1322 repair: bot_intervention summarize requires non-empty reason, preserves input on 400, succeeds on valid reason, while ordinary review summarizes directly", async () => {
  await withMiniDom(async (_doc, container) => {
    const interventionRun = makeBotInterventionRun({
      runId: "wf_bi_sum_1",
      gateId: "gate-intervention-r3",
      humanOnly: false,
      allowedChoices: ["instruct-backend", "fix-all", "re-review", "summarize", "stop"],
    });
    const ordinaryReviewRun = makeHostVerificationRun({
      runId: "wf_rev_sum_1",
      gateId: "gate-r3",
      gateKind: "review",
      humanOnly: false,
      allowedChoices: ["fix-all", "summarize", "stop"],
    });

    const gateCalls: Array<{ runId: string; body: Record<string, unknown> }> = [];
    const notices: string[] = [];
    let refreshCount = 0;

    const origFetch = globalThis.fetch;
    globalThis.fetch = createStrictWorkflowFetchMock({
      onGate: (runId, body) => {
        gateCalls.push({ runId, body });
        const reason = typeof body.reason === "string" ? body.reason.trim() : "";
        if (runId === "wf_bi_sum_1") {
          if (!reason) {
            return new Response(
              JSON.stringify({ error: "干预关口除 stop 外必须填写诊断或处理理由。" }),
              { status: 400, headers: { "Content-Type": "application/json" } },
            );
          }
          if (reason.length < 20) {
            return new Response(
              JSON.stringify({ error: "请补充不少于 20 字的收口验收与风险说明。" }),
              { status: 400, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              ok: true,
              statusCode: 200,
              message: "已记录干预收口理由并进入最终总结",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            statusCode: 200,
            message: "普通审阅关口已进入最终总结",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          <WorkflowRunDetailBody
            run={interventionRun}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onNotice={(msg) => notices.push(msg)}
            onRefreshRuns={async () => {
              refreshCount += 1;
            }}
          />,
        );
      });

      // 1. Clicking summarize on bot_intervention opens reason input instead of sending blank POST
      const summarizeBtn = findButtonsByText(container, "进入最终总结")[0];
      assert.ok(summarizeBtn, "expected summarize button on bot_intervention gate");
      await act(async () => {
        summarizeBtn.click();
      });
      assert.equal(
        gateCalls.length,
        0,
        "bot_intervention summarize must not submit empty reason directly",
      );
      assert.ok(container.textContent.includes("填写干预收口与进入最终总结理由（必填）"));

      const reasonTextarea = findElementsByTag(container, "textarea")[0];
      const confirmBtn = findButtonsByText(container, "确认进入总结")[0];
      assert.ok(reasonTextarea && confirmBtn);
      assert.equal(confirmBtn.disabled, true, "confirm button must stay disabled for empty input");

      // Whitespace-only input must still block submission
      await act(async () => {
        setElementValue(reasonTextarea, "   \n  ");
      });
      assert.equal(confirmBtn.disabled, true, "whitespace-only reason must remain disabled");
      await act(async () => {
        confirmBtn.click();
      });
      assert.equal(gateCalls.length, 0);

      // 2. Server 400 displays error and preserves typed reason without triggering refresh
      const shortReason = "理由过短";
      await act(async () => {
        setElementValue(reasonTextarea, shortReason);
      });
      assert.equal(confirmBtn.disabled, false);
      await act(async () => {
        confirmBtn.click();
      });
      assert.equal(gateCalls.length, 1);
      assert.deepEqual(gateCalls[0].body, {
        gateId: "gate-intervention-r3",
        choice: "summarize",
        decidedBy: "human",
        reason: shortReason,
      });
      assert.equal(refreshCount, 0, "400 must not refresh away user draft");
      assert.ok(container.textContent.includes("请补充不少于 20 字的收口验收与风险说明"));
      assert.equal(
        findElementsByTag(container, "textarea")[0]?.value,
        shortReason,
        "400 must preserve user input in reason textarea",
      );

      // 3. Valid reason succeeds (200), clears panel, notifies and refreshes
      const validReason =
        "已核对历轮独立审阅与前端单测全部通过，剩余问题已确认为环境外部限制，准予进入最终总结。";
      await act(async () => {
        setElementValue(findElementsByTag(container, "textarea")[0], validReason);
      });
      await act(async () => {
        findButtonsByText(container, "确认进入总结")[0].click();
      });
      assert.equal(gateCalls.length, 2);
      assert.deepEqual(gateCalls[1].body, {
        gateId: "gate-intervention-r3",
        choice: "summarize",
        decidedBy: "human",
        reason: validReason,
      });
      assert.equal(refreshCount, 1);
      assert.equal(notices[0], "已记录干预收口理由并进入最终总结");
      assert.equal(
        findButtonsByText(container, "确认进入总结").length,
        0,
        "reason panel should close after successful submit",
      );

      // 4. Ordinary review gate keeps direct human summarize without requiring reason panel
      await act(async () => {
        root!.render(
          <WorkflowRunDetailBody
            run={ordinaryReviewRun}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onNotice={(msg) => notices.push(msg)}
            onRefreshRuns={async () => {
              refreshCount += 1;
            }}
          />,
        );
      });
      const ordinarySummarizeBtn = findButtonsByText(container, "进入最终总结")[0];
      assert.ok(ordinarySummarizeBtn);
      await act(async () => {
        ordinarySummarizeBtn.click();
      });
      assert.equal(gateCalls.length, 3);
      assert.deepEqual(gateCalls[2], {
        runId: "wf_rev_sum_1",
        body: {
          gateId: "gate-r3",
          choice: "summarize",
          decidedBy: "human",
        },
      });
      assert.equal(refreshCount, 2);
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

test("Proposal 1136: WorkflowBoardTab submits optional title and WorkflowRunDetailBody Entry B lazily probes worktrees, Diff, and cleanup confirmation", async () => {
  await withMiniDom(async (_doc, container) => {
    const startPayloads: Array<Record<string, unknown>> = [];
    const fetchUrls: string[] = [];
    const notices: string[] = [];
    const origFetch = globalThis.fetch;

    const runA = {
      ...makeCleanableRun("wf_20261218_1553_348d", "实施提案 20261218-1136：详细任务正文", "2026-12-18T15:53:00.000Z"),
      projectRoomId: PROJECT_ROOM.id,
      proposalId: "20261218-1136-tedcub-workflow-semantic-naming-and-worktree-viz",
      title: "工作流语义命名与拓扑可视化",
      displayTitle: "工作流语义命名与拓扑可视化",
      proposalTitle: "Tedcub 工作流全链路语义命名与 Worktree 实时体检",
      proposalPath: "/proposals/20261218-1136.md",
    } as WorkflowRunState;

    const runB = {
      ...makeCleanableRun("wf_20261218_1600_9999", "另一条工作流任务", "2026-12-18T16:00:00.000Z"),
      projectRoomId: PROJECT_ROOM.id,
      displayTitle: "第二条工作流短标题",
    } as WorkflowRunState;

    let resolveSlowDiff: ((res: Response) => void) | null = null;
    const finalizeBodies: Array<{ runId: string; body: Record<string, unknown> }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || "GET").toUpperCase();
      fetchUrls.push(`${method} ${url}`);

      if (url === "/api/workflows/runs" && method === "POST") {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        startPayloads.push(body);
        return new Response(
          JSON.stringify({
            run: {
              ...runA,
              title: body.title,
              displayTitle: body.title,
            },
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "/api/workflows/runs/wf_20261218_1553_348d/worktrees" && method === "GET") {
        return new Response(
          JSON.stringify({
            generatedAt: "2026-12-18T08:05:00.000Z",
            runId: "wf_20261218_1553_348d",
            projectRoot: "/home/martin/tedcub",
            warnings: [],
            items: [
              {
                runId: "wf_20261218_1553_348d",
                displayTitle: "工作流语义命名与拓扑可视化",
                proposalTitle: "Tedcub 工作流全链路语义命名与 Worktree 实时体检",
                proposalId: "20261218-1136-tedcub-workflow-semantic-naming-and-worktree-viz",
                projectRoomId: PROJECT_ROOM.id,
                runStatus: "done",
                stageSubRoomId: "room_sub_be",
                role: "backend",
                branch: "wf/wf_20261218_1553_348d/backend",
                path: "/tmp/wt/wf_20261218_1553_348d/backend",
                exists: true,
                registeredInGit: true,
                baseCommit: {
                  hash: "f9eee62000000000000000000000000000000000",
                  shortHash: "f9eee62",
                  subject: "feat: base",
                  committedAt: "2026-12-18T07:00:00.000Z",
                },
                headCommit: {
                  hash: "abc1234000000000000000000000000000000000",
                  shortHash: "abc1234",
                  subject: "feat: resolver",
                  committedAt: "2026-12-18T08:00:00.000Z",
                },
                aheadCount: 2,
                behindMainCount: null,
                dirtyCount: 1,
                changedFiles: [
                  { path: "packages/server/src/z-other.ts", status: "M", additions: 10, deletions: 2 },
                  { path: "packages/sop-kernel/src/types.ts", status: "M", additions: 25, deletions: 0 },
                ],
                overlappingFiles: ["packages/sop-kernel/src/types.ts"],
                healthState: "awaiting_merge",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (
        url ===
          "/api/workflows/runs/wf_20261218_1553_348d/worktrees/backend/diff?file=packages%2Fsop-kernel%2Fsrc%2Ftypes.ts" &&
        method === "GET"
      ) {
        return new Promise<Response>((resolve) => {
          resolveSlowDiff = resolve;
        });
      }

      if (
        url ===
          "/api/workflows/runs/wf_20261218_1553_348d/worktrees/backend/diff?file=packages%2Fserver%2Fsrc%2Fz-other.ts" &&
        method === "GET"
      ) {
        return new Response(
          JSON.stringify({
            runId: "wf_20261218_1553_348d",
            role: "backend",
            file: "packages/server/src/z-other.ts",
            diff: "@@ -1,2 +1,3 @@\n-old line\n+new line",
            truncated: true,
            binary: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "/api/workflows/runs/wf_20261218_1553_348d/finalize" && method === "POST") {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        finalizeBodies.push({ runId: "wf_20261218_1553_348d", body });
        if (!body.force) {
          return new Response(
            JSON.stringify({
              ok: false,
              code: "CONFIRMATION_REQUIRED",
              requiresConfirmation: true,
              ...(finalizeBodies.length > 1 ? { confirmationId: "status-card-id" } : {}),
              warnings: ["backend worktree 有 1 处未提交改动"],
              message: "存在未提交改动",
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ ok: true, message: "已强制清理 worktree" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(JSON.stringify({ error: `Unexpected ${method} ${url}` }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);

      // 1. WorkflowBoardTab start form submits optional title & renders semantic notice
      await act(async () => {
        root!.render(
          <WorkflowBoardTab
            activeRoom={PROJECT_ROOM}
            allRooms={[PROJECT_ROOM]}
            workflowRuns={[runA]}
            liveStageByKey={{}}
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {}}
            onNotice={(msg) => notices.push(msg)}
          />,
        );
      });

      // Must NOT fetch run worktrees while WorktreeStatusCard is collapsed
      assert.equal(
        fetchUrls.filter((u) => u.includes("/worktrees")).length,
        0,
        "WorktreeStatusCard must stay lazy until expanded",
      );

      // Semantic title & proposal capsule rendered as primary visual
      assert.ok(container.textContent.includes("工作流语义命名与拓扑可视化"));
      assert.ok(container.textContent.includes("Tedcub 工作流全链路语义命名与 Worktree 实时体检"));

      // Submit start form with title
      await act(async () => {
        findButtonsByText(container, "新草案")[0].click();
      });
      const rootInput = findElementsByTag(container, "input").find((el) => el.type === "text");
      const titleInput = findElementByAriaLabel(container, "工作流短标题");
      const taskTextarea = findElementsByTag(container, "textarea")[0];
      assert.ok(rootInput && titleInput && taskTextarea);
      await act(async () => {
        setElementValue(rootInput, "/home/martin/tedcub");
        setElementValue(titleInput, "语义短标题提交测试");
        setElementValue(taskTextarea, "实施具体功能任务");
      });
      await act(async () => {
        findButtonsByText(container, "立即启动")[0].click();
      });
      assert.equal(startPayloads.length, 1);
      assert.equal(startPayloads[0].title, "语义短标题提交测试");
      assert.ok(notices.some((n) => n.includes("《语义短标题提交测试》")));

      // 2. Expand Entry B WorktreeStatusCard -> lazy fetch + null behindMainCount rendered as 未知 + overlap pinned first
      const toggleBtn = findButtonsByText(container, "Worktree 实时状态")[0];
      assert.ok(toggleBtn);
      await act(async () => {
        toggleBtn.click();
      });
      assert.ok(
        fetchUrls.includes("GET /api/workflows/runs/wf_20261218_1553_348d/worktrees"),
        "expanding WorktreeStatusCard must fetch run worktrees",
      );
      assert.ok(container.textContent.includes("落后 未知"), "null count must render as 未知");
      assert.ok(container.textContent.includes("重叠 1"), "overlap warning must render");

      // Expand files -> overlapping file must be pinned first
      const filesBtn = findButtonsByText(container, "文件 (2)")[0];
      assert.ok(filesBtn);
      await act(async () => {
        filesBtn.click();
      });
      const fileButtons = findButtonsByText(container, "packages/");
      assert.equal(fileButtons.length, 2);
      assert.ok(
        fileButtons[0].textContent.includes("packages/sop-kernel/src/types.ts"),
        "overlapping file must be pinned first",
      );

      // Click first file (stays slow), then click second file -> stale diff must not clobber newer file
      await act(async () => {
        fileButtons[0].click();
      });
      await act(async () => {
        fileButtons[1].click();
      });
      assert.ok(container.textContent.includes("+new line"));
      assert.ok(container.textContent.includes("64 KB 上限"), "truncated banner must show");

      // Resolve old diff late -> ignored because of abort / sequence guard
      await act(async () => {
        resolveSlowDiff?.(
          new Response(
            JSON.stringify({
              runId: "wf_20261218_1553_348d",
              role: "backend",
              file: "packages/sop-kernel/src/types.ts",
              diff: "+STALE_DIFF_SHOULD_NOT_APPEAR",
              truncated: false,
              binary: false,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      });
      assert.ok(!container.textContent.includes("STALE_DIFF_SHOULD_NOT_APPEAR"));

      // Trigger cleanup from WorktreeStatusCard -> 409 confirmation -> force cleanup
      const cleanBtn = findButtonsByText(container, "清理本工作流全部 WT")[0];
      assert.ok(cleanBtn);
      await act(async () => {
        cleanBtn.click();
      });
      assert.equal(finalizeBodies.length, 1);
      assert.deepEqual(finalizeBodies[0].body, { action: "cleanup_worktrees", force: false });
      assert.equal(findButtonsByText(container, "我已确认，强制清理 worktree").length, 0);
      await act(async () => {
        cleanBtn.click();
      });
      assert.deepEqual(finalizeBodies[1].body, { action: "cleanup_worktrees", force: false });
      assert.ok(container.textContent.includes("backend worktree 有 1 处未提交改动"));

      // Switching to runB clears pending confirmation and worktree card expansion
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
      assert.ok(!container.textContent.includes("backend worktree 有 1 处未提交改动"));
      assert.ok(container.textContent.includes("第二条工作流短标题"));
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

test("rework regression: WorkflowRunDetailBody cleanup handles two distinct 409s + TARGET_CHANGED and Entry B unknown probe state", async () => {
  await withMiniDom(async (_doc, container) => {
    const origFetch = globalThis.fetch;
    let finalizeCalls = 0;
    let worktreeProbeCalls = 0;
    let mutatedCount = 0;
    let refreshRunsCount = 0;
    let probeReturnsBroken = true;

    const baseRun = makeCleanableRun(
      "wf_20261218_1553_348d",
      "损坏基线回归测试",
      "2026-12-18T07:10:00.000Z",
    );
    const run: WorkflowRunState = {
      ...baseRun,
      status: "done",
      worktrees: {
        backend: {
          branch: "wf/348d/backend",
          path: "/tmp/wt/348d/backend",
          baseCommit: "f9eee62",
          status: "active",
        },
        frontend: null,
      },
    };

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method || "GET").toUpperCase();

      if (url === "/api/workflows/runs/wf_20261218_1553_348d/worktrees" && method === "GET") {
        worktreeProbeCalls += 1;
        return new Response(
          JSON.stringify({
            generatedAt: `2026-12-18T08:00:0${worktreeProbeCalls}.000Z`,
            runId: "wf_20261218_1553_348d",
            projectRoot: "/home/martin/tedcub",
            warnings: probeReturnsBroken ? ["基线提交不存在，Git 探测失败"] : [],
            items: [
              {
                runId: "wf_20261218_1553_348d",
                displayTitle: "损坏基线回归",
                projectRoomId: PROJECT_ROOM.id,
                runStatus: "done",
                stageSubRoomId: null,
                role: "backend",
                branch: "wf/348d/backend",
                path: "/tmp/wt/348d/backend",
                exists: true,
                registeredInGit: true,
                baseCommit: null,
                headCommit: null,
                aheadCount: null,
                behindMainCount: null,
                dirtyCount: probeReturnsBroken ? null : 0,
                changedFiles: [],
                overlappingFiles: [],
                healthState: "stale_dirty",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "/api/workflows/runs/wf_20261218_1553_348d/finalize" && method === "POST") {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        assert.equal(body.action, "cleanup_worktrees");
        finalizeCalls += 1;
        if (finalizeCalls === 1) {
          assert.deepEqual(body, { action: "cleanup_worktrees", force: false });
          return new Response(
            JSON.stringify({
              ok: false,
              code: "CONFIRMATION_REQUIRED",
              requiresConfirmation: true,
              confirmationId: "detail-a",
              warnings: ["初次告警：存在未合入提交"],
              message: "需要首次确认",
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          );
        }
        if (finalizeCalls === 2) {
          assert.deepEqual(body, { action: "cleanup_worktrees", force: true, confirmationId: "detail-a" });
          return new Response(
            JSON.stringify({
              ok: false,
              code: "CONFIRMATION_REQUIRED",
              requiresConfirmation: true,
              confirmationId: "detail-b",
              warnings: ["初次告警：存在未合入提交", "新增告警：发现未提交文件 dirty.ts"],
              message: "风险新增需再次确认",
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          );
        }
        assert.deepEqual(body, { action: "cleanup_worktrees", force: true, confirmationId: "detail-b" });
        return new Response(
          JSON.stringify({
            ok: false,
            code: "TARGET_CHANGED",
            message: "清理目标状态已变更",
          }),
          { status: 409, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(JSON.stringify({ error: `Unexpected ${method} ${url}` }), {
        status: 404,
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
            onWorktreesMutated={() => {
              mutatedCount += 1;
            }}
            onRefreshRuns={async () => {
              refreshRunsCount += 1;
            }}
          />,
        );
      });

      // 1. Expand Entry B card -> dirtyCount === null must display 文件: 未知, NOT 0 文件 or 无改动
      await act(async () => {
        findButtonsByText(container, "Worktree 实时状态")[0].click();
      });
      assert.equal(worktreeProbeCalls, 1);
      assert.ok(container.textContent.includes("文件: 未知"));
      assert.ok(!container.textContent.includes("0 文件"));

      await act(async () => {
        findButtonsByText(container, "文件 (未知)")[0].click();
      });
      assert.ok(container.textContent.includes("改动文件清单未知"));
      assert.ok(!container.textContent.includes("当前相对基线无文件改动。"));

      // Clicking Retry re-probes -> once dirtyCount=0 and changedFiles=[], shows empty message
      probeReturnsBroken = false;
      await act(async () => {
        findButtonsByText(container, "重试")[0].click();
      });
      assert.equal(worktreeProbeCalls, 2);
      assert.ok(container.textContent.includes("当前相对基线无文件改动。"));

      // 2. Trigger dual-end cleanup: 1st 409 -> 2nd 409 (force=true returns new warning) -> TARGET_CHANGED clears confirm & refreshes
      await act(async () => {
        findButtonsByText(container, "清理本工作流全部 WT")[0].click();
      });
      assert.ok(container.textContent.includes("初次告警：存在未合入提交"));
      assert.ok(!container.textContent.includes("dirty.ts"));

      await act(async () => {
        findButtonsByText(container, "我已确认，强制清理 worktree")[0].click();
      });
      assert.ok(
        container.textContent.includes("新增告警：发现未提交文件 dirty.ts"),
        "force=true returning 409 CONFIRMATION_REQUIRED must replace warnings and require re-confirm",
      );

      await act(async () => {
        findButtonsByText(container, "我已确认，强制清理 worktree")[0].click();
      });
      assert.equal(finalizeCalls, 3);
      assert.ok(
        !container.textContent.includes("新增告警：发现未提交文件 dirty.ts"),
        "TARGET_CHANGED must revoke pending confirmation",
      );
      assert.ok(container.textContent.includes("原确认已失效"));
      assert.equal(mutatedCount, 1);
      assert.equal(refreshRunsCount, 1);
      assert.equal(worktreeProbeCalls, 3, "TARGET_CHANGED must refresh expanded Entry B status card");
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

// ---------------------------------------------------------------------------
// Proposal 20261218-1147: Delivery Status Visualization & Bot Auto-Merge Tests
// ---------------------------------------------------------------------------

function findAllElementsByTestId(root: MiniNode, testId: string): MiniElement[] {
  const out: MiniElement[] = [];
  const walk = (node: MiniNode) => {
    if (node instanceof MiniElement && node.getAttribute("data-testid") === testId) {
      out.push(node);
    }
    for (const child of node.childNodes) walk(child);
  };
  walk(root);
  return out;
}

function makeDeliveryFixture(overrides: Partial<WorkflowDeliveryState> = {}): WorkflowDeliveryState {
  return {
    status: "unmerged",
    policy: "auto_p2_then_merge",
    approvedBy: null,
    approvedAt: null,
    mergeStartedAt: null,
    mergedAt: null,
    targetBranch: null,
    mergedCommits: [],
    p2Handled: [],
    verificationSummary: null,
    blockedReason: null,
    summary: null,
    updatedAt: "2026-12-19T04:00:00.000Z",
    updatedBy: "system",
    ...overrides,
  };
}

function attachDelivery(run: WorkflowRunState, delivery: WorkflowDeliveryState): WorkflowRunState {
  return {
    ...run,
    finalReview: {
      ...run.finalReview,
      ...({ delivery } as Record<string, unknown>),
    } as WorkflowRunState["finalReview"],
  };
}

test("Proposal 1147: strict API contract mock validates finalize delivery actions, rejects unknown/missing keys, and enforces query param whitelist", async () => {
  const origFetch = globalThis.fetch;
  const ALLOWED_KEYS_BY_ACTION: Record<string, Set<string>> = {
    approve_and_merge: new Set(["action", "policy", "mergeInstruction"]),
    retry_merge: new Set(["action", "mergeInstruction"]),
    mark_merged: new Set(["action", "mergedCommits", "targetBranch", "summary"]),
    mark_discarded: new Set(["action"]),
    mark_done: new Set(["action"]),
    request_changes: new Set(["action", "instruction"]),
    cleanup_worktrees: new Set(["action", "force", "confirmationId"]),
  };

  const capturedCalls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || "GET").toUpperCase();
    const parsedUrl = new URL(rawUrl, "http://127.0.0.1");

    // Strict query check for GET /api/workflows/runs (allows projectRoomId / cursor, rejects offset or unknown keys)
    if (parsedUrl.pathname === "/api/workflows/runs" && method === "GET") {
      const allowedQuery = new Set(["projectRoomId", "cursor"]);
      for (const key of parsedUrl.searchParams.keys()) {
        if (!allowedQuery.has(key)) {
          return new Response(
            JSON.stringify({ ok: false, code: "INVALID_ARGUMENT", message: `Unknown query key: ${key}` }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }
      }
      capturedCalls.push({ method, url: parsedUrl.pathname + parsedUrl.search });
      return new Response(JSON.stringify({ revision: 1, runs: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    const finalizeMatch = parsedUrl.pathname.match(/^\/api\/workflows\/runs\/([^/]+)\/finalize$/);
    if (finalizeMatch && method === "POST") {
      const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      const action = typeof body.action === "string" ? body.action : "";
      const allowed = ALLOWED_KEYS_BY_ACTION[action];
      if (!allowed) {
        return new Response(
          JSON.stringify({ ok: false, code: "INVALID_ARGUMENT", message: `Invalid action: ${action}` }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      for (const key of Object.keys(body)) {
        if (!allowed.has(key)) {
          return new Response(
            JSON.stringify({ ok: false, code: "INVALID_ARGUMENT", message: `Unknown body key: ${key}` }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }
      }
      if (action === "request_changes" && (typeof body.instruction !== "string" || !body.instruction.trim())) {
        return new Response(
          JSON.stringify({ ok: false, code: "INVALID_ARGUMENT", message: "Missing required key: instruction" }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      capturedCalls.push({ method, url: parsedUrl.pathname, body });
      return new Response(JSON.stringify({ ok: true, statusCode: 200, message: `ok:${action}` }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ ok: false, message: `Unexpected ${method} ${parsedUrl.pathname}` }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    // 1. Valid finalize actions pass strict key validation
    const res1 = await api.finalizeWorkflowRun("wf_1147", {
      action: "approve_and_merge",
      policy: "auto_p2_then_merge",
      mergeInstruction: "第 2 条 P2 延后",
    });
    assert.equal(res1.ok, true);

    const res2 = await api.finalizeWorkflowRun("wf_1147", {
      action: "retry_merge",
      mergeInstruction: "已解决冲突",
    });
    assert.equal(res2.ok, true);

    const res3 = await api.finalizeWorkflowRun("wf_1147", {
      action: "mark_merged",
      mergedCommits: ["55d91d4"],
      targetBranch: "main",
      summary: "手工验证通过",
    });
    assert.equal(res3.ok, true);

    const res4 = await api.finalizeWorkflowRun("wf_1147", {
      action: "mark_discarded",
    });
    assert.equal(res4.ok, true);

    // 2. Unknown body key is rejected (never silently swallowed)
    await assert.rejects(
      () =>
        api.finalizeWorkflowRun("wf_1147", {
          action: "mark_discarded",
          unexpectedKey: true,
        } as unknown as Parameters<typeof api.finalizeWorkflowRun>[1]),
      /Unknown body key: unexpectedKey/,
    );

    // 3. Missing required key for request_changes is rejected
    await assert.rejects(
      () =>
        api.finalizeWorkflowRun("wf_1147", {
          action: "request_changes",
        } as unknown as Parameters<typeof api.finalizeWorkflowRun>[1]),
      /Missing required key: instruction/,
    );

    // 4. Valid query (cursor) passes while invalid query (offset) is rejected
    const okCursorRes = await fetch("/api/workflows/runs?projectRoomId=room_1&cursor=abc");
    assert.equal(okCursorRes.status, 200);
    const badOffsetRes = await fetch("/api/workflows/runs?projectRoomId=room_1&offset=20");
    assert.equal(badOffsetRes.status, 400);
    const badBody = (await badOffsetRes.json()) as { code?: string };
    assert.equal(badBody.code, "INVALID_ARGUMENT");

    assert.equal(capturedCalls.length, 5);
    assert.deepEqual(capturedCalls[0].body, {
      action: "approve_and_merge",
      policy: "auto_p2_then_merge",
      mergeInstruction: "第 2 条 P2 延后",
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Proposal 1147: WorkflowOverviewStage renders all 6 delivery badges, unmerged filter counts, blocked/legacy strips, and copies full commit hash", async () => {
  await withMiniDom(async (_doc, container) => {
    const writes: string[] = [];
    const notices: string[] = [];
    const openedProjectRooms: string[] = [];
    const navigatorWithClipboard = globalThis.navigator as unknown as {
      clipboard?: { writeText(value: string): Promise<void> };
    };
    navigatorWithClipboard.clipboard = {
      writeText: async (text) => {
        writes.push(text);
      },
    };

    const fullCommitHash = "55d91d4a7c8b9e0f1234567890abcdef12345678";
    const runs: WorkflowRunState[] = [
      {
        ...makeCleanableRun("wf_dev", "正在研发", "2026-12-19T04:01:00.000Z"),
        status: "running",
        currentStage: "dev",
      },
      {
        ...makeCleanableRun("wf_legacy_done", "历史未合入任务", "2026-12-19T04:02:00.000Z"),
        status: "done",
        currentStage: null,
        finalReview: {
          summarySubRoomId: null,
          summaryExcerpt: "历史总结",
          overlappingFiles: ["packages/web-chat/src/api.ts"],
          finalizedBy: "human",
          finalizedAt: "2026-12-18T10:00:00.000Z",
        },
      },
      attachDelivery(
        {
          ...makeCleanableRun("wf_merging", "Bot 合入中任务", "2026-12-19T04:03:00.000Z"),
          status: "done",
          currentStage: null,
        },
        makeDeliveryFixture({
          status: "merging",
          approvedBy: "human",
          approvedAt: "2026-12-19T04:03:00.000Z",
          mergeStartedAt: "2026-12-19T04:03:00.000Z",
          targetBranch: "main",
          updatedAt: "2026-12-19T04:03:00.000Z",
          updatedBy: "human",
        }),
      ),
      attachDelivery(
        {
          ...makeCleanableRun("wf_merged", "已合入任务", "2026-12-19T04:04:00.000Z"),
          status: "done",
          currentStage: null,
        },
        makeDeliveryFixture({
          status: "merged",
          approvedBy: "human",
          mergedAt: "2026-12-19T04:04:00.000Z",
          targetBranch: "main",
          mergedCommits: [fullCommitHash],
          p2Handled: [{ findingSummary: "优化提示文案", action: "fixed" }],
          verificationSummary: "npm run typecheck: 0 errors",
          updatedAt: "2026-12-19T04:04:00.000Z",
          updatedBy: "project-bot",
        }),
      ),
      attachDelivery(
        {
          ...makeCleanableRun("wf_blocked", "受阻任务", "2026-12-19T04:05:00.000Z"),
          status: "done",
          currentStage: null,
        },
        makeDeliveryFixture({
          status: "merge_blocked",
          approvedBy: "human",
          blockedReason: "合并冲突：workflow-runner.ts 第 4390 行",
          updatedAt: "2026-12-19T04:05:00.000Z",
          updatedBy: "project-bot",
        }),
      ),
      attachDelivery(
        {
          ...makeCleanableRun("wf_discarded", "归档不合入任务", "2026-12-19T04:06:00.000Z"),
          status: "done",
          currentStage: null,
        },
        makeDeliveryFixture({
          status: "discarded",
          updatedAt: "2026-12-19T04:06:00.000Z",
          updatedBy: "human",
        }),
      ),
    ];

    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => {
        root.render(
          <WorkflowOverviewStage
            workflowRuns={runs}
            rooms={[PROJECT_ROOM]}
            liveStageByKey={{}}
            onRefreshRuns={async () => {}}
            onOpenProjectRoom={(roomId) => openedProjectRooms.push(roomId)}
            onOpenStageSubRoom={() => {}}
            onNotice={(msg) => notices.push(msg)}
          />,
        );
      });

      // 1. All 6 delivery statuses render corresponding badges
      const badges = findAllElementsByTestId(container, "workflow-delivery-badge");
      const statuses = badges.map((el) => el.getAttribute("data-delivery-status")).sort();
      assert.deepEqual(statuses, [
        "discarded",
        "merge_blocked",
        "merged",
        "merging",
        "not_ready",
        "unmerged",
      ]);

      // Verify badge labels and overlapping files badge
      assert.ok(container.textContent.includes("研发中"));
      assert.ok(container.textContent.includes("待合入"));
      assert.ok(container.textContent.includes("Bot 合入中"));
      assert.ok(container.textContent.includes("已合入 main@55d91d4"));
      assert.ok(container.textContent.includes("合入受阻"));
      assert.ok(container.textContent.includes("已归档不合入"));
      assert.ok(findElementByTestId(container, "overview-overlapping-files-badge"));

      // Blocked strip & legacy missing-receipt strip are visibly highlighted
      assert.ok(findElementByTestId(container, "overview-delivery-blocked-strip")?.textContent.includes("workflow-runner.ts"));
      assert.ok(findElementByTestId(container, "overview-delivery-legacy-strip")?.textContent.includes("缺少交付回执"));

      // Copy commit button copies FULL commit hash
      const copyCommitBtn = findElementByTestId(container, "overview-copy-commit");
      assert.ok(copyCommitBtn);
      await act(async () => {
        copyCommitBtn.click();
      });
      assert.deepEqual(writes, [fullCommitHash]);
      assert.ok(notices.some((n) => n.includes("已复制")));

      // Quick button for merging opens project room
      const roomBtn = findButtonsByText(container, "查看母房进度")[0];
      assert.ok(roomBtn);
      await act(async () => {
        roomBtn.click();
      });
      assert.deepEqual(openedProjectRooms, ["room_proj_1"]);

      // 2. Clicking "待合入" filter pill filters strictly to unmerged runs (count = 1)
      const unmergedFilterBtn = findButtonsByText(container, "待合入")[0];
      assert.ok(unmergedFilterBtn);
      assert.ok(unmergedFilterBtn.textContent.includes("1"));
      await act(async () => {
        unmergedFilterBtn.click();
      });
      const filteredBadges = findAllElementsByTestId(container, "workflow-delivery-badge");
      assert.equal(filteredBadges.length, 1);
      assert.equal(filteredBadges[0].getAttribute("data-delivery-status"), "unmerged");
    } finally {
      await act(async () => root.unmount());
    }
  });
});

test("Proposal 1147: awaiting_final_review renders worktrees/overlaps/latest-P2, prevents duplicate approve_and_merge submit, and refreshes on 409 without auto-retry", async () => {
  await withMiniDom(async (_doc, container) => {
    const origFetch = globalThis.fetch;
    const finalizeBodies: Array<Record<string, unknown>> = [];
    let resolveFirstFetch: ((res: Response) => void) | null = null;
    let refreshCount = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || "GET").toUpperCase();
      assert.equal(method, "POST");
      assert.equal(url, "/api/workflows/runs/wf_approve_1/finalize");
      const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      finalizeBodies.push(body);
      return await new Promise<Response>((resolve) => {
        resolveFirstFetch = resolve;
      });
    }) as typeof fetch;

    const run: WorkflowRunState = {
      ...makeCleanableRun("wf_approve_1", "总审一键授权", "2026-12-19T04:10:00.000Z"),
      status: "awaiting_final_review",
      finalReview: {
        summarySubRoomId: null,
        summaryExcerpt: "前后端单测通过",
        overlappingFiles: ["packages/web-chat/src/api.ts"],
        finalizedBy: null,
        finalizedAt: null,
      },
      reviews: [
        {
          round: 1,
          subRoomId: "room_rev_1",
          verdict: "CHANGES_REQUESTED",
          blockingCount: 1,
          noteCount: 1,
          summary: "旧轮次",
          contractCheck: "PASS",
          requiredChecks: [],
          findings: [
            { severity: "P2", owner: "frontend", location: "old.tsx:1", problem: "旧轮次P2不应出现", suggestion: "无需处理" },
          ],
          recordedAt: "2026-12-19T03:00:00.000Z",
        },
        {
          round: 2,
          subRoomId: "room_rev_2",
          verdict: "PASS",
          blockingCount: 0,
          noteCount: 1,
          summary: "终审通过",
          contractCheck: "PASS",
          requiredChecks: [],
          findings: [
            { severity: "P1", owner: "backend", location: "be.ts:2", problem: "非P2项", suggestion: "保留说明" },
            { severity: "P2", owner: "frontend", location: "Detail.tsx:88", problem: "按钮文案可更紧凑", suggestion: "精简字数" },
          ],
          recordedAt: "2026-12-19T04:00:00.000Z",
        },
      ],
    };

    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => {
        root.render(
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

      // Worktree paths, overlapping files, ONLY latest-round P2, and permission transparency hint
      const wtSummary = findElementByTestId(container, "delivery-worktree-summary");
      assert.ok(wtSummary?.textContent.includes("/tmp/wt/wf_approve_1/backend"));
      assert.ok(wtSummary?.textContent.includes("/tmp/wt/wf_approve_1/frontend"));
      assert.ok(findElementByTestId(container, "delivery-overlapping-files")?.textContent.includes("packages/web-chat/src/api.ts"));
      const p2Box = findElementByTestId(container, "delivery-p2-findings");
      assert.ok(p2Box?.textContent.includes("按钮文案可更紧凑"));
      assert.ok(!p2Box?.textContent.includes("旧轮次P2不应出现"));
      assert.ok(!p2Box?.textContent.includes("非P2项"));
      assert.ok(findElementByTestId(container, "approve-merge-permission-hint")?.textContent.includes("绝不自动 git push"));

      // Open merge options, switch policy to merge_only and fill mergeInstruction
      await act(async () => {
        findElementByTestId(container, "toggle-merge-options")!.click();
      });
      await act(async () => {
        setElementValue(findElementByTestId(container, "merge-policy-select")!, "merge_only");
        setElementValue(findElementByTestId(container, "merge-instruction-input")!, "  第 1 条 P2 延后  ");
      });

      // Click primary approve button twice rapidly -> must only dispatch ONE request
      const approveBtn = findElementByTestId(container, "btn-approve-and-merge")!;
      await act(async () => {
        approveBtn.click();
        approveBtn.click();
      });
      assert.equal(finalizeBodies.length, 1);
      assert.deepEqual(finalizeBodies[0], {
        action: "approve_and_merge",
        policy: "merge_only",
        mergeInstruction: "第 1 条 P2 延后",
      });

      // Return 409 MERGE_IN_PROGRESS -> refreshes run, shows friendly error, does NOT auto-retry
      await act(async () => {
        resolveFirstFetch!(
          new Response(
            JSON.stringify({ ok: false, code: "MERGE_IN_PROGRESS" }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          ),
        );
      });
      assert.equal(finalizeBodies.length, 1, "409 must never auto-retry approve_and_merge");
      assert.equal(refreshCount, 1, "409 must trigger run refresh");
      assert.ok(container.textContent.includes("正在合入中"));
    } finally {
      globalThis.fetch = origFetch;
      await act(async () => root.unmount());
    }
  });
});

test("Proposal 1147: merging lock & 5-min retry, merge_blocked retry, manual mark_merged (no fabricated branch/hash + invalid hash guard), merged receipt, mark_discarded, and run-switch reset", async () => {
  const ALLOWED_FINALIZE_KEYS_BY_ACTION: Record<string, Set<string>> = {
    approve_and_merge: new Set(["action", "policy", "mergeInstruction"]),
    retry_merge: new Set(["action", "mergeInstruction"]),
    mark_merged: new Set(["action", "mergedCommits", "targetBranch", "summary"]),
    mark_discarded: new Set(["action"]),
    mark_done: new Set(["action"]),
    request_changes: new Set(["action", "instruction"]),
    cleanup_worktrees: new Set(["action", "force", "confirmationId"]),
  };

  const assertStrictFinalizeRequest = (
    input: string | URL | Request,
    init: RequestInit | undefined,
    expectedRunId: string,
  ): { url: string; body: Record<string, unknown> } => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || "GET").toUpperCase();
    assert.equal(method, "POST", `Expected POST for finalize, got ${method}`);
    const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
    assert.equal(parsedUrl.pathname, `/api/workflows/runs/${expectedRunId}/finalize`);
    assert.equal(parsedUrl.search, "", "finalize endpoint must not send unexpected query params");
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    const action = typeof body.action === "string" ? body.action : "";
    const allowed = ALLOWED_FINALIZE_KEYS_BY_ACTION[action];
    assert.ok(allowed, `Unexpected finalize action: ${action}`);
    for (const key of Object.keys(body)) {
      assert.ok(allowed.has(key), `Unknown finalize body key "${key}" for action "${action}"`);
    }
    return { url: parsedUrl.pathname, body };
  };

  await withMiniDom(async (_doc, container) => {
    const origFetch = globalThis.fetch;
    const writes: string[] = [];
    const navigatorWithClipboard = globalThis.navigator as unknown as {
      clipboard?: { writeText(value: string): Promise<void> };
    };
    navigatorWithClipboard.clipboard = {
      writeText: async (text) => {
        writes.push(text);
      },
    };

    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const validated = assertStrictFinalizeRequest(input, init, "wf_b1");
      calls.push(validated);
      return new Response(JSON.stringify({ ok: true, statusCode: 200, message: "操作成功" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const nowIso = new Date().toISOString();
    const staleMergingIso = new Date(Date.now() - 6 * 60 * 1000).toISOString();

    const freshMergingRun = attachDelivery(
      { ...makeCleanableRun("wf_m1", "正在合入", nowIso), status: "done", currentStage: null },
      makeDeliveryFixture({
        status: "merging",
        approvedBy: "human",
        approvedAt: nowIso,
        mergeStartedAt: nowIso,
        updatedAt: nowIso,
        updatedBy: "human",
      }),
    );

    const staleMergingRun = attachDelivery(
      { ...makeCleanableRun("wf_m1", "静默超时合入", staleMergingIso), status: "done", currentStage: null },
      makeDeliveryFixture({
        status: "merging",
        approvedBy: "human",
        approvedAt: staleMergingIso,
        mergeStartedAt: staleMergingIso,
        updatedAt: staleMergingIso,
        updatedBy: "human",
      }),
    );

    const blockedRun = attachDelivery(
      { ...makeCleanableRun("wf_b1", "受阻任务", nowIso), status: "done", currentStage: null },
      makeDeliveryFixture({
        status: "merge_blocked",
        approvedBy: "human",
        blockedReason: "单测失败：workflow-delivery.test.ts",
        updatedAt: nowIso,
        updatedBy: "project-bot",
      }),
    );

    const manualNoHashMergedRun = attachDelivery(
      { ...makeCleanableRun("wf_h1", "无哈希手工合入", nowIso), status: "done", currentStage: null },
      makeDeliveryFixture({
        status: "merged",
        mergedCommits: [],
        targetBranch: null,
        mergedAt: nowIso,
        updatedAt: nowIso,
        updatedBy: "human",
      }),
    );

    const botMergedRun = attachDelivery(
      { ...makeCleanableRun("wf_h2", "Bot合入回执", nowIso), status: "done", currentStage: null },
      makeDeliveryFixture({
        status: "merged",
        targetBranch: "main",
        mergedCommits: ["abcdef1234567890"],
        p2Handled: [
          { findingSummary: "修补空态文案", action: "fixed", note: "已补单测" },
          { findingSummary: "重构动画", action: "deferred" },
          { findingSummary: "格式调整", action: "skipped" },
        ],
        verificationSummary: "npm run typecheck && npm run build:web OK",
        mergedAt: nowIso,
        updatedAt: nowIso,
        updatedBy: "project-bot",
      }),
    );

    const root = createRoot(container as unknown as Element);
    try {
      // 1. Fresh merging: cleanup disabled, retry disabled (< 5 min)
      await act(async () => {
        root.render(
          <WorkflowRunDetailBody
            run={freshMergingRun}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {}}
          />,
        );
      });
      assert.ok(findElementByTestId(container, "delivery-merging-card"));
      assert.equal(findElementByTestId(container, "btn-retry-merge")?.disabled, true);
      const cleanupBtns = findButtonsByText(container, "清理 worktree 现场");
      assert.equal(cleanupBtns[0]?.disabled, true);

      // 2. Stale merging (>= 5 min): retry enabled
      await act(async () => {
        root.render(
          <WorkflowRunDetailBody
            run={staleMergingRun}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {}}
          />,
        );
      });
      assert.equal(findElementByTestId(container, "btn-retry-merge")?.disabled, false);

      // 3. merge_blocked: shows blockedReason, supports retry_merge & manual mark_merged & mark_discarded
      await act(async () => {
        root.render(
          <WorkflowRunDetailBody
            run={blockedRun}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {}}
          />,
        );
      });
      assert.ok(findElementByTestId(container, "delivery-blocked-reason")?.textContent.includes("workflow-delivery.test.ts"));

      await act(async () => {
        findElementByTestId(container, "btn-retry-merge")!.click();
      });
      await act(async () => {
        setElementValue(findElementByTestId(container, "retry-merge-input")!, "已手动修好单测");
      });
      await act(async () => {
        findElementByTestId(container, "btn-confirm-retry-merge")!.click();
      });
      assert.deepEqual(calls.at(-1), {
        url: "/api/workflows/runs/wf_b1/finalize",
        body: { action: "retry_merge", mergeInstruction: "已手动修好单测" },
      });

      // Manual mark_merged: invalid commit hash blocked inline; empty commits + empty branch sends exact { action: "mark_merged" }
      await act(async () => {
        findElementByTestId(container, "btn-open-manual-merged")!.click();
      });
      await act(async () => {
        setElementValue(findElementByTestId(container, "manual-commits-input")!, "not-hex!!!");
      });
      await act(async () => {
        findElementByTestId(container, "btn-confirm-manual-merged")!.click();
      });
      assert.ok(findElementByTestId(container, "manual-mark-merged-error")?.textContent.includes("无效的提交哈希"));
      assert.equal(calls.length, 1, "invalid hash must not call API");

      await act(async () => {
        setElementValue(findElementByTestId(container, "manual-commits-input")!, "");
      });
      await act(async () => {
        findElementByTestId(container, "btn-confirm-manual-merged")!.click();
      });
      assert.deepEqual(calls.at(-1), {
        url: "/api/workflows/runs/wf_b1/finalize",
        body: { action: "mark_merged" },
      });

      // Discard confirmation -> mark_discarded
      await act(async () => {
        findElementByTestId(container, "btn-open-discard")!.click();
      });
      assert.ok(findElementByTestId(container, "delivery-discard-confirm"));

      // Switching runId clears pending discard confirmation & manual form state
      await act(async () => {
        root.render(
          <WorkflowRunDetailBody
            run={manualNoHashMergedRun}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {}}
          />,
        );
      });
      assert.equal(findElementByTestId(container, "delivery-discard-confirm"), null);
      assert.ok(
        findElementByTestId(container, "delivery-manual-no-hash")?.textContent.includes(
          "人工标记已合入，未提供提交哈希",
        ),
      );
      assert.ok(!findElementByTestId(container, "delivery-merged-card")?.textContent.includes("main"));

      // Bot merged receipt shows copyable full commit pill, p2Handled badges, and verificationSummary
      await act(async () => {
        root.render(
          <WorkflowRunDetailBody
            run={botMergedRun}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRefreshRuns={async () => {}}
          />,
        );
      });
      const commitPill = findElementByTestId(container, "delivery-commit-pill");
      assert.ok(commitPill);
      assert.ok(commitPill.textContent.includes("abcdef1"));
      await act(async () => {
        commitPill.click();
      });
      assert.deepEqual(writes, ["abcdef1234567890"]);
      const p2HandledList = findElementByTestId(container, "delivery-p2-handled-list");
      assert.ok(p2HandledList?.textContent.includes("已顺手修复"));
      assert.ok(p2HandledList?.textContent.includes("延后记录"));
      assert.ok(p2HandledList?.textContent.includes("跳过"));
      assert.ok(findElementByTestId(container, "delivery-verification-summary")?.textContent.includes("build:web OK"));
    } finally {
      globalThis.fetch = origFetch;
      await act(async () => root.unmount());
    }
  });
});

test("Proposal 1147: merged_cleanable hint shows only when probe succeeds and all existing worktrees are merged_cleanable", async () => {
  // Pure helper boundary assertions
  const makeWorktreeSnapshotItem = (exists: boolean) => ({
    runId: "wf_1",
    displayTitle: "测试运行",
    projectRoomId: PROJECT_ROOM.id,
    runStatus: "done" as const,
    stageSubRoomId: null,
    role: "backend" as const,
    branch: "b",
    path: "/wt/b",
    exists,
    registeredInGit: exists,
    baseCommit: exists ? { hash: "aaa1111", shortHash: "aaa1111", subject: "base", committedAt: "2026-12-19T00:00:00Z" } : null,
    headCommit: exists ? { hash: "bbb2222", shortHash: "bbb2222", subject: "head", committedAt: "2026-12-19T00:00:00Z" } : null,
    aheadCount: 0,
    behindMainCount: 0,
    dirtyCount: 0,
    changedFiles: [],
    overlappingFiles: [],
    healthState: "merged_cleanable" as const,
    runCreatedAt: "2026-12-19T00:00:00Z",
    runUpdatedAt: "2026-12-19T00:30:00Z",
  });

  assert.equal(areAllExistingWorktreesMergedCleanable(null, false), false);
  assert.equal(
    areAllExistingWorktreesMergedCleanable(
      { generatedAt: "2026-12-19T00:00:00Z", runId: "wf_1", projectRoot: "/tmp/tedcub", warnings: [], items: [] },
      false,
    ),
    false,
  );
  assert.equal(
    areAllExistingWorktreesMergedCleanable(
      {
        generatedAt: "2026-12-19T00:00:00Z",
        runId: "wf_1",
        projectRoot: "/tmp/tedcub",
        warnings: [],
        items: [makeWorktreeSnapshotItem(false)],
      },
      false,
    ),
    false,
    "missing directory must never imply merged",
  );
  assert.equal(
    areAllExistingWorktreesMergedCleanable(
      {
        generatedAt: "2026-12-19T00:00:00Z",
        runId: "wf_1",
        projectRoot: "/tmp/tedcub",
        warnings: [],
        items: [makeWorktreeSnapshotItem(true)],
      },
      true,
    ),
    false,
    "probe failure must never imply merged",
  );
  assert.equal(
    areAllExistingWorktreesMergedCleanable(
      {
        generatedAt: "2026-12-19T00:00:00Z",
        runId: "wf_1",
        projectRoot: "/tmp/tedcub",
        warnings: [],
        items: [makeWorktreeSnapshotItem(true)],
      },
      false,
    ),
    true,
  );

  // parseManualMergedCommitsInput & validateDeliveryTextInput v2 contract coverage
  assert.deepEqual(parseManualMergedCommitsInput(""), { ok: true, commits: [] });
  assert.deepEqual(parseManualMergedCommitsInput("55d91d4, c347194 55d91d4"), {
    ok: true,
    commits: ["55d91d4", "c347194"],
  });
  assert.equal(parseManualMergedCommitsInput("zzzz").ok, false);
  assert.equal(parseManualMergedCommitsInput("55d91d4\0").ok, false, "NUL char must be rejected");
  const seventeenCommits = Array.from({ length: 17 }, (_, i) =>
    `${(i + 1).toString(16).padStart(7, "0")}`,
  ).join(" ");
  assert.equal(parseManualMergedCommitsInput(seventeenCommits).ok, false, ">16 commits must be rejected");
  assert.equal(validateDeliveryTextInput("main", "目标分支", 255).ok, true);
  assert.equal(validateDeliveryTextInput("a".repeat(256), "目标分支", 255).ok, false);
  assert.equal(validateDeliveryTextInput("bad\0branch", "目标分支", 255).ok, false);
  assert.equal(validateDeliveryTextInput("x".repeat(4001), "合入附言", 4000).ok, false);
  assert.equal(shouldRefreshOnDeliveryError(409, "MERGE_IN_PROGRESS"), true);
  assert.equal(shouldRefreshOnDeliveryError(503, "DELIVERY_WAKE_FAILED"), true);
  assert.equal(shouldRefreshOnDeliveryError(503, "GIT_VERIFY_FAILED"), true);
  assert.equal(shouldRefreshOnDeliveryError(400, "INVALID_ARGUMENT"), false);
});

test("Proposal 1147 v2: 503 DELIVERY_WAKE_FAILED refreshes run without auto-retry and frontend blocks oversized/NUL inputs before fetch", async () => {
  await withMiniDom(async (_doc, container) => {
    const origFetch = globalThis.fetch;
    let fetchCount = 0;
    let refreshCount = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || "GET").toUpperCase();
      assert.equal(method, "POST");
      assert.equal(rawUrl, "/api/workflows/runs/wf_v2_err/finalize");
      const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      assert.equal(body.action, "approve_and_merge");
      const allowedKeys = new Set(["action", "policy", "mergeInstruction"]);
      for (const key of Object.keys(body)) {
        assert.ok(allowedKeys.has(key), `Unexpected key: ${key}`);
      }
      fetchCount += 1;
      return new Response(
        JSON.stringify({
          ok: false,
          code: "DELIVERY_WAKE_FAILED",
          message: "未能唤醒项目母房，可在详情中重试。",
        }),
        { status: 503, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const run: WorkflowRunState = {
      ...makeCleanableRun("wf_v2_err", "契约v2校验与刷新", "2026-12-19T05:00:00.000Z"),
      status: "awaiting_final_review",
    };

    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => {
        root.render(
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

      // 1. NUL char in mergeInstruction is blocked client-side without calling fetch
      await act(async () => {
        findElementByTestId(container, "toggle-merge-options")!.click();
      });
      await act(async () => {
        setElementValue(findElementByTestId(container, "merge-instruction-input")!, "bad\0note");
      });
      await act(async () => {
        findElementByTestId(container, "btn-approve-and-merge")!.click();
      });
      assert.equal(fetchCount, 0, "NUL mergeInstruction must not dispatch fetch");
      assert.ok(container.textContent.includes("NUL"));

      // 2. Oversized targetBranch (>255) in manual mark_merged is blocked client-side without calling fetch
      await act(async () => {
        findElementByTestId(container, "btn-open-manual-merged")!.click();
      });
      await act(async () => {
        setElementValue(findElementByTestId(container, "manual-branch-input")!, "b".repeat(256));
      });
      await act(async () => {
        findElementByTestId(container, "btn-confirm-manual-merged")!.click();
      });
      assert.equal(fetchCount, 0, "oversized targetBranch must not dispatch fetch");
      assert.ok(findElementByTestId(container, "manual-mark-merged-error")?.textContent.includes("255"));

      // 3. Valid approve_and_merge receiving 503 DELIVERY_WAKE_FAILED triggers refresh and does NOT auto-retry
      await act(async () => {
        setElementValue(findElementByTestId(container, "merge-instruction-input")!, "按策略执行");
      });
      await act(async () => {
        findElementByTestId(container, "btn-approve-and-merge")!.click();
      });
      assert.equal(fetchCount, 1, "DELIVERY_WAKE_FAILED must never auto-retry");
      assert.equal(refreshCount, 1, "DELIVERY_WAKE_FAILED must trigger onRefreshRuns");
      assert.ok(container.textContent.includes("未能唤醒项目母房"));
    } finally {
      globalThis.fetch = origFetch;
      await act(async () => root.unmount());
    }
  });
});

test("Proposal 1147 r2: 503 GIT_VERIFY_FAILED syncs rooms + refreshes run, and merge_blocked renders truncated/incomplete gitEvidence hint", async () => {
  await withMiniDom(async (_doc, container) => {
    const origFetch = globalThis.fetch;
    let fetchCount = 0;
    let refreshCount = 0;
    const syncedRoomSnapshots: VirtualRoom[][] = [];

    const archivedRoomsSnapshot: VirtualRoom[] = [
      { ...PROJECT_ROOM, name: "tedcub · 已同步归档" },
    ];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || "GET").toUpperCase();
      assert.equal(method, "POST");
      assert.equal(rawUrl, "/api/workflows/runs/wf_r2_evidence/finalize");
      const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      fetchCount += 1;
      if (body.action === "approve_and_merge") {
        const allowed = new Set(["action", "policy", "mergeInstruction"]);
        for (const key of Object.keys(body)) {
          assert.ok(allowed.has(key), `Unexpected approve_and_merge key: ${key}`);
        }
        return new Response(
          JSON.stringify({
            ok: false,
            statusCode: 503,
            code: "GIT_VERIFY_FAILED",
            message: "无法完整采集待合入文件证据，请人工核对本地分支。",
            rooms: archivedRoomsSnapshot,
          }),
          { status: 503, headers: { "Content-Type": "application/json" } },
        );
      }
      assert.equal(body.action, "mark_merged");
      const allowedManual = new Set(["action", "mergedCommits", "targetBranch", "summary"]);
      for (const key of Object.keys(body)) {
        assert.ok(allowedManual.has(key), `Unexpected mark_merged key: ${key}`);
      }
      return new Response(
        JSON.stringify({ ok: true, statusCode: 200, message: "人工交付记录已保存。", rooms: archivedRoomsSnapshot }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const awaitingRun: WorkflowRunState = {
      ...makeCleanableRun("wf_r2_evidence", "证据完整性校验", "2026-12-19T05:20:00.000Z"),
      status: "awaiting_final_review",
    };

    const truncatedBlockedRun = attachDelivery(
      { ...makeCleanableRun("wf_r2_evidence", "证据截断受阻", "2026-12-19T05:21:00.000Z"), status: "done", currentStage: null },
      makeDeliveryFixture({
        status: "merge_blocked",
        approvedBy: "human",
        targetBranch: "main",
        blockedReason: "待合入文件超过自动采集上限，无法自动核验完整合入。",
        updatedAt: "2026-12-19T05:21:00.000Z",
        updatedBy: "system",
        gitEvidence: {
          targetTip: "0123456789abcdef0123456789abcdef01234567",
          complete: false,
          truncated: true,
          fileCount: 150,
          byteCount: 17 * 1024 * 1024,
          files: [],
        },
      }),
    );

    const incompleteBlockedRun = attachDelivery(
      { ...makeCleanableRun("wf_r2_evidence", "证据不完整受阻", "2026-12-19T05:22:00.000Z"), status: "done", currentStage: null },
      makeDeliveryFixture({
        status: "merge_blocked",
        approvedBy: "human",
        targetBranch: "main",
        blockedReason: "部分工作树未就绪，无法自动核验完整合入。",
        updatedAt: "2026-12-19T05:22:00.000Z",
        updatedBy: "system",
        gitEvidence: {
          targetTip: "0123456789abcdef0123456789abcdef01234567",
          complete: false,
          truncated: false,
          fileCount: 3,
          byteCount: 1024,
          files: [],
        },
      }),
    );

    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => {
        root.render(
          <WorkflowRunDetailBody
            run={awaitingRun}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRoomsUpdated={(rooms) => {
              syncedRoomSnapshots.push(rooms);
            }}
            onRefreshRuns={async () => {
              refreshCount += 1;
            }}
          />,
        );
      });

      // 1. approve_and_merge -> 503 GIT_VERIFY_FAILED with rooms payload syncs rooms and refreshes without retry
      await act(async () => {
        findElementByTestId(container, "btn-approve-and-merge")!.click();
      });
      assert.equal(fetchCount, 1, "503 GIT_VERIFY_FAILED must never auto-retry");
      assert.equal(refreshCount, 1, "503 GIT_VERIFY_FAILED must trigger onRefreshRuns");
      assert.equal(syncedRoomSnapshots.length, 1, "503 error payload rooms must be forwarded to onRoomsUpdated");
      assert.equal(syncedRoomSnapshots[0][0].name, "tedcub · 已同步归档");
      assert.ok(container.textContent.includes("无法完整采集待合入文件证据"));

      // 2. Truncated gitEvidence on merge_blocked renders explicit limit hint with file count
      await act(async () => {
        root.render(
          <WorkflowRunDetailBody
            run={truncatedBlockedRun}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRoomsUpdated={(rooms) => {
              syncedRoomSnapshots.push(rooms);
            }}
            onRefreshRuns={async () => {
              refreshCount += 1;
            }}
          />,
        );
      });
      const truncHint = findElementByTestId(container, "delivery-evidence-incomplete-hint");
      assert.ok(truncHint, "truncated gitEvidence must show incomplete evidence hint");
      assert.ok(truncHint.textContent.includes("自动采集上限"));
      assert.ok(truncHint.textContent.includes("150"));
      assert.ok(truncHint.textContent.includes("标记已手动合入"));
      assert.equal(
        findElementByTestId(container, "btn-retry-merge")?.disabled,
        true,
        "truncated gitEvidence must disable retry (Runner would reuse the broken evidence)",
      );

      // 3. Non-truncated incomplete gitEvidence renders incomplete hint and allows manual mark_merged
      await act(async () => {
        root.render(
          <WorkflowRunDetailBody
            run={incompleteBlockedRun}
            liveStageByKey={{}}
            showOverviewHeader
            onOpenStageSubRoom={() => {}}
            onRoomsUpdated={(rooms) => {
              syncedRoomSnapshots.push(rooms);
            }}
            onRefreshRuns={async () => {
              refreshCount += 1;
            }}
          />,
        );
      });
      const incompleteHint = findElementByTestId(container, "delivery-evidence-incomplete-hint");
      assert.ok(incompleteHint?.textContent.includes("Git 证据不完整"));
      assert.equal(
        findElementByTestId(container, "btn-retry-merge")?.disabled,
        true,
        "incomplete gitEvidence must disable retry",
      );

      await act(async () => {
        findElementByTestId(container, "btn-open-manual-merged")!.click();
      });
      await act(async () => {
        setElementValue(findElementByTestId(container, "manual-branch-input")!, "main");
        setElementValue(findElementByTestId(container, "manual-commits-input")!, "a1b2c3d");
      });
      await act(async () => {
        findElementByTestId(container, "btn-confirm-manual-merged")!.click();
      });
      assert.equal(fetchCount, 2);
      assert.equal(refreshCount, 2);
    } finally {
      globalThis.fetch = origFetch;
      await act(async () => root.unmount());
    }
  });
});
