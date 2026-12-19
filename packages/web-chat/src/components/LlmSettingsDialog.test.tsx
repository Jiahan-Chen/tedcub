import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { HealthInfo } from "../api";
import { resetLlmCatalogStoreForTest } from "../utils/llm-catalog-store";
import type { CatalogModel } from "../utils/llm-effort";

type LlmSettingsDialogModule = typeof import("./LlmSettingsDialog");
type ChatComposerModule = typeof import("./ChatComposer");
let cachedDialogModule: LlmSettingsDialogModule | null = null;
let cachedComposerModule: ChatComposerModule | null = null;

async function loadDialogModule(): Promise<LlmSettingsDialogModule> {
  if (!cachedDialogModule) {
    cachedDialogModule = await import("./LlmSettingsDialog");
  }
  return cachedDialogModule;
}

async function loadComposerModule(): Promise<ChatComposerModule> {
  if (!cachedComposerModule) {
    cachedComposerModule = await import("./ChatComposer");
  }
  return cachedComposerModule;
}

// ---------------------------------------------------------------------------
// Minimal in-memory DOM shim for React 19 + Radix in node:test (zero deps)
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
  private _value = "";
  checked = false;
  selected = false;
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

  get value(): string {
    if (this.tagName === "SELECT") {
      const selectedOpt = this.options.find((opt) => opt.selected);
      if (selectedOpt) return selectedOpt.value;
      return this._value || this.options[0]?.value || "";
    }
    return this._value;
  }
  set value(val: string) {
    const str = String(val ?? "");
    this._value = str;
    if (this.tagName === "SELECT") {
      for (const opt of this.options) {
        opt.selected = opt.value === str;
      }
    }
  }
  get options(): MiniElement[] {
    return findElements(this, (el) => el.tagName === "OPTION");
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
    if (name === "value") this._value = str;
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
    return findElements(this, (el) => el.matches(selector));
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
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  insertAdjacentElement(position: string, el: MiniElement): MiniElement {
    if (position === "afterbegin") return this.insertBefore(el, this.firstChild);
    if (position === "beforeend") return this.appendChild(el);
    if (position === "beforebegin" && this.parentNode) return this.parentNode.insertBefore(el, this);
    if (position === "afterend" && this.parentNode) return this.parentNode.insertBefore(el, this.nextSibling);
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
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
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
        if (!filter?.acceptNode || filter.acceptNode(child) === 1) nodes.push(child);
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

function makeHealth(defaultModel = "gemini-helium-medium"): HealthInfo {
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
    modules: [
      {
        id: "gemini-cli",
        enabled: true,
        available: true,
        defaultModel,
        models: ["gemini-4-neon-high"],
        lifecycle: "on-demand-cli",
      },
    ],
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
          id: "my-new-codename",
          displayName: "Codename X",
          rawModelId: "my-new-codename-medium",
          supportsReasoning: true,
          effortLevels: ["medium"],
          defaultEffort: "medium",
          effortModelMap: {
            medium: "my-new-codename-medium",
          },
          providerGroup: "agy-3p",
        },
      ],
    },
  ],
};

function createStrictSettingsFetch(
  catalogHandler: (refresh: boolean) => Promise<Response>,
) {
  const catalogCalls: Array<{ url: string; refresh: boolean }> = [];
  const patchCalls: Array<{ path: string; body: Record<string, unknown> }> = [];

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
      catalogCalls.push({ url: rawUrl, refresh });
      return catalogHandler(refresh);
    }
    if (parsed.pathname === "/api/config/llm/modules/gemini-cli") {
      assert.equal(method, "PATCH", "module config update must use PATCH");
      assert.equal(parsed.search, "", "PATCH module config must not include query parameters");
      const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      const keys = Object.keys(body);
      assert.deepEqual(keys, ["defaultModel"], `unexpected PATCH body keys: ${keys.join(",")}`);
      assert.equal(typeof body.defaultModel, "string");
      assert.ok((body.defaultModel as string).trim().length > 0, "defaultModel must be non-empty");
      patchCalls.push({ path: parsed.pathname, body });
      return makeJsonResponse({ ok: true, applied: true });
    }

    throw new Error(`Unexpected fetch in LlmSettingsDialog test: ${method} ${rawUrl}`);
  };

  return { mockFetch, catalogCalls, patchCalls };
}

