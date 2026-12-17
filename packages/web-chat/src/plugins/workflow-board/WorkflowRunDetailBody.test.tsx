import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { VirtualRoom, WorkflowRunState, WorkflowStageRuntimeState } from "@chat-sop/sop-kernel/types";
import { api } from "../../api";
import { WorkflowBoardTab } from "./WorkflowBoardTab";
import {
  WorkflowRunDetailBody,
  canSubmitForcedCleanup,
  extractCleanupConfirmationWarnings,
} from "./WorkflowRunDetailBody";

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
  style: Record<string, string> = {};
  value = "";
  checked = false;
  disabled = false;
  type = "";

  constructor(tagName: string, doc: MiniDocument, ns = "http://www.w3.org/1999/xhtml") {
    super(1, tagName.toUpperCase(), doc);
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = ns;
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
  focus() {}
  blur() {}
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

function withMiniDom<T>(fn: (doc: MiniDocument, container: MiniElement) => Promise<T>): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const saved = {
    window: g.window,
    document: g.document,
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
  const win: Record<string, unknown> = {
    document: doc,
    navigator: { userAgent: "node-test" },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    HTMLElement: MiniElement,
    HTMLIFrameElement: MiniIFrameElement,
    Element: MiniElement,
    Node: MiniNode,
    Event: MiniEvent,
    CustomEvent: MiniEvent,
    getComputedStyle: () => ({}),
  };
  doc.defaultView = win;

  g.window = win;
  g.document = doc;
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
    for (const [key, val] of Object.entries(saved)) {
      if (val === undefined) {
        delete g[key];
      } else {
        g[key] = val;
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
