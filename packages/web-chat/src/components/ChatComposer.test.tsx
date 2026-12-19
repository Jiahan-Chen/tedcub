import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { HealthInfo } from "../api";
import { loadLlmCatalog, resetLlmCatalogStoreForTest } from "../utils/llm-catalog-store";

type ChatComposerModule = typeof import("./ChatComposer");
let cachedChatComposerModule: ChatComposerModule | null = null;
async function loadChatComposer(): Promise<ChatComposerModule["ChatComposer"]> {
  if (!cachedChatComposerModule) {
    // Must import after globalThis.document is initialized so @radix-ui/react-use-layout-effect
    // binds to React.useLayoutEffect rather than its SSR no-op fallback.
    cachedChatComposerModule = await import("./ChatComposer");
  }
  return cachedChatComposerModule.ChatComposer;
}

// ---------------------------------------------------------------------------
// Minimal in-memory DOM shim for React 19 + Radix Popover in node:test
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
  button = 0;
  ctrlKey = false;
  pointerType = "mouse";
  constructor(
    type: string,
    init?: { bubbles?: boolean; cancelable?: boolean; key?: string; button?: number },
  ) {
    this.type = type;
    this.bubbles = Boolean(init?.bubbles);
    this.cancelable = Boolean(init?.cancelable);
    this.key = init?.key;
    if (typeof init?.button === "number") this.button = init.button;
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
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get previousSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }
  get parentElement(): MiniElement | null {
    return this.parentNode instanceof MiniElement ? this.parentNode : null;
  }
  get isConnected(): boolean {
    return this.nodeType === 9 || (this.parentNode?.isConnected ?? false);
  }

  contains(other: MiniNode | null): boolean {
    let cur: MiniNode | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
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
  style: Record<string, string> & { setProperty?: (k: string, v: string) => void } = {};
  value = "";
  checked = false;
  disabled = false;
  type = "";
  scrollHeight = 42;
  clientHeight = 42;
  clientWidth = 320;
  offsetWidth = 320;
  offsetHeight = 42;
  scrollTop = 0;
  scrollLeft = 0;
  tabIndex = 0;

  constructor(tagName: string, doc: MiniDocument, ns = "http://www.w3.org/1999/xhtml") {
    super(1, tagName.toUpperCase(), doc);
    this.tagName = ns === "http://www.w3.org/2000/svg" ? tagName : tagName.toUpperCase();
    this.namespaceURI = ns;
    this.style.setProperty = (k: string, v: string) => {
      this.style[k] = v;
    };
  }

  get className(): string {
    return this.attributes.get("class") ?? "";
  }
  set className(val: string) {
    this.attributes.set("class", String(val));
  }
  get id(): string {
    return this.attributes.get("id") ?? "";
  }
  set id(val: string) {
    this.attributes.set("id", String(val));
  }
  get children(): MiniElement[] {
    return this.childNodes.filter((c): c is MiniElement => c instanceof MiniElement);
  }

  setAttribute(name: string, val: string) {
    const str = String(val);
    this.attributes.set(name, str);
    if (name === "disabled") this.disabled = true;
    if (name === "type") this.type = str;
    if (name === "value") this.value = str;
    if (name.startsWith("data-")) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[camel] = str;
    }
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

  matches(selector: string): boolean {
    const trimmed = selector.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      const inner = trimmed.slice(1, -1);
      const eq = inner.indexOf("=");
      if (eq === -1) return this.hasAttribute(inner);
      const k = inner.slice(0, eq).trim();
      const v = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
      return this.getAttribute(k) === v;
    }
    return this.tagName.toUpperCase() === trimmed.toUpperCase();
  }

  closest(selector: string): MiniElement | null {
    const parts = selector
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    let cur: MiniNode | null = this;
    while (cur) {
      if (cur instanceof MiniElement) {
        const el = cur;
        if (parts.some((p) => el.matches(p))) {
          return el;
        }
      }
      cur = cur.parentNode;
    }
    return null;
  }

  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = [];
    const visit = (node: MiniNode) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          if (child.matches(selector)) out.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  getBoundingClientRect() {
    return {
      top: 100,
      left: 100,
      bottom: 140,
      right: 420,
      width: 320,
      height: 40,
      x: 100,
      y: 100,
      toJSON: () => ({}),
    };
  }

  remove() {
    if (this.parentNode) {
      this.parentNode.removeChild(this);
    }
  }

  insertAdjacentElement(position: string, el: MiniElement): MiniElement {
    if (position === "afterbegin") {
      return this.insertBefore(el, this.firstChild);
    }
    if (position === "beforeend") {
      return this.appendChild(el);
    }
    if (position === "beforebegin" && this.parentNode) {
      return this.parentNode.insertBefore(el, this);
    }
    if (position === "afterend" && this.parentNode) {
      return this.parentNode.insertBefore(el, this.nextSibling);
    }
    return this.appendChild(el);
  }

  click() {
    if (this.disabled) return;
    this.dispatchEvent(new MiniEvent("click", { bubbles: true, cancelable: true }));
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }
  blur() {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = null;
    }
  }
  setSelectionRange() {}
  scrollIntoView() {}
}

