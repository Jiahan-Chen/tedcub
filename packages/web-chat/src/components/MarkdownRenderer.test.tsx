import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { rewriteBareLocalPathsForDisplay } from "../utils/file-link";
import { MarkdownRenderer } from "./MarkdownRenderer";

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
  click(): MiniEvent {
    const ev = new MiniEvent("click", { bubbles: true, cancelable: true });
    if (!this.disabled) {
      this.dispatchEvent(ev);
    }
    return ev;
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

function withMiniDom<T>(
  fn: (ctx: {
    doc: MiniDocument;
    container: MiniElement;
    win: Record<string, unknown>;
  }) => Promise<T>,
): Promise<T> {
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

  return fn({ doc, container, win }).finally(() => {
    for (const [key, val] of Object.entries(saved)) {
      if (val === undefined) {
        delete g[key];
      } else {
        g[key] = val;
      }
    }
  });
}

async function renderMarkdown(
  container: MiniElement,
  props: React.ComponentProps<typeof MarkdownRenderer>,
): Promise<Root> {
  const root = createRoot(container as unknown as HTMLElement);
  await act(async () => {
    root.render(React.createElement(MarkdownRenderer, props));
  });
  return root;
}

test("MarkdownRenderer renders Linux local file links with :line / #L as InlineFileLink with normalized path", async () => {
  await withMiniDom(async ({ container }) => {
    const opened: Array<{ path: string; label?: string }> = [];
    const root = await renderMarkdown(container, {
      text: [
        "[Phase 2 路线图](/home/martin/AI/EnzymeAgent/ROADMAP.md:32)",
        "[桥接器](/home/martin/AI/EnzymeAgent/adapters/enzyme-screen/ai_screen_bridge.py:155:4)",
        "[脚本](/home/u/file.ts#L10-L20)",
        "[数据](/run/media/u/WD%20HDD/data.csv)",
        "[文件URI](file:///home/u/ROADMAP.md:12)",
      ].join("\n\n"),
      onOpenArtifact: (path, label) => {
        opened.push({ path, label });
      },
    });

    const buttons = findElementsByTag(container, "button");
    const anchors = findElementsByTag(container, "a");
    assert.equal(anchors.length, 0, "local file links should render as InlineFileLink buttons, not native anchors");
    assert.equal(buttons.length, 5);

    for (const btn of buttons) {
      await act(async () => {
        btn.click();
      });
    }

    assert.deepEqual(opened, [
      { path: "/home/martin/AI/EnzymeAgent/ROADMAP.md", label: "Phase 2 路线图" },
      {
        path: "/home/martin/AI/EnzymeAgent/adapters/enzyme-screen/ai_screen_bridge.py",
        label: "桥接器",
      },
      { path: "/home/u/file.ts", label: "脚本" },
      { path: "/run/media/u/WD HDD/data.csv", label: "数据" },
      { path: "/home/u/ROADMAP.md", label: "文件URI" },
    ]);

    await act(async () => {
      root.unmount();
    });
  });
});

test("MarkdownRenderer intercepts local directory links and unknown root paths with preventDefault", async () => {
  await withMiniDom(async ({ container, win }) => {
    const opened: Array<{ path: string; label?: string }> = [];
    const revealed: string[] = [];
    win.TedcubNativeShell = {
      revealInFileManager: async (targetPath: string) => {
        revealed.push(targetPath);
        return true;
      },
    };

    const root = await renderMarkdown(container, {
      text: [
        "[本地归档](/home/martin/AI/EnzymeAgent/.tmp/m4-closeout.B34yHF2o)",
        "[未知路由](/unknown/route)",
        "[伪接口](/api/artifacts/raw-other)",
      ].join("\n\n"),
      onOpenArtifact: (path, label) => {
        opened.push({ path, label });
      },
    });

    const anchors = findElementsByTag(container, "a");
    assert.equal(anchors.length, 3);

    for (const a of anchors) {
      assert.equal(a.getAttribute("target"), null, "intercepted root/directory links must not use target=_blank");
    }

    const dirEv = anchors[0].click();
    assert.equal(dirEv.defaultPrevented, true, "directory link click must prevent default navigation");

    const unknownEv = anchors[1].click();
    assert.equal(unknownEv.defaultPrevented, true, "unknown root path click must prevent default navigation");

    const fakeApiEv = anchors[2].click();
    assert.equal(fakeApiEv.defaultPrevented, true, "/api/artifacts/raw-other must not bypass root interception");

    assert.deepEqual(opened, [
      { path: "/home/martin/AI/EnzymeAgent/.tmp/m4-closeout.B34yHF2o", label: "本地归档" },
    ]);
    assert.deepEqual(revealed, [], "unknown routes must not invoke native file manager reveal");

    await act(async () => {
      root.unmount();
    });
  });
});

test("MarkdownRenderer without onOpenArtifact still blocks local root navigation and falls back to shellBridge.revealInFileManager", async () => {
  await withMiniDom(async ({ container, win }) => {
    const revealed: string[] = [];
    win.TedcubNativeShell = {
      revealInFileManager: async (targetPath: string) => {
        revealed.push(targetPath);
        return true;
      },
    };

    const root = await renderMarkdown(container, {
      text: [
        "[Phase 2 路线图](/home/martin/AI/EnzymeAgent/ROADMAP.md:32)",
        "[本地归档](/home/martin/AI/EnzymeAgent/.tmp/m4-closeout.B34yHF2o)",
        "[未知路由](/unknown/route)",
      ].join("\n\n"),
    });

    const anchors = findElementsByTag(container, "a");
    assert.equal(anchors.length, 3);

    for (const a of anchors) {
      assert.equal(a.getAttribute("target"), null);
      const ev = a.click();
      assert.equal(ev.defaultPrevented, true);
    }

    assert.deepEqual(revealed, [
      "/home/martin/AI/EnzymeAgent/ROADMAP.md",
      "/home/martin/AI/EnzymeAgent/.tmp/m4-closeout.B34yHF2o",
    ]);

    await act(async () => {
      root.unmount();
    });
  });
});

test("MarkdownRenderer preserves external URLs, protocol-relative URLs, API asset URLs, hash anchors, and doc-relative paths", async () => {
  await withMiniDom(async ({ container }) => {
    const opened: Array<{ path: string; label?: string }> = [];
    const root = await renderMarkdown(container, {
      baseDir: "/home/martin/docs",
      text: [
        "[外链](https://example.org/home/u/a.md)",
        "[协议相对](//example.org/a.md)",
        "[原始附件](/api/artifacts/raw?path=%2Fhome%2Fu%2Fa.md)",
        "[页内锚点](#summary)",
        "[未知根路径](/unknown/route)",
        "[相对文档](./guide.md)",
      ].join("\n\n"),
      onOpenArtifact: (path, label) => {
        opened.push({ path, label });
      },
    });

    const anchors = findElementsByTag(container, "a");
    const buttons = findElementsByTag(container, "button");

    assert.equal(anchors.length, 5);
    assert.equal(buttons.length, 1);

    assert.equal(anchors[0].getAttribute("href"), "https://example.org/home/u/a.md");
    assert.equal(anchors[0].getAttribute("target"), "_blank");
    assert.equal(anchors[0].click().defaultPrevented, false);

    assert.equal(anchors[1].getAttribute("href"), "//example.org/a.md");
    assert.equal(anchors[1].getAttribute("target"), "_blank");
    assert.equal(anchors[1].click().defaultPrevented, false);

    assert.equal(anchors[2].getAttribute("href"), "/api/artifacts/raw?path=%2Fhome%2Fu%2Fa.md");
    assert.equal(anchors[2].getAttribute("target"), "_blank");
    assert.equal(anchors[2].click().defaultPrevented, false);

    assert.equal(anchors[3].getAttribute("href"), "#summary");
    assert.equal(anchors[3].getAttribute("target"), null);
    assert.equal(anchors[3].click().defaultPrevented, false);

    assert.equal(anchors[4].getAttribute("href"), "/unknown/route");
    assert.equal(anchors[4].getAttribute("target"), null);
    assert.equal(anchors[4].click().defaultPrevented, true);

    await act(async () => {
      buttons[0].click();
    });
    assert.deepEqual(opened, [{ path: "/home/martin/docs/guide.md", label: "相对文档" }]);

    await act(async () => {
      root.unmount();
    });
  });
});

test("MarkdownRenderer classifies explicit href before falling back to local-path labelText", async () => {
  await withMiniDom(async ({ container, win }) => {
    const opened: Array<{ path: string; label?: string }> = [];
    const revealed: string[] = [];
    win.TedcubNativeShell = {
      revealInFileManager: async (targetPath: string) => {
        revealed.push(targetPath);
        return true;
      },
    };

    const root = await renderMarkdown(container, {
      text: [
        "[/home/u/a.md](https://example.org/docs)",
        "[/home/u/pic.png](https://example.org/docs)",
        "[/home/u/a.md](/unknown/route)",
        "[/home/u/a.md](/home/u/dir)",
        "[/home/u/a.md](#summary)",
        "[/home/u/a.md](/api/artifacts/raw?path=%2Fhome%2Fu%2Fb.md)",
        "[/home/u/a.md]()",
      ].join("\n\n"),
      onOpenArtifact: (path, label) => {
        opened.push({ path, label });
      },
    });

    const anchors = findElementsByTag(container, "a");
    const imgs = findElementsByTag(container, "img");
    const buttons = findElementsByTag(container, "button");

    assert.equal(imgs.length, 0, "external link with image-path label must not render InlineArtifactImage");
    assert.equal(anchors.length, 6);
    assert.equal(buttons.length, 1, "only the missing-href link may fall back to labelText");

    // 1. External link with file-path label
    assert.equal(anchors[0].getAttribute("href"), "https://example.org/docs");
    assert.equal(anchors[0].getAttribute("target"), "_blank");
    assert.equal(anchors[0].click().defaultPrevented, false);

    // 2. External link with image-path label
    assert.equal(anchors[1].getAttribute("href"), "https://example.org/docs");
    assert.equal(anchors[1].getAttribute("target"), "_blank");
    assert.equal(anchors[1].click().defaultPrevented, false);

    // 3. Unknown root path with file-path label: blocked & zero callbacks
    assert.equal(anchors[2].getAttribute("href"), "/unknown/route");
    assert.equal(anchors[2].getAttribute("target"), null);
    assert.equal(anchors[2].click().defaultPrevented, true);

    // 4. Local directory with file-path label: blocked & opens directory (NOT label path)
    assert.equal(anchors[3].getAttribute("href"), "/home/u/dir");
    assert.equal(anchors[3].getAttribute("target"), null);
    assert.equal(anchors[3].click().defaultPrevented, true);

    // 5. In-page anchor with file-path label
    assert.equal(anchors[4].getAttribute("href"), "#summary");
    assert.equal(anchors[4].getAttribute("target"), null);
    assert.equal(anchors[4].click().defaultPrevented, false);

    // 6. Allowed raw attachment URL with file-path label
    assert.equal(anchors[5].getAttribute("href"), "/api/artifacts/raw?path=%2Fhome%2Fu%2Fb.md");
    assert.equal(anchors[5].getAttribute("target"), "_blank");
    assert.equal(anchors[5].click().defaultPrevented, false);

    assert.deepEqual(opened, [{ path: "/home/u/dir", label: "/home/u/a.md" }]);
    assert.deepEqual(revealed, []);

    // 7. Missing href falls back to local label
    await act(async () => {
      buttons[0].click();
    });
    assert.deepEqual(opened, [
      { path: "/home/u/dir", label: "/home/u/a.md" },
      { path: "/home/u/a.md", label: "a.md" },
    ]);

    await act(async () => {
      root.unmount();
    });
  });
});

test("MarkdownRenderer keeps inline code inside links as plain code and clicks visible child without nested local buttons", async () => {
  await withMiniDom(async ({ container }) => {
    const opened: Array<{ path: string; label?: string }> = [];

    const root = await renderMarkdown(container, {
      text: [
        "[`/home/u/a.md`](https://example.org/docs)",
        "[`/home/u/pic.png`](https://example.org/docs)",
        "[`/home/u/a.md`](/unknown/route)",
        "[`/home/u/a.md`](/home/u/dir)",
        "[`/home/u/pic.png`](/home/u/dir)",
        "独立行内代码 `/home/u/standalone.md`",
      ].join("\n\n"),
      onOpenArtifact: (path, label) => {
        opened.push({ path, label });
      },
    });

    const anchors = findElementsByTag(container, "a");
    const imgs = findElementsByTag(container, "img");
    const buttons = findElementsByTag(container, "button");

    assert.equal(imgs.length, 0, "image-path inline code inside links must not render raw <img>");
    assert.equal(anchors.length, 5);
    assert.equal(buttons.length, 1, "only standalone inline code outside links may render a local button");

    for (const anchor of anchors) {
      assert.equal(
        findElementsByTag(anchor, "button").length,
        0,
        "link must not contain a nested InlineFileLink button",
      );
      assert.equal(
        findElementsByTag(anchor, "img").length,
        0,
        "link must not contain a nested InlineArtifactImage",
      );
    }

    // 1. External link with file-path code label: click visible <code>
    const extCode = findElementsByTag(anchors[0], "code")[0];
    assert.ok(extCode);
    assert.equal(extCode.textContent, "/home/u/a.md");
    assert.equal(anchors[0].getAttribute("href"), "https://example.org/docs");
    assert.equal(anchors[0].getAttribute("target"), "_blank");
    assert.equal(extCode.click().defaultPrevented, false);

    // 2. External link with image-path code label: click visible <code>
    const extImgCode = findElementsByTag(anchors[1], "code")[0];
    assert.ok(extImgCode);
    assert.equal(extImgCode.textContent, "/home/u/pic.png");
    assert.equal(anchors[1].getAttribute("href"), "https://example.org/docs");
    assert.equal(anchors[1].getAttribute("target"), "_blank");
    assert.equal(extImgCode.click().defaultPrevented, false);

    // 3. Unknown root path with file-path code label: click visible <code> -> prevented & zero callbacks
    const unknownCode = findElementsByTag(anchors[2], "code")[0];
    assert.ok(unknownCode);
    assert.equal(unknownCode.textContent, "/home/u/a.md");
    assert.equal(anchors[2].getAttribute("href"), "/unknown/route");
    assert.equal(anchors[2].getAttribute("target"), null);
    assert.equal(unknownCode.click().defaultPrevented, true);
    assert.deepEqual(opened, []);

    // 4. Directory href with file-path code label: click visible <code> -> opens directory once
    const dirCode = findElementsByTag(anchors[3], "code")[0];
    assert.ok(dirCode);
    assert.equal(dirCode.textContent, "/home/u/a.md");
    assert.equal(anchors[3].getAttribute("href"), "/home/u/dir");
    assert.equal(anchors[3].getAttribute("target"), null);
    assert.equal(dirCode.click().defaultPrevented, true);
    assert.deepEqual(opened, [{ path: "/home/u/dir", label: "/home/u/a.md" }]);

    // 5. Directory href with image-path code label: click visible <code> -> opens directory once, no raw img
    const dirImgCode = findElementsByTag(anchors[4], "code")[0];
    assert.ok(dirImgCode);
    assert.equal(dirImgCode.textContent, "/home/u/pic.png");
    assert.equal(anchors[4].getAttribute("href"), "/home/u/dir");
    assert.equal(anchors[4].getAttribute("target"), null);
    assert.equal(dirImgCode.click().defaultPrevented, true);
    assert.deepEqual(opened, [
      { path: "/home/u/dir", label: "/home/u/a.md" },
      { path: "/home/u/dir", label: "/home/u/pic.png" },
    ]);

    // 6. Standalone inline code outside link still opens artifact
    await act(async () => {
      buttons[0].click();
    });
    assert.deepEqual(opened, [
      { path: "/home/u/dir", label: "/home/u/a.md" },
      { path: "/home/u/dir", label: "/home/u/pic.png" },
      { path: "/home/u/standalone.md", label: "standalone.md" },
    ]);

    await act(async () => {
      root.unmount();
    });
  });
});

test("MarkdownRenderer in allowHtml + baseDir mode skips bare-path rewriting inside HTML anchors", async () => {
  await withMiniDom(async ({ container }) => {
    const opened: Array<{ path: string; label?: string }> = [];

    const root = await renderMarkdown(container, {
      allowHtml: true,
      baseDir: "/home/u/docs",
      text: [
        '看 <a href="https://example.org/docs">/home/u/a.md</a>',
        '图片外链 <a href="https://example.org/docs">/home/u/pic.png</a>',
        '代码外链 <a href="https://example.org/docs"><code>/home/u/a.md</code></a>',
        '未知根路径 <a href="/unknown/route">/home/u/a.md</a>',
        '目录链接 <a href="/home/u/dir">/home/u/a.md</a>',
        "锚点外裸路径 /home/u/outside.md",
      ].join("\n\n"),
      onOpenArtifact: (path, label) => {
        opened.push({ path, label });
      },
    });

    const anchors = findElementsByTag(container, "a");
    const imgs = findElementsByTag(container, "img");
    const buttons = findElementsByTag(container, "button");

    assert.equal(imgs.length, 0, "HTML anchor with image-path text must not trigger raw <img>");
    assert.equal(anchors.length, 5);
    assert.equal(
      buttons.length,
      1,
      "only the bare path outside HTML anchors may render a local button (no detached/nested buttons)",
    );

    for (const anchor of anchors) {
      assert.equal(findElementsByTag(anchor, "button").length, 0);
      assert.ok(anchor.textContent.trim().length > 0, "HTML anchor text must not be emptied");
    }

    // 1. External HTML anchor with bare path text: click visible child <span>
    const extSpan = findElementsByTag(anchors[0], "span")[0];
    assert.ok(extSpan);
    assert.equal(extSpan.textContent, "/home/u/a.md");
    assert.equal(anchors[0].getAttribute("href"), "https://example.org/docs");
    assert.equal(anchors[0].getAttribute("target"), "_blank");
    assert.equal(extSpan.click().defaultPrevented, false);

    // 2. External HTML anchor with image path text: click visible child <span>
    const extImgSpan = findElementsByTag(anchors[1], "span")[0];
    assert.ok(extImgSpan);
    assert.equal(extImgSpan.textContent, "/home/u/pic.png");
    assert.equal(anchors[1].getAttribute("href"), "https://example.org/docs");
    assert.equal(anchors[1].getAttribute("target"), "_blank");
    assert.equal(extImgSpan.click().defaultPrevented, false);

    // 3. External HTML anchor with nested <code>: click visible child <code>
    const extHtmlCode = findElementsByTag(anchors[2], "code")[0];
    assert.ok(extHtmlCode);
    assert.equal(extHtmlCode.textContent, "/home/u/a.md");
    assert.equal(anchors[2].getAttribute("href"), "https://example.org/docs");
    assert.equal(anchors[2].getAttribute("target"), "_blank");
    assert.equal(extHtmlCode.click().defaultPrevented, false);

    // 4. Unknown root path HTML anchor: click visible child <span> -> prevented & zero callbacks
    const unknownSpan = findElementsByTag(anchors[3], "span")[0];
    assert.ok(unknownSpan);
    assert.equal(unknownSpan.textContent, "/home/u/a.md");
    assert.equal(anchors[3].getAttribute("href"), "/unknown/route");
    assert.equal(anchors[3].getAttribute("target"), null);
    assert.equal(unknownSpan.click().defaultPrevented, true);
    assert.deepEqual(opened, []);

    // 5. Directory HTML anchor: click visible child <span> -> prevented & calls directory once
    const dirSpan = findElementsByTag(anchors[4], "span")[0];
    assert.ok(dirSpan);
    assert.equal(dirSpan.textContent, "/home/u/a.md");
    assert.equal(anchors[4].getAttribute("href"), "/home/u/dir");
    assert.equal(anchors[4].getAttribute("target"), null);
    assert.equal(dirSpan.click().defaultPrevented, true);
    assert.deepEqual(opened, [{ path: "/home/u/dir", label: "/home/u/a.md" }]);

    // 6. Bare path outside HTML anchors still renders clickable InlineFileLink
    assert.ok(buttons[0].textContent.includes("outside.md"));
    await act(async () => {
      buttons[0].click();
    });
    assert.deepEqual(opened, [
      { path: "/home/u/dir", label: "/home/u/a.md" },
      { path: "/home/u/outside.md", label: "outside.md" },
    ]);

    await act(async () => {
      root.unmount();
    });
  });
});

test("MarkdownRenderer decodes local file links and Markdown-encoded prefixes exactly once", async () => {
  await withMiniDom(async ({ container }) => {
    const opened: Array<{ path: string; label?: string }> = [];

    const root = await renderMarkdown(container, {
      text: [
        "[含转义斜杠](file:///home/u/f%252Fb.md)",
        "[含字面百分号空格](file:///home/u/f%2520b.md)",
        "[含普通空格](file:///home/u/my%20doc.md)",
        "[Win编码路径](C:%5CUsers%5Cu%5Cfoo.md:20)",
        "[Win反斜杠](C:\\Users\\u\\foo.md:20)",
        "[Unix编码前缀](/%68ome/u/x.md:32)",
        "裸路径 file:///home/u/bare%252Fb.md 与行内代码 `file:///home/u/code%2520b.md`",
        "[未知编码路径](/%75nknown/route/a.md)",
      ].join("\n\n"),
      onOpenArtifact: (path, label) => {
        opened.push({ path, label });
      },
    });

    const buttons = findElementsByTag(container, "button");
    const anchors = findElementsByTag(container, "a");
    assert.equal(buttons.length, 8, "all 8 local file triggers should render as InlineFileLink buttons");
    assert.equal(anchors.length, 1, "unknown encoded root path must remain intercepted anchor");
    assert.equal(anchors[0].click().defaultPrevented, true);
    assert.deepEqual(opened, []);

    for (const btn of buttons) {
      await act(async () => {
        btn.click();
      });
    }

    assert.deepEqual(opened, [
      { path: "/home/u/f%2Fb.md", label: "含转义斜杠" },
      { path: "/home/u/f%20b.md", label: "含字面百分号空格" },
      { path: "/home/u/my doc.md", label: "含普通空格" },
      { path: "C:\\Users\\u\\foo.md", label: "Win编码路径" },
      { path: "C:\\Users\\u\\foo.md", label: "Win反斜杠" },
      { path: "/home/u/x.md", label: "Unix编码前缀" },
      { path: "/home/u/bare%2Fb.md", label: "bare%2Fb.md" },
      { path: "/home/u/code%20b.md", label: "code%20b.md" },
    ]);

    await act(async () => {
      root.unmount();
    });
  });
});

test("MarkdownRenderer decodes local image URLs, clicks, and error fallbacks exactly once (chat & allowHtml)", async () => {
  await withMiniDom(async ({ container }) => {
    // 1. Chat mode (InlineArtifactImage via markdown image + markdown link to image)
    const chatOpened: Array<{ path: string; label?: string }> = [];
    const chatRoot = await renderMarkdown(container, {
      text: [
        "![斜杠图](file:///home/u/f%252Fp.png)",
        "![百分号空格图](file:///home/u/f%2520p.png)",
        "![普通空格图](file:///home/u/my%20pic.png)",
        "[链接图](file:///home/u/link%252Fp.png)",
        "[![嵌套图链接](file:///home/u/wrap%252Fp.png)](file:///home/u/wrap%252Fp.png)",
      ].join("\n\n"),
      onOpenArtifact: (path, label) => {
        chatOpened.push({ path, label });
      },
    });

    const chatImgs = findElementsByTag(container, "img");
    assert.equal(chatImgs.length, 5);
    assert.equal(
      chatImgs[0].getAttribute("src"),
      `/api/artifacts/raw?path=${encodeURIComponent("/home/u/f%2Fp.png")}`,
    );
    assert.equal(
      chatImgs[1].getAttribute("src"),
      `/api/artifacts/raw?path=${encodeURIComponent("/home/u/f%20p.png")}`,
    );
    assert.equal(
      chatImgs[2].getAttribute("src"),
      `/api/artifacts/raw?path=${encodeURIComponent("/home/u/my pic.png")}`,
    );
    assert.equal(
      chatImgs[3].getAttribute("src"),
      `/api/artifacts/raw?path=${encodeURIComponent("/home/u/link%2Fp.png")}`,
    );
    assert.equal(
      chatImgs[4].getAttribute("src"),
      `/api/artifacts/raw?path=${encodeURIComponent("/home/u/wrap%2Fp.png")}`,
    );

    // Click each image button + wrapped image anchor before loadError
    const chatImageBtns = findElementsByTag(container, "button");
    const chatImageAnchors = findElementsByTag(container, "a");
    assert.equal(chatImageBtns.length, 4);
    assert.equal(chatImageAnchors.length, 1);
    for (const btn of chatImageBtns) {
      await act(async () => {
        btn.click();
      });
    }
    assert.equal(chatImgs[4].click().defaultPrevented, true);
    assert.deepEqual(
      chatOpened.map((item) => item.path),
      [
        "/home/u/f%2Fp.png",
        "/home/u/f%20p.png",
        "/home/u/my pic.png",
        "/home/u/link%2Fp.png",
        "/home/u/wrap%2Fp.png",
      ],
    );

    // Trigger image load errors on the 4 InlineArtifactImage instances and click every fallback button
    chatOpened.length = 0;
    for (const img of chatImgs.slice(0, 4)) {
      await act(async () => {
        img.dispatchEvent(new MiniEvent("error", { bubbles: false, cancelable: false }));
      });
    }
    assert.equal(findElementsByTag(container, "img").length, 1);
    const fallbackBtns = findElementsByTag(container, "button");
    assert.equal(fallbackBtns.length, 4);
    for (const btn of fallbackBtns) {
      await act(async () => {
        btn.click();
      });
    }
    assert.deepEqual(
      chatOpened.map((item) => item.path),
      [
        "/home/u/f%2Fp.png",
        "/home/u/f%20p.png",
        "/home/u/my pic.png",
        "/home/u/link%2Fp.png",
      ],
    );

    await act(async () => {
      chatRoot.unmount();
    });

    // 2. Document preview mode (allowHtml + DocumentImage)
    const docOpened: Array<{ path: string; label?: string }> = [];
    const docRoot = await renderMarkdown(container, {
      allowHtml: true,
      baseDir: "/home/u/docs",
      text: [
        "![文档斜杠图](file:///home/u/f%252Fp.png)",
        "![文档空格图](file:///home/u/f%2520p.png)",
        "![文档普通空格](file:///home/u/my%20pic.png)",
      ].join("\n\n"),
      onOpenArtifact: (path, label) => {
        docOpened.push({ path, label });
      },
    });

    const docImgs = findElementsByTag(container, "img");
    assert.equal(docImgs.length, 3);
    assert.equal(
      docImgs[0].getAttribute("src"),
      `/api/artifacts/raw?path=${encodeURIComponent("/home/u/f%2Fp.png")}`,
    );
    assert.equal(
      docImgs[1].getAttribute("src"),
      `/api/artifacts/raw?path=${encodeURIComponent("/home/u/f%20p.png")}`,
    );
    assert.equal(
      docImgs[2].getAttribute("src"),
      `/api/artifacts/raw?path=${encodeURIComponent("/home/u/my pic.png")}`,
    );

    for (const img of docImgs) {
      await act(async () => {
        img.click();
      });
    }
    assert.deepEqual(
      docOpened.map((item) => item.path),
      ["/home/u/f%2Fp.png", "/home/u/f%20p.png", "/home/u/my pic.png"],
    );

    // Trigger loadError on DocumentImage and verify fallback InlineFileLink still decodes once
    docOpened.length = 0;
    for (const img of docImgs) {
      await act(async () => {
        img.dispatchEvent(new MiniEvent("error", { bubbles: false, cancelable: false }));
      });
    }
    const docFallbackBtns = findElementsByTag(container, "button");
    assert.equal(docFallbackBtns.length, 3);
    for (const btn of docFallbackBtns) {
      await act(async () => {
        btn.click();
      });
    }
    assert.deepEqual(
      docOpened.map((item) => item.path),
      ["/home/u/f%2Fp.png", "/home/u/f%20p.png", "/home/u/my pic.png"],
    );

    await act(async () => {
      docRoot.unmount();
    });
  });
});

test("MarkdownRenderer preserves verbatim code and copy payload for tilde, unclosed, indented, and inline code while keeping outside bare paths clickable", async () => {
  await withMiniDom(async ({ container }) => {
    const copiedTexts: string[] = [];
    const opened: Array<{ path: string; label?: string }> = [];
    const originalNavDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const originalSetTimeout = globalThis.setTimeout;
    const pendingTimers: ReturnType<typeof setTimeout>[] = [];
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const handle = originalSetTimeout(...args);
      pendingTimers.push(handle);
      return handle;
    }) as typeof setTimeout;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        userAgent: "node-test",
        clipboard: {
          writeText: async (value: string) => {
            copiedTexts.push(value);
          },
        },
      },
    });

    try {
      // 1. Tilde fenced code block + outside bare path
      const tildeRoot = await renderMarkdown(container, {
        text: ["~~~bash", "cat /home/u/a.md", "~~~", "", "外部路径 /home/u/b.md"].join("\n"),
        onOpenArtifact: (path, label) => {
          opened.push({ path, label });
        },
      });

      const tildeCodes = findElementsByTag(container, "code");
      assert.equal(tildeCodes.length, 1);
      assert.equal(tildeCodes[0].textContent.trim(), "cat /home/u/a.md");

      const tildeButtons = findElementsByTag(container, "button");
      const copyBtn1 = tildeButtons.find((b) => b.textContent.includes("复制"));
      const fileBtn1 = tildeButtons.find((b) => b.textContent.includes("b.md"));
      assert.ok(copyBtn1, "expected code block copy button for tilde fence");
      assert.ok(fileBtn1, "expected clickable InlineFileLink for outside bare path");

      await act(async () => {
        copyBtn1.click();
        fileBtn1.click();
      });
      assert.equal(copiedTexts.at(-1)?.trim(), "cat /home/u/a.md");
      assert.deepEqual([...opened], [{ path: "/home/u/b.md", label: "b.md" }]);
      await act(async () => {
        tildeRoot.unmount();
      });

      // 2. Unclosed triple-backtick fence
      const unclosedRoot = await renderMarkdown(container, {
        text: ["```bash", "cat /home/u/a.md"].join("\n"),
        onOpenArtifact: (path, label) => {
          opened.push({ path, label });
        },
      });
      const unclosedCodes = findElementsByTag(container, "code");
      assert.equal(unclosedCodes.length, 1);
      assert.equal(unclosedCodes[0].textContent.trim(), "cat /home/u/a.md");
      const copyBtn2 = findElementsByTag(container, "button").find((b) =>
        b.textContent.includes("复制"),
      );
      assert.ok(copyBtn2, "expected copy button for unclosed backtick fence");
      await act(async () => {
        copyBtn2.click();
      });
      assert.equal(copiedTexts.at(-1)?.trim(), "cat /home/u/a.md");
      await act(async () => {
        unclosedRoot.unmount();
      });

      // 3. Indented 4-space code block + double-backtick inline code + outside bare path
      const indentedRoot = await renderMarkdown(container, {
        text: [
          "命令示例：",
          "",
          "    cat /home/u/a.md",
          "",
          "行内 ``cat /home/u/a.md``，以及外部 /home/u/c.md",
        ].join("\n"),
        onOpenArtifact: (path, label) => {
          opened.push({ path, label });
        },
      });
      const indentedCodes = findElementsByTag(container, "code");
      assert.equal(indentedCodes.length, 2);
      assert.equal(indentedCodes[0].textContent.trim(), "cat /home/u/a.md");
      assert.equal(indentedCodes[1].textContent, "cat /home/u/a.md");

      const indentedButtons = findElementsByTag(container, "button");
      const copyBtn3 = indentedButtons.find((b) => b.textContent.includes("复制"));
      const fileBtn3 = indentedButtons.find((b) => b.textContent.includes("c.md"));
      assert.ok(copyBtn3, "expected copy button for indented code block");
      assert.ok(fileBtn3, "expected clickable InlineFileLink outside indented code block");
      await act(async () => {
        copyBtn3.click();
        fileBtn3.click();
      });
      assert.equal(copiedTexts.at(-1)?.trim(), "cat /home/u/a.md");
      assert.deepEqual([...opened], [
        { path: "/home/u/b.md", label: "b.md" },
        { path: "/home/u/c.md", label: "c.md" },
      ]);
      await act(async () => {
        indentedRoot.unmount();
      });
    } finally {
      for (const handle of pendingTimers) {
        clearTimeout(handle);
      }
      globalThis.setTimeout = originalSetTimeout;
      if (originalNavDescriptor) {
        Object.defineProperty(globalThis, "navigator", originalNavDescriptor);
      }
    }
  });
});

