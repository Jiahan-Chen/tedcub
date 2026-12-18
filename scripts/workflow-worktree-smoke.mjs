#!/usr/bin/env node
// Run against a locally built Tedcub with populated workflow and worktree fixtures.
// BASE_URL=http://127.0.0.1:3789 PLAYWRIGHT_MODULE=/path/to/playwright node scripts/workflow-worktree-smoke.mjs
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const baseUrl = process.env.BASE_URL || "http://127.0.0.1:3789";
const origin = new URL(baseUrl).origin;
const playwrightModule = process.env.PLAYWRIGHT_MODULE || "playwright";
const projectSlugs = (process.env.EXPECTED_PROJECT_SLUGS || "tedcub,enzymeagent")
  .split(",").map((slug) => slug.trim()).filter(Boolean);
const overviewPath = "/api/workflows/worktrees";

async function loadPlaywright() {
  if (playwrightModule.startsWith("/") || playwrightModule.startsWith(".")) {
    return import(pathToFileURL(path.join(path.resolve(playwrightModule), "index.js")).href);
  }
  return import(playwrightModule);
}

async function main() {
  const playwright = await loadPlaywright();
  const chromium = playwright.chromium ?? playwright.default?.chromium;
  assert.ok(chromium, "Playwright module must expose Chromium");
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(15_000);
    const pageErrors = [];
    const consoleErrors = [];
    const failedRequests = [];
    const overviewRequests = [];
    page.on("pageerror", (error) => pageErrors.push(String(error)));
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.origin === origin && url.pathname === overviewPath) overviewRequests.push(request.url());
    });
    page.on("requestfailed", (request) => {
      const failure = request.failure()?.errorText;
      if (new URL(request.url()).origin === origin && failure !== "net::ERR_ABORTED") {
        failedRequests.push(`${request.method()} ${request.url()} ${failure}`);
      }
    });
    page.on("response", (response) => {
      const url = new URL(response.url());
      if (url.origin === origin && url.pathname.startsWith("/api/workflows/") && response.status() >= 400) {
        failedRequests.push(`${response.status()} ${response.url()}`);
      }
    });

    const waitForGet = (pathname, file) => page.waitForResponse((response) => {
      const url = new URL(response.url());
      return response.request().method() === "GET" && url.origin === origin && url.pathname === pathname &&
        (file === undefined || url.searchParams.get("file") === file);
    });
    const listTab = page.getByTestId("overview-tab-list");
    const topologyTab = page.getByTestId("overview-tab-worktrees");
    const topology = page.getByTestId("worktree-topology-workspace");
    const drawer = page.getByTestId("worktree-node-drawer");
    const openOverview = async () => {
      await page.getByRole("button", { name: /^(工作流|Workflows)/i }).first().click();
      await listTab.waitFor();
    };
    const waitForDrawer = async (title) => {
      await drawer.getByRole("heading", { name: title, exact: true }).waitFor();
      await page.waitForFunction(() => {
        const drawer = document.querySelector('[data-testid="worktree-node-drawer"]');
        const heading = drawer?.querySelector("h3");
        const bounds = heading?.getBoundingClientRect();
        return drawer === document.activeElement && bounds && bounds.top >= 0 && bounds.bottom <= innerHeight;
      });
    };

    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await openOverview();
    await page.getByTestId("workflow-display-title").first().waitFor();
    await page.getByTestId("workflow-proposal-capsule").first().waitFor();
    assert.equal(overviewRequests.length, 0, "initial list must not request a global probe");

    const overviewResponse = waitForGet(overviewPath);
    await topologyTab.click();
    const response = await overviewResponse;
    assert.equal(response.status(), 200);
    const { projects } = await response.json();
    for (const slug of projectSlugs) await topology.getByTestId(`worktree-project-${slug}`).waitFor();
    assert.equal(overviewRequests.length, 1);

    const sample = projects.flatMap((project) => project.items).flatMap((item) => {
      if (process.env.SMOKE_RUN_ID && item.runId !== process.env.SMOKE_RUN_ID) return [];
      if (!item.proposalTitle || !item.stageSubRoomId || !item.exists || !item.registeredInGit) return [];
      const file = item.changedFiles.find(({ additions, deletions }) => (additions ?? 0) + (deletions ?? 0) > 0);
      return file ? [{ item, file: file.path }] : [];
    })[0];
    assert.ok(sample, "fixture must contain a titled worktree with a stage room and a changed text file");
    const { item, file } = sample;
    assert.notEqual(item.displayTitle, item.runId, "sample must show a semantic title");
    const node = topology.getByTestId(`worktree-node-${item.runId}-${item.role}`);
    const runPath = `/api/workflows/runs/${encodeURIComponent(item.runId)}/worktrees`;
    const diffPath = `${runPath}/${item.role}/diff`;
    const fileRow = (scope) => scope.getByTestId(`worktree-file-row-${item.role}`).filter({ hasText: file });
    const openDiff = async (scope) => {
      const waiting = waitForGet(diffPath, file);
      await fileRow(scope).click();
      const response = await waiting;
      assert.equal(response.status(), 200);
      const result = await response.json();
      assert.equal(result.file, file);
      assert.equal(result.binary, false);
      assert.match(result.diff, /^@@ /m);
      const expected = result.diff.split("\n").map((line) => line || " ");
      const lines = scope.getByTestId("worktree-diff-lines");
      await lines.waitFor();
      assert.deepEqual(await lines.locator(":scope > div").allTextContents(), expected);
      return result.diff;
    };

    await node.click();
    await waitForDrawer(item.displayTitle);
    const drawerDiff = await openDiff(drawer);
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "hidden" });
    assert.equal(await node.evaluate((element) => element === document.activeElement), true);

    const firstNode = topology.locator('svg [data-testid^="worktree-node-"]').first();
    const firstTitle = await firstNode.getAttribute("aria-label");
    assert.ok(firstTitle, "first graph node must be accessible");
    await firstNode.click();
    const firstHeading = (await drawer.getByRole("heading").textContent())?.trim();
    assert.ok(firstHeading);
    await waitForDrawer(firstHeading);
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "hidden" });
    await page.setViewportSize({ width: 390, height: 844 });
    await firstNode.press("Enter");
    await waitForDrawer(firstHeading);
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "hidden" });
    assert.equal(await firstNode.evaluate((element) => element === document.activeElement), true);
    await page.setViewportSize({ width: 1440, height: 900 });

    await listTab.click();
    const search = page.getByTestId("overview-workflow-search");
    const runCard = page.locator("article").filter({ has: page.getByTestId("workflow-run-id-tag").filter({ hasText: item.runId }) });
    await search.fill(`${item.runId}-missing`);
    await runCard.waitFor({ state: "hidden" });
    await search.fill(item.proposalTitle);
    await runCard.getByTestId("workflow-proposal-capsule").getByText(item.proposalTitle, { exact: true }).waitFor();
    await search.fill(item.displayTitle);
    await runCard.getByTestId("workflow-display-title").filter({ hasText: item.displayTitle }).waitFor();
    await runCard.getByRole("button", { name: /展开|Details/ }).click();
    const worktrees = waitForGet(runPath);
    await runCard.getByTestId("worktree-status-toggle").click();
    const status = await worktrees;
    assert.equal(status.status(), 200);
    assert.ok((await status.json()).items.some((role) => role.role === item.role && role.path === item.path));
    const statusCard = runCard.getByTestId("worktree-status-card");
    await statusCard.getByTestId(`worktree-files-toggle-${item.role}`).click();
    assert.equal(await openDiff(statusCard), drawerDiff, "both entry points must show the same diff");

    for (const [button, roomId] of [[/进子房|Stage Room/, item.stageSubRoomId], [/进母房|Project Room/, item.projectRoomId]]) {
      await topologyTab.click();
      await node.click();
      await drawer.getByRole("button", { name: button }).click();
      await page.locator("[data-active-chat-room]").filter({ visible: true }).waitFor();
      await page.waitForFunction((expectedRoomId) =>
        document.querySelector("[data-active-chat-room]")?.getAttribute("data-active-chat-room") === expectedRoomId,
      roomId);
      await openOverview();
    }

    assert.deepEqual({ pageErrors, consoleErrors, failedRequests }, { pageErrors: [], consoleErrors: [], failedRequests: [] });
    console.log(`[smoke] PASS ${projectSlugs.join(", ")} · ${item.runId}/${item.role} · ${file}`);
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error("[smoke] FAIL:", error);
  process.exitCode = 1;
});