class MiniDocument extends MiniNode {
  defaultView: unknown;
  documentElement: MiniElement;
  head: MiniElement;
  body: MiniElement;
  activeElement: MiniElement | null = null;

  constructor() {
    super(9, "#document", null as unknown as MiniDocument);
    this.ownerDocument = this;
    this.documentElement = new MiniElement("html", this);
    this.head = new MiniElement("head", this);
    this.body = new MiniElement("body", this);
    this.documentElement.appendChild(this.head);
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
  createRange() {
    return {
      setStart() {},
      setEnd() {},
      commonAncestorContainer: this.body,
      getBoundingClientRect: () => this.body.getBoundingClientRect(),
    };
  }
  createTreeWalker(root: MiniNode, _whatToShow?: number, filter?: { acceptNode?: (n: MiniNode) => number }) {
    const nodes: MiniNode[] = [];
    const visit = (node: MiniNode) => {
      for (const child of node.childNodes) {
        if (!filter?.acceptNode || filter.acceptNode(child) === 1) {
          nodes.push(child);
        }
        visit(child);
      }
    };
    visit(root);
    let idx = -1;
    return {
      currentNode: root,
      nextNode() {
        idx += 1;
        if (idx >= nodes.length) return null;
        this.currentNode = nodes[idx];
        return this.currentNode;
      },
    };
  }
  querySelectorAll(selector: string): MiniElement[] {
    return this.documentElement.querySelectorAll(selector);
  }
  querySelector(selector: string): MiniElement | null {
    return this.documentElement.querySelector(selector);
  }
}

function findElements(root: MiniNode, predicate: (el: MiniElement) => boolean): MiniElement[] {
  const out: MiniElement[] = [];
  const visit = (node: MiniNode) => {
    for (const child of node.childNodes) {
      if (child instanceof MiniElement) {
        if (predicate(child)) out.push(child);
        visit(child);
      }
    }
  };
  visit(root);
  return out;
}

async function withMiniDom<T>(
  fn: (doc: MiniDocument, container: MiniElement) => Promise<T>,
): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const keys = [
    "window",
    "document",
    "navigator",
    "IS_REACT_ACT_ENVIRONMENT",
    "HTMLElement",
    "HTMLIFrameElement",
    "HTMLInputElement",
    "HTMLTextAreaElement",
    "HTMLSelectElement",
    "HTMLButtonElement",
    "Element",
    "SVGElement",
    "Node",
    "Event",
    "CustomEvent",
    "MouseEvent",
    "PointerEvent",
    "KeyboardEvent",
    "ResizeObserver",
    "MutationObserver",
    "NodeFilter",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "getComputedStyle",
  ];
  for (const k of keys) {
    saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  }

  const doc = new MiniDocument();
  class MiniIFrameElement extends MiniElement {}
  class MiniResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  class MiniMutationObserver {
    observe() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  }

  const winListeners = new Map<string, Set<(ev: MiniEvent) => void>>();
  const computedStyleFn = () => ({
    overflowY: "visible",
    overflowX: "visible",
    overflow: "visible",
    display: "block",
    position: "static",
    transform: "none",
    direction: "ltr",
    animationName: "none",
    visibility: "visible",
    getPropertyValue: () => "",
  });