test("rewriteBareLocalPathsForDisplay handles Linux paths, %20 without double encoding, external URLs, and all code block styles", () => {
  const input = [
    "请看 /home/martin/AI/EnzymeAgent/ROADMAP.md:32 与 /run/media/u/WD%20HDD/data.csv。",
    "不要改动 https://example.org/home/u/a.md 或 //example.org/home/u/b.md 或 relative/home/u/c.md。",
    "不要改动目录 /home/u/.tmp/m4-closeout.B34yHF2o。",
    "行内代码 ``cat /home/u/a.md`` 保持原样。",
    "```bash",
    "cat /home/martin/AI/EnzymeAgent/ROADMAP.md:32",
    "```",
    "~~~bash",
    "cat /home/u/tilde.md",
    "~~~",
    "",
    "    cat /home/u/indented.md",
    "",
    "```bash",
    "cat /home/u/unclosed.md",
  ].join("\n");

  const output = rewriteBareLocalPathsForDisplay(input);

  assert.ok(output.includes("[ROADMAP.md](file:///home/martin/AI/EnzymeAgent/ROADMAP.md)"));
  assert.ok(output.includes("[data.csv](file:///run/media/u/WD%20HDD/data.csv)"));
  assert.ok(!output.includes("%2520"), "must not double-encode %20 into %2520");
  assert.ok(output.includes("https://example.org/home/u/a.md"));
  assert.ok(output.includes("//example.org/home/u/b.md"));
  assert.ok(output.includes("relative/home/u/c.md"));
  assert.ok(output.includes("目录 /home/u/.tmp/m4-closeout.B34yHF2o。"));
  assert.ok(output.includes("``cat /home/u/a.md``"));
  assert.ok(output.includes("cat /home/martin/AI/EnzymeAgent/ROADMAP.md:32"));
  assert.ok(output.includes("cat /home/u/tilde.md"));
  assert.ok(output.includes("    cat /home/u/indented.md"));
  assert.ok(output.includes("cat /home/u/unclosed.md"));
});