test("buildSettingsDefaultModelOptions expands effortModelMap into raw effort IDs and preserves non-effort models", async () => {
  await withMiniDom(async () => {
    const { buildSettingsDefaultModelOptions } = await loadDialogModule();
    const catalogModels: CatalogModel[] = [
      {
        id: "gemini-helium",
        label: "Gemini Helium",
        efforts: ["low", "medium", "high", "xhigh"],
        defaultEffort: "medium",
        contextWindow: null,
        aliases: [],
        effortModelMap: {
          low: "gemini-helium-low",
          medium: "gemini-helium-medium",
          high: "gemini-helium-high",
          xhigh: "gemini-helium-xhigh",
        },
        legacyCombined: false,
      },
      {
        id: "gemini-pro-orchestrator-neon",
        label: "Orchestrator (Neon)",
        efforts: [],
        defaultEffort: null,
        contextWindow: null,
        aliases: [],
        legacyCombined: false,
      },
      {
        id: "new-model",
        label: "New Model",
        efforts: ["ultra"],
        defaultEffort: "ultra",
        contextWindow: null,
        aliases: [],
        effortModelMap: { ultra: "new-model-ultra" },
        legacyCombined: false,
      },
    ];

    const opts = buildSettingsDefaultModelOptions(catalogModels, ["stale-fallback"]);
    assert.deepEqual(
      opts.map((o) => ({ value: o.value, label: o.label })),
      [
        { value: "gemini-helium-low", label: "Gemini Helium (Low)" },
        { value: "gemini-helium-medium", label: "Gemini Helium (Medium)" },
        { value: "gemini-helium-high", label: "Gemini Helium (High)" },
        { value: "gemini-helium-xhigh", label: "Gemini Helium (XHigh)" },
        { value: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
        { value: "new-model-ultra", label: "New Model (Ultra)" },
      ],
    );

    const fallbackOpts = buildSettingsDefaultModelOptions(undefined, ["gemini-4-neon-high"]);
    assert.deepEqual(
      fallbackOpts.map((o) => o.value),
      ["gemini-4-neon-high"],
    );
  });
});

test("LlmSettingsDialog subscribes to live catalog, saves raw effort defaultModel via PATCH, and refreshes without writing config", async () => {
  resetLlmCatalogStoreForTest();
  const prevFetch = globalThis.fetch;
  let resolveRefresh!: (res: Response) => void;
  const refreshDeferred = new Promise<Response>((res) => {
    resolveRefresh = res;
  });

  const { mockFetch, catalogCalls, patchCalls } = createStrictSettingsFetch(async (refresh) =>
    refresh ? refreshDeferred : makeJsonResponse(INITIAL_CATALOG),
  );
  globalThis.fetch = mockFetch;

  try {
    await withMiniDom(async (doc, container) => {
      const { LlmSettingsDialog } = await loadDialogModule();
      let root: Root | null = null;
      try {
        await act(async () => {
          root = createRoot(container as unknown as HTMLElement);
          root.render(
            React.createElement(LlmSettingsDialog, {
              open: true,
              embedded: true,
              onOpenChange: () => {},
              health: makeHealth("gemini-helium-medium"),
              onSave: async () => {},
            }),
          );
        });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 10));
        });

        assert.equal(catalogCalls.length, 1);
        assert.equal(catalogCalls[0].url, "/api/llm/catalog");

        // Expand the Antigravity (agy) card
        const agyToggleBtn = findElements(
          doc.body,
          (el) => el.tagName === "BUTTON" && el.textContent.includes("Antigravity (agy)"),
        )[0];
        assert.ok(agyToggleBtn, "Antigravity module card toggle button should exist");
        await act(async () => {
          agyToggleBtn.click();
        });

        const selectEl = findElements(
          doc.body,
          (el) =>
            el.tagName === "SELECT" &&
            (el.getAttribute("aria-label") || "").includes("Antigravity"),
        )[0];
        assert.ok(selectEl, "Antigravity default model select should render");

        const optionValues = selectEl.options.map((o) => o.value);
        const optionLabels = selectEl.options.map((o) => o.textContent.trim());
        assert.deepEqual(optionValues, [
          "gemini-helium-low",
          "gemini-helium-medium",
          "gemini-helium-high",
          "gemini-helium-xhigh",
          "gemini-pro-orchestrator-neon",
        ]);
        assert.deepEqual(optionLabels, [
          "Gemini Helium (Low)",
          "Gemini Helium (Medium)",
          "Gemini Helium (High)",
          "Gemini Helium (XHigh)",
          "Orchestrator (Neon)",
        ]);
        assert.equal(selectEl.value, "gemini-helium-medium");

        // Click Refresh Models button inside Antigravity detail
        const refreshBtn = findElements(
          doc.body,
          (el) => el.tagName === "BUTTON" && el.getAttribute("aria-label") === "刷新模型列表",
        )[0];
        assert.ok(refreshBtn, "Refresh models button should exist in module details");

        await act(async () => {
          refreshBtn.click();
        });

        assert.equal(catalogCalls.length, 2);
        assert.equal(catalogCalls[1].url, "/api/llm/catalog?refresh=1");
        assert.equal(refreshBtn.disabled, true, "refresh button must disable while loading");
        assert.equal(patchCalls.length, 0, "refreshing catalog must NEVER trigger PATCH");

        // Resolve refresh with Codename X
        await act(async () => {
          resolveRefresh(makeJsonResponse(REFRESHED_CATALOG));
          await new Promise((r) => setTimeout(r, 10));
        });

        assert.equal(refreshBtn.disabled, false);
        assert.ok(
          selectEl.options.some(
            (o) => o.value === "my-new-codename-medium" && o.textContent.trim() === "Codename X (Medium)",
          ),
          "refreshed model option must appear immediately without reopening dialog",
        );
        assert.equal(patchCalls.length, 0, "completing refresh must still not trigger PATCH");

        // Selecting "Gemini Helium (High)" sends raw effort-bearing ID in PATCH body
        await act(async () => {
          selectEl.value = "gemini-helium-high";
          selectEl.dispatchEvent(new MiniEvent("change", { bubbles: true }));
          await new Promise((r) => setTimeout(r, 10));
        });

        assert.deepEqual(patchCalls, [
          {
            path: "/api/config/llm/modules/gemini-cli",
            body: { defaultModel: "gemini-helium-high" },
          },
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

test("LlmSettingsDialog preserves historical Argon defaultModel without auto-switching and syncs refresh with ChatComposer", async () => {
  resetLlmCatalogStoreForTest();
  const prevFetch = globalThis.fetch;
  const { mockFetch, catalogCalls, patchCalls } = createStrictSettingsFetch(async (refresh) =>
    makeJsonResponse(refresh ? REFRESHED_CATALOG : INITIAL_CATALOG),
  );
  globalThis.fetch = mockFetch;

  try {
    await withMiniDom(async (doc, container) => {
      const { LlmSettingsDialog } = await loadDialogModule();
      const { ChatComposer } = await loadComposerModule();
      const health = makeHealth("gemini-pro-orchestrator-argon");
      let root: Root | null = null;
      try {
        await act(async () => {
          root = createRoot(container as unknown as HTMLElement);
          root.render(
            React.createElement(
              React.Fragment,
              null,
              React.createElement(LlmSettingsDialog, {
                open: true,
                embedded: true,
                onOpenChange: () => {},
                health,
                onSave: async () => {},
              }),
              React.createElement(ChatComposer, {
                value: "",
                attachments: [],
                health,
                roomPreferredLlm: { mode: "gemini-cli", model: "gemini-helium-medium" },
                onChange: () => {},
                onAttachmentsChange: () => {},
                onSubmit: () => {},
              }),
            ),
          );
        });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 10));
        });

        // Expand Antigravity card in settings
        const agyToggleBtn = findElements(
          doc.body,
          (el) => el.tagName === "BUTTON" && el.textContent.includes("Antigravity (agy)"),
        )[0];
        await act(async () => {
          agyToggleBtn.click();
        });

        const selectEl = findElements(
          doc.body,
          (el) =>
            el.tagName === "SELECT" &&
            (el.getAttribute("aria-label") || "").includes("Antigravity"),
        )[0];
        // Historical Argon default stays selected and labeled 历史配置
        assert.equal(selectEl.value, "gemini-pro-orchestrator-argon");
        const firstOpt = selectEl.options[0];
        assert.equal(firstOpt.value, "gemini-pro-orchestrator-argon");
        assert.ok(firstOpt.textContent.includes("历史配置"));

        // Click Refresh in LlmSettingsDialog
        const settingsRefreshBtn = findElements(
          doc.body,
          (el) =>
            el.tagName === "BUTTON" &&
            el.getAttribute("aria-label") === "刷新模型列表" &&
            el.textContent.includes("刷新模型"),
        )[0];
        await act(async () => {
          settingsRefreshBtn.click();
          await new Promise((r) => setTimeout(r, 10));
        });

        assert.equal(catalogCalls.filter((c) => c.refresh).length, 1);
        assert.equal(patchCalls.length, 0, "refresh must not overwrite historical defaultModel");
        assert.equal(selectEl.value, "gemini-pro-orchestrator-argon");

        // Open ChatComposer popover -> must ALREADY have Codename X from shared store sync!
        const triggerBtn = findElements(
          doc.body,
          (el) => el.tagName === "BUTTON" && (el.getAttribute("title") || "").includes("点击随时切换"),
        )[0];
        await act(async () => {
          triggerBtn.click();
        });

        const syncedComposerOption = findElements(
          doc.body,
          (el) => el.tagName === "BUTTON" && el.getAttribute("data-model-id") === "my-new-codename",
        )[0];
        assert.ok(
          syncedComposerOption,
          "ChatComposer must immediately reflect models refreshed from LlmSettingsDialog",
        );
        assert.ok(syncedComposerOption.textContent.includes("Codename X"));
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