  const win = {
    document: doc,
    location: { origin: "http://127.0.0.1:3789", href: "http://127.0.0.1:3789/" },
    innerWidth: 1280,
    innerHeight: 800,
    HTMLIFrameElement: MiniIFrameElement,
    HTMLElement: MiniElement,
    HTMLInputElement: MiniElement,
    HTMLTextAreaElement: MiniElement,
    HTMLSelectElement: MiniElement,
    HTMLButtonElement: MiniElement,
    Element: MiniElement,
    SVGElement: MiniElement,
    Node: MiniNode,
    Event: MiniEvent,
    CustomEvent: MiniEvent,
    MouseEvent: MiniEvent,
    PointerEvent: MiniEvent,
    KeyboardEvent: MiniEvent,
    ResizeObserver: MiniResizeObserver,
    MutationObserver: MiniMutationObserver,
    getComputedStyle: computedStyleFn,
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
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
      for (const cb of [...(winListeners.get(ev.type) ?? [])]) cb(ev);
      return !ev.defaultPrevented;
    },
  };
  doc.defaultView = win;

  const setGlobal = (k: string, v: unknown) => {
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  };

  setGlobal("window", win);
  setGlobal("document", doc);
  setGlobal("navigator", { language: "zh-CN", userAgent: "node-test" });
  setGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setGlobal("HTMLElement", MiniElement);
  setGlobal("HTMLIFrameElement", MiniIFrameElement);
  setGlobal("HTMLInputElement", MiniElement);
  setGlobal("HTMLTextAreaElement", MiniElement);
  setGlobal("HTMLSelectElement", MiniElement);
  setGlobal("HTMLButtonElement", MiniElement);
  setGlobal("Element", MiniElement);
  setGlobal("SVGElement", MiniElement);
  setGlobal("Node", MiniNode);
  setGlobal("Event", MiniEvent);
  setGlobal("CustomEvent", MiniEvent);
  setGlobal("MouseEvent", MiniEvent);
  setGlobal("PointerEvent", MiniEvent);
  setGlobal("KeyboardEvent", MiniEvent);
  setGlobal("ResizeObserver", MiniResizeObserver);
  setGlobal("MutationObserver", MiniMutationObserver);
  setGlobal("NodeFilter", { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 });
  setGlobal("requestAnimationFrame", win.requestAnimationFrame);
  setGlobal("cancelAnimationFrame", win.cancelAnimationFrame);
  setGlobal("getComputedStyle", computedStyleFn);

  const container = doc.createElement("div");
  doc.body.appendChild(container);

  try {
    return await fn(doc, container);
  } finally {
    for (const [k, desc] of saved.entries()) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete g[k];
    }
  }
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeHealth(options?: {
  multipleModules?: boolean;
  defaultModel?: string;
}): HealthInfo {
  const defaultModel = options?.defaultModel ?? "gemini-helium-medium";
  const modules = [
    {
      id: "gemini-cli",
      enabled: true,
      available: true,
      defaultModel,
      models: ["gemini-4-neon-high"],
      lifecycle: "on-demand-cli" as const,
    },
    ...(options?.multipleModules
      ? [
          {
            id: "codex-cli",
            enabled: true,
            available: true,
            defaultModel: "gpt-6.3-astra",
            models: ["gpt-6.3-astra"],
            lifecycle: "on-demand-cli" as const,
          },
        ]
      : []),
  ];
  return {
    ok: true,
    kernelConfig: {
      rolloverSoftTokenLimit: 60000,
      autoRolloverBaton: true,
      rolloverCarryoverTurns: 2,
    },
    llm: {
      mode: "gemini-cli",
      apiProtocol: "openai-completions",
      baseUrl: "",
      model: defaultModel,
      hasApiKey: false,
      zenGateRunning: false,
      availableModels: [],
      geminiCliModels: ["gemini-4-neon-high"],
    },
    modules,
    providers: [
      {
        id: "gemini-cli",
        name: "Antigravity CLI",
        nameZh: "Antigravity (agy)",
        shortName: "Antigravity",
        shortNameZh: "Antigravity",
        active: true,
        presetModels: ["gemini-4-neon-high"],
      },
    ],
  } as unknown as HealthInfo;
}

const INITIAL_CATALOG = {
  modules: [
    {
      mode: "gemini-cli",
      defaultModel: "gemini-helium",
      source: "live",
      models: [
        {
          id: "gemini-helium",
          displayName: "Gemini Helium",
          rawModelId: "gemini-helium-medium",
          supportsReasoning: true,
          effortLevels: ["low", "medium", "high", "xhigh"],
          defaultEffort: "medium",
          effortModelMap: {
            low: "gemini-helium-low",
            medium: "gemini-helium-medium",
            high: "gemini-helium-high",
            xhigh: "gemini-helium-xhigh",
          },
          providerGroup: "agy-gemini",
        },
        {
          id: "gemini-pro-orchestrator-neon",
          displayName: "Orchestrator (Neon)",
          rawModelId: "gemini-pro-orchestrator-neon",
          supportsReasoning: false,
          effortLevels: [],
          providerGroup: "agy-gemini",
        },
      ],
    },
  ],
};

const REFRESHED_CATALOG = {
  modules: [
    {
      mode: "gemini-cli",
      defaultModel: "gemini-helium",
      source: "live",
      models: [
        ...INITIAL_CATALOG.modules[0].models,
        {
          id: "deepseek-r2",
          displayName: "DeepSeek R2",
          rawModelId: "deepseek-r2-high",
          supportsReasoning: true,
          effortLevels: ["high"],
          defaultEffort: "high",
          effortModelMap: {
            high: "deepseek-r2-high",
          },
          providerGroup: "agy-3p",
        },
      ],
    },
  ],
};

function createStrictComposerFetch(
  catalogHandler: (refresh: boolean, seq: number) => Promise<Response>,
) {
  const catalogCalls: Array<{ url: string; refresh: boolean }> = [];
  let catalogSeq = 0;

  const mockFetch: typeof fetch = async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || "GET").toUpperCase();
    const parsed = new URL(rawUrl, "http://127.0.0.1:3789");

    if (parsed.pathname === "/api/quotas" && method === "GET" && parsed.search === "") {
      return makeJsonResponse({ providers: [] });
    }
    if (parsed.pathname === "/api/llm/catalog") {
      assert.equal(method, "GET", "catalog endpoint only accepts GET");
      for (const [k, v] of parsed.searchParams.entries()) {
        assert.equal(k, "refresh", `unexpected query key: ${k}`);
        assert.equal(v, "1", `unexpected refresh value: ${v}`);
      }
      const refresh = parsed.searchParams.get("refresh") === "1";
      catalogSeq += 1;
      catalogCalls.push({ url: rawUrl, refresh });
      return catalogHandler(refresh, catalogSeq);
    }

    throw new Error(`Unexpected fetch in ChatComposer test: ${method} ${rawUrl}`);
  };

  return { mockFetch, catalogCalls };
}

test("ChatComposer renders official displayName, refreshes via ?refresh=1, and updates live dropdown", async () => {
  resetLlmCatalogStoreForTest();
  const prevFetch = globalThis.fetch;
  let resolveRefresh!: (res: Response) => void;
  const refreshDeferred = new Promise<Response>((res) => {
    resolveRefresh = res;
  });

  const { mockFetch, catalogCalls } = createStrictComposerFetch(async (refresh) => {
    if (!refresh) return makeJsonResponse(INITIAL_CATALOG);
    return refreshDeferred;
  });
  globalThis.fetch = mockFetch;

  try {
    await withMiniDom(async (doc, container) => {
      const ChatComposer = await loadChatComposer();
      const selectedCalls: Array<{ modelId: string; mode?: string; effort?: string | null }> = [];
      let root: Root | null = null;
      try {
        await act(async () => {
          root = createRoot(container as unknown as HTMLElement);
          root.render(
            React.createElement(ChatComposer, {
              value: "",
              attachments: [],
              health: makeHealth({ multipleModules: true }),
              roomPreferredLlm: { mode: "gemini-cli", model: "gemini-helium-medium" },
              onChange: () => {},
              onAttachmentsChange: () => {},
              onSubmit: () => {},
              onSelectModel: (modelId, mode, effort) => {
                selectedCalls.push({ modelId, mode, effort });
              },
            }),
          );
        });

        // Allow initial catalog fetch effect to settle
        await act(async () => {
          await new Promise((r) => setTimeout(r, 10));
        });

        assert.equal(catalogCalls.length, 1);
        assert.equal(catalogCalls[0].url, "/api/llm/catalog");

        // Trigger pill shows official displayName "Gemini Helium" and title contains model ID
        const triggerBtn = findElements(
          doc.body,
          (el) => el.tagName === "BUTTON" && (el.getAttribute("title") || "").includes("点击随时切换"),
        )[0];
        assert.ok(triggerBtn, "model picker trigger button should exist");
        assert.ok(triggerBtn.textContent.includes("Gemini Helium"), "trigger pill must display official displayName");
        assert.ok((triggerBtn.getAttribute("title") || "").includes("gemini-helium"), "trigger tooltip must include model id");

        // Open model picker popover
        await act(async () => {
          triggerBtn.click();
        });

        // Verify live dropdown items show official displayName + id hint + hover title
        const heliumItem = findElements(
          doc.body,
          (el) => el.tagName === "BUTTON" && el.getAttribute("data-model-id") === "gemini-helium",
        )[0];
        assert.ok(heliumItem, "gemini-helium dropdown button should render");
        assert.ok(heliumItem.textContent.includes("Gemini Helium"));
        assert.ok(heliumItem.textContent.includes("gemini-helium"));
        assert.ok((heliumItem.getAttribute("title") || "").includes("low / medium / high / xhigh"));

        const orchestratorItem = findElements(
          doc.body,
          (el) => el.tagName === "BUTTON" && el.getAttribute("data-model-id") === "gemini-pro-orchestrator-neon",
        )[0];
        assert.ok(orchestratorItem, "orchestrator-neon dropdown button should render");
        assert.ok(orchestratorItem.textContent.includes("Orchestrator (Neon)"));

        // Click the Refresh button inside the model popover
        const refreshBtn = findElements(
          doc.body,
          (el) => el.tagName === "BUTTON" && el.getAttribute("aria-label") === "刷新模型列表",
        )[0];
        assert.ok(refreshBtn, "refresh button must be visible inside model popover");

        await act(async () => {
          refreshBtn.click();
        });

        assert.equal(catalogCalls.length, 2, "clicking refresh must invoke GET /api/llm/catalog?refresh=1");
        assert.equal(catalogCalls[1].url, "/api/llm/catalog?refresh=1");
        assert.equal(catalogCalls[1].refresh, true);
        assert.equal(refreshBtn.disabled, true, "refresh button must be disabled while loading");

        // Resolve refresh with newly discovered DeepSeek R2
        await act(async () => {
          resolveRefresh(makeJsonResponse(REFRESHED_CATALOG));
          await new Promise((r) => setTimeout(r, 10));
        });

        assert.equal(refreshBtn.disabled, false, "refresh button re-enables after completion");
        const deepseekItem = findElements(
          doc.body,
          (el) => el.tagName === "BUTTON" && el.getAttribute("data-model-id") === "deepseek-r2",
        )[0];
        assert.ok(deepseekItem, "newly discovered DeepSeek R2 must appear immediately after refresh");
        assert.ok(deepseekItem.textContent.includes("DeepSeek R2"));

        // Selecting DeepSeek R2 submits base model ID + effort
        await act(async () => {
          deepseekItem.click();
        });
        assert.deepEqual(selectedCalls, [
          { modelId: "deepseek-r2", mode: "gemini-cli", effort: "high" },
        ]);
      } finally {
        if (root) {
          await act(async () => {
            root!.unmount();
          });
        }
      }
    });
  } finally {
    globalThis.fetch = prevFetch;
    resetLlmCatalogStoreForTest();
  }
});

test("ChatComposer echoes historical Argon room config without polluting live catalog or triggering writeback", async () => {
  resetLlmCatalogStoreForTest();
  const prevFetch = globalThis.fetch;
  const { mockFetch } = createStrictComposerFetch(async () => makeJsonResponse(INITIAL_CATALOG));
  globalThis.fetch = mockFetch;

  try {
    await withMiniDom(async (doc, container) => {
      const ChatComposer = await loadChatComposer();
      const selectedCalls: unknown[] = [];
      let root: Root | null = null;
      try {
        await act(async () => {
          root = createRoot(container as unknown as HTMLElement);
          root.render(
            React.createElement(ChatComposer, {
              value: "",
              attachments: [],
              health: makeHealth({ multipleModules: false, defaultModel: "gemini-pro-orchestrator-argon" }),
              roomPreferredLlm: { mode: "gemini-cli", model: "gemini-pro-orchestrator-argon" },
              onChange: () => {},
              onAttachmentsChange: () => {},
              onSubmit: () => {},
              onSelectModel: (...args) => {
                selectedCalls.push(args);
              },
            }),
          );
        });

        await act(async () => {
          await new Promise((r) => setTimeout(r, 10));
        });

        // Trigger pill echoes historical Argon model
        const triggerBtn = findElements(
          doc.body,
          (el) => el.tagName === "BUTTON" && (el.getAttribute("title") || "").includes("点击随时切换"),
        )[0];
        assert.ok(triggerBtn.textContent.includes("gemini-pro-orchestrator-argon"));

        // Open single-module popover
        await act(async () => {
          triggerBtn.click();
        });

        // Single-module layout must ALSO expose the refresh button
        const refreshBtn = findElements(
          doc.body,
          (el) => el.tagName === "BUTTON" && el.getAttribute("aria-label") === "刷新模型列表",
        )[0];
        assert.ok(refreshBtn, "single-module popover must include refresh button");

        // Live model buttons must ONLY contain the 2 live models (NO Argon)
        const liveButtons = findElements(
          doc.body,
          (el) => el.tagName === "BUTTON" && el.hasAttribute("data-model-id"),
        );
        assert.deepEqual(
          liveButtons.map((b) => b.getAttribute("data-model-id")),
          ["gemini-helium", "gemini-pro-orchestrator-neon"],
        );
        assert.ok(doc.body.textContent.includes("2 个可用"), "available count must exclude historical model");

        // Historical echo row is rendered separately with 历史配置 badge
        const historicalRow = findElements(
          doc.body,
          (el) => el.getAttribute("data-historical-model") === "true",
        )[0];
        assert.ok(historicalRow, "historical active model row should render");
        assert.ok(historicalRow.textContent.includes("gemini-pro-orchestrator-argon"));
        assert.ok(historicalRow.textContent.includes("历史配置"));

        // Refreshing does not trigger any onSelectModel writeback
        await act(async () => {
          await loadLlmCatalog(true);
        });
        assert.equal(selectedCalls.length, 0, "refreshing must never auto-change historical room model");
      } finally {
        if (root) {
          await act(async () => {
            root!.unmount();
          });
        }
      }
    });
  } finally {
    globalThis.fetch = prevFetch;
    resetLlmCatalogStoreForTest();
  }
});

test("ChatComposer keeps previous models on refresh error and allows retry", async () => {
  resetLlmCatalogStoreForTest();
  const prevFetch = globalThis.fetch;
  let shouldFailRefresh = true;
  const { mockFetch, catalogCalls } = createStrictComposerFetch(async (refresh) => {
    if (!refresh) return makeJsonResponse(INITIAL_CATALOG);
    if (shouldFailRefresh) return makeJsonResponse({ error: "agy timeout" }, 500);
    return makeJsonResponse(REFRESHED_CATALOG);
  });
  globalThis.fetch = mockFetch;

  try {
    await withMiniDom(async (doc, container) => {
      const ChatComposer = await loadChatComposer();
      let root: Root | null = null;
      try {
        await act(async () => {
          root = createRoot(container as unknown as HTMLElement);
          root.render(
            React.createElement(ChatComposer, {
              value: "",
              attachments: [],
              health: makeHealth(),
              roomPreferredLlm: { mode: "gemini-cli", model: "gemini-helium-medium" },
              onChange: () => {},
              onAttachmentsChange: () => {},
              onSubmit: () => {},
            }),
          );
        });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 10));
        });

        const triggerBtn = findElements(
          doc.body,
          (el) => el.tagName === "BUTTON" && (el.getAttribute("title") || "").includes("点击随时切换"),
        )[0];
        await act(async () => {
          triggerBtn.click();
        });

        const refreshBtn = findElements(
          doc.body,
          (el) => el.tagName === "BUTTON" && el.getAttribute("aria-label") === "刷新模型列表",
        )[0];
        await act(async () => {
          refreshBtn.click();
          await new Promise((r) => setTimeout(r, 10));
        });

        // Error alert shown, previous models still intact
        const alertBox = findElements(doc.body, (el) => el.getAttribute("role") === "alert")[0];
        assert.ok(alertBox, "error alert should render on refresh failure");
        assert.ok(
          findElements(doc.body, (el) => el.getAttribute("data-model-id") === "gemini-helium").length === 1,
          "previous catalog models must stay visible on refresh failure",
        );

        // Retry succeeds and clears alert
        shouldFailRefresh = false;
        const retryBtn = findElements(
          alertBox,
          (el) => el.tagName === "BUTTON" && el.textContent.trim() === "重试",
        )[0];
        assert.ok(retryBtn, "retry button should be present inside error alert");
        await act(async () => {
          retryBtn.click();
          await new Promise((r) => setTimeout(r, 10));
        });

        assert.equal(catalogCalls.length, 3);
        assert.equal(findElements(doc.body, (el) => el.getAttribute("role") === "alert").length, 0);
        assert.equal(
          findElements(doc.body, (el) => el.getAttribute("data-model-id") === "deepseek-r2").length,
          1,
        );
      } finally {
        if (root) {
          await act(async () => {
            root!.unmount();
          });
        }
      }
    });
  } finally {
    globalThis.fetch = prevFetch;
    resetLlmCatalogStoreForTest();
  }
});
