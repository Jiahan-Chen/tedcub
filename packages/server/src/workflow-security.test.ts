import assert from "node:assert/strict";
import { ChildProcess, execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { callTedcubTool, executeWorkflowTool, signTedcubMcpCaller, verifyTedcubMcpCaller } from "@chat-sop/harness-pi";
import { SopKernel } from "@chat-sop/sop-kernel";
import { Hono } from "hono";
import { mountWorkflowLongTaskRoutes, mountWorkflowStartRoute, type LoopbackRequest } from "./workflow-http.js";
import { buildWorkflowLongTaskSandbox, cleanupOwnedLongTasks, detectSystemdUser, launchWorkflowLongTask, probeWorkflowLongTask, WorkflowLongTaskDispatchError, WorkflowLongTaskSandboxError } from "./workflow-longtask.js";
import { buildDefaultWorkflowProfilesFile, resolveWorkflowProfilesPath } from "./workflow-profiles.js";
import { WorkflowRunner } from "./workflow-runner.js";
import { WorkflowRunStore } from "./workflow-store.js";

test("workflow start target list reaches the active review room and survives restart", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-loopback-")));
  const dataDir = path.join(root, "state");
  const projectRoot = path.join(root, "project");
  fs.mkdirSync(projectRoot);
  const makeKernel = () => new SopKernel({ dataDir, rolloverSoftTokenLimit: 12_000, rolloverWindowTurns: 6 });
  let kernel = makeKernel();
  const parent = kernel.createRoom({ name: "Project bot", kind: "direct" });
  const healthApp = new Hono();
  healthApp.get("/health", (c) => c.text("ready"));
  healthApp.get("/ready", (c) => c.redirect("http://127.0.0.1:3789/health"));
  const health = "http://127.0.0.1:18300/health";
  const redirect = "http://[::1]:18300/ready";
  const observed: Request[] = [];
  const reviewPrompts: string[] = [];
  const loopbackRequest: LoopbackRequest = async (url, options) => {
    const request = new Request(url, { ...options, redirect: "manual" });
    observed.push(request);
    return (await healthApp.request(request)).status;
  };
  const makeRunner = (controlPort = 19000) => new WorkflowRunner({
    kernel, dataDir, hubLessonsDir: null, loopbackRequest, controlPlanePorts: new Set([controlPort]),
    executeTurn: async ({ stage, prompt }) => {
      if (stage === "review") reviewPrompts.push(prompt);
      return { ok: true, text: stage === "review"
        ? '```json:workflow-review\n{"verdict":"PASS","summary":"Clean","contractCheck":"ok","findings":[],"requiredChecks":[]}\n```'
        : `${stage} completed` };
    },
  });
  let runner = makeRunner();
  t.after(() => {
    runner.dispose();
    kernel.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const start = (options: Record<string, unknown>) => executeWorkflowTool(kernel, parent.id, {
    action: "start", projectRoot, task: "Verify local service", useWorktree: false,
    skipFrontend: true, gateMode: "human", ...options,
  }, runner.createToolHost());
  const probe = (roomId: string | undefined, options: Record<string, unknown> = {}) =>
    executeWorkflowTool(kernel, roomId, { action: "probe_loopback", ...options }, runner.createToolHost());
  assert.equal((await start({ reviewLoopbackUrls: [health] })).ok, false);
  assert.equal((await start({ hostAccess: true, reviewLoopbackUrls: Array(9).fill(health) })).ok, false);
  assert.equal((await start({ hostAccess: true, reviewLoopbackUrls: ["http://localhost:19000/health"] })).ok, false);
  const started = await callTedcubTool(kernel, "tedcub_workflow", {
    action: "start", projectRoot, task: "Verify local service", useWorktree: false,
    skipFrontend: true, gateMode: "human", hostAccess: true, reviewLoopbackUrls: [health, redirect],
  }, { defaultRoomId: parent.id, workflowHost: runner.createToolHost() });
  assert.equal(started.ok, true, started.text);
  const runId = runner.listRuns(parent.id).runs[0]!.runId;
  const settled = await runner.waitForSettled(runId, 5_000);
  assert.equal(settled?.status, "waiting_gate");
  assert.deepEqual(settled.options.reviewLoopbackUrls, [health, redirect]);
  assert.ok(reviewPrompts[0]?.includes(health));
  assert.equal(observed.length, 0, "prompt generation must not make requests");
  const reviewRoom = settled.stages.review.activeSubRoomId!;
  const batch = await callTedcubTool(kernel, "tedcub_workflow", { action: "probe_loopback" }, {
    defaultRoomId: reviewRoom, workflowHost: runner.createToolHost(),
  });
  assert.equal(batch.ok, true, batch.text);
  assert.match(batch.text, /HTTP 200/);
  assert.match(batch.text, /HTTP 302/);
  assert.deepEqual(observed.map((request) => request.url), [health, redirect]);
  for (const request of observed) {
    assert.equal(request.method, "GET");
    assert.equal(request.body, null);
    assert.deepEqual([...request.headers], []);
  }
  for (const options of [
    { url: health, method: "POST" }, { url: health, body: null }, { url: health, headers: {} },
    { url: "https://127.0.0.1:18300/health" }, { url: "http://example.test/health" },
    { url: "http://127.0.0.1:18300/other" }, { url: "http://[::1]:3789/health" },
    { url: health, runId: "other-run" },
  ]) assert.equal((await probe(reviewRoom, options)).statusCode, 403);
  for (const room of [parent.id, settled.stages.research.activeSubRoomId!, settled.stages.backend.activeSubRoomId!, undefined]) {
    assert.equal((await probe(room, { url: health })).statusCode, 403);
  }
  kernel.updateWorkflowSubRoom(reviewRoom, { archived: true });
  assert.equal((await probe(reviewRoom, { url: health })).statusCode, 403);
  kernel.updateWorkflowSubRoom(reviewRoom, { archived: false });
  assert.equal(observed.length, 2);

  runner.dispose();
  kernel.dispose();
  kernel = makeKernel();
  runner = makeRunner(18300);
  assert.equal((await probe(reviewRoom, { url: health })).statusCode, 403, "a newly protected port is denied after restart");
  assert.equal(observed.length, 2);
  runner.dispose();
  runner = makeRunner();
  assert.equal((await probe(reviewRoom, { runId, url: health, method: "GET" })).statusCode, 200);
  assert.equal((await probe(reviewRoom, { url: health })).statusCode, 200);
  assert.equal((await runner.stopRun(runId)).ok, true);
  assert.equal((await probe(reviewRoom, { url: health })).statusCode, 403);

  const onDemand = await start({ profile: "host-verified" });
  assert.equal(onDemand.ok, true, onDemand.text);
  const onDemandId = runner.listRuns(parent.id).runs.find((run) => run.status !== "stopped")!.runId;
  const onDemandRun = await runner.waitForSettled(onDemandId, 5_000);
  assert.ok(reviewPrompts.at(-1)?.includes("传入 url"));
  assert.equal((await probe(onDemandRun?.stages.review.activeSubRoomId!)).statusCode, 400);
  assert.equal((await probe(onDemandRun?.stages.review.activeSubRoomId!, { url: health })).statusCode, 200);
  assert.equal((await runner.stopRun(onDemandId)).ok, true);

  assert.equal((await start({})).ok, true);
  const disabledId = runner.listRuns(parent.id).runs.find((run) => run.status !== "stopped")!.runId;
  const disabledRun = await runner.waitForSettled(disabledId, 5_000);
  assert.equal((await probe(disabledRun?.stages.review.activeSubRoomId!, { url: health })).statusCode, 403);
  assert.equal(observed.length, 5);
  assert.equal((await runner.stopRun(disabledId)).ok, true);

  const profiles = buildDefaultWorkflowProfilesFile();
  profiles.profiles["host-verified"]!.reviewLoopbackUrls = [health];
  fs.writeFileSync(resolveWorkflowProfilesPath(dataDir), JSON.stringify(profiles));
  const app = new Hono();
  mountWorkflowStartRoute(app, runner, kernel);
  const httpStart = (options: Record<string, unknown>) => app.request("/api/workflows/runs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      projectRoomId: parent.id, projectRoot, task: "Verify HTTP start", useWorktree: false,
      skipFrontend: true, gateMode: "human", profile: "host-verified", ...options,
    }),
  });
  assert.equal((await httpStart({ reviewLoopbackUrls: "not an array" })).status, 400);
  assert.equal((await httpStart({ hostAccess: false })).status, 400);
  for (const [input, expected] of [
    [{}, health],
    [{ reviewLoopbackUrls: [redirect] }, redirect],
  ] as const) {
    const response = await httpStart(input);
    assert.equal(response.status, 201);
    const { run } = await response.json();
    assert.deepEqual(run.options.reviewLoopbackUrls, [expected]);
    const atReview = await runner.waitForSettled(run.runId, 5_000);
    assert.equal((await probe(atReview?.stages.review.activeSubRoomId!)).statusCode, 200);
    assert.equal(observed.at(-1)?.url, expected);
    assert.equal((await runner.stopRun(run.runId)).ok, true);
  }
});

test("host long-task paths apply sensitive-file policy relative to the verified cwd", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-lt-paths-")));
  const dataDir = path.join(root, "state");
  const projectRoot = path.join(root, "project");
  const cwd = path.join(projectRoot, "build");
  fs.mkdirSync(path.join(cwd, "local config"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".env"), "fixture");
  fs.writeFileSync(path.join(cwd, "local config", ".env.local"), "fixture");
  fs.writeFileSync(path.join(cwd, "README.md"), "ordinary");
  fs.writeFileSync(path.join(cwd, ".env.example"), "template");
  fs.symlinkSync(".env", path.join(cwd, "alias.txt"));
  fs.symlinkSync(".env.missing", path.join(cwd, "dangling-env"));
  fs.symlinkSync("local config", path.join(cwd, "linked"));
  fs.symlinkSync(dataDir, path.join(cwd, "control-link"));
  const kernel = new SopKernel({ dataDir, rolloverSoftTokenLimit: 12_000, rolloverWindowTurns: 6 });
  const parent = kernel.createRoom({ name: "Project bot", kind: "direct" });
  const launch = t.mock.fn<typeof launchWorkflowLongTask>(async (input) => ({
    taskId: "fixture", runId: input.runId, stage: input.stage, command: input.command,
    cwd: input.cwd, logPath: path.join(root, "fixture.log"), metaPath: path.join(root, "fixture.json"),
    launchMode: "detached", status: "done", ownedByRun: true, startedAt: new Date().toISOString(),
  }));
  const runner = new WorkflowRunner({
    kernel, dataDir, hubLessonsDir: null, launchLongTask: launch,
    executeTurn: async ({ stage }) => ({
      ok: true, text: stage === "review"
        ? '```json:workflow-review\n{"verdict":"PASS","summary":"Clean","contractCheck":"ok","findings":[],"requiredChecks":[]}\n```'
        : `${stage} completed`,
    }),
  });
  t.after(() => {
    runner.dispose();
    kernel.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const { runId } = await runner.startRun({
    projectRoomId: parent.id, projectRoot, useWorktree: false, hostAccess: true,
    task: "Check host task paths", skipFrontend: true,
  });
  const settled = await runner.waitForSettled(runId, 5_000);
  const room = settled?.stages.backend.activeSubRoomId;
  assert.ok(room);
  const host = runner.createToolHost();
  const runTask = (command: string, args?: string[]) => executeWorkflowTool(kernel, room, {
    action: "start_longtask", cwd, command, args,
  }, host);
  const denied = [
    ["cat", [path.join(cwd, ".env")]],
    ["cat .env"], ["cat ./.env"], ["cat<.env"],
    ["cat 'local config/.env.local'"], ["cat", ["local config/.env.local"]],
    ["tool --env-file=linked/.env.local"], ["cat", ["alias.txt"]], ["touch dangling-env"],
    ["ls ~/.ssh"], ["ls ~/.gnupg"], ["ls ~/.aws"], ["ls ~/.tedcub"],
    ["ls", [dataDir]], ["ls control-link"], ["touch control-link/new-file"],
  ] as const;
  for (const [command, args] of denied) {
    await t.test(`${command} ${args?.join(" ") ?? ""}`, async () => {
      const before = launch.mock.callCount();
      const response = await host.startLongTask!({ runId, stage: "backend", callerRoomId: room,
        cwd, command, args: args ? [...args] : undefined });
      assert.equal(launch.mock.callCount(), before, "denied target reached the executor");
      assert.equal(response.ok, false);
      assert.equal(response.statusCode, 403);
      assert.match(response.message, /敏感保护规则/);
    });
  }
  const before = launch.mock.callCount();
  const allowed = await runTask("cat", ["README.md", ".env.example"]);
  assert.equal(allowed.ok, true, allowed.text);
  assert.equal(launch.mock.callCount(), before + 1);
});

test("host-native managed tasks inherit host environment, persist isolation and stop cleanly", async (t) => {
  const ps = promisify(execFile);
  const liveProcesses = async () => (await ps("ps", ["-axo", "pid=,pgid=,stat="])).stdout
    .trim().split("\n").map((row) => {
      const [pid, group, state] = row.trim().split(/\s+/);
      return { pid: Number(pid), group: Number(group), state };
    })
    // An orphan may remain in the table as a zombie until its new parent reaps it.
    .filter(({ state }) => state && !state.startsWith("Z"));
  const poll = async <T>(read: () => T | Promise<T>, ready: (value: T) => boolean): Promise<T> => {
    const deadline = performance.now() + 3_000;
    let value = await read();
    while (!ready(value) && performance.now() < deadline) {
      await delay(25);
      value = await read();
    }
    return value;
  };
  const hasUserBus = await detectSystemdUser();
  for (const launchMode of ["detached", "systemd-user"] as const) {
    await t.test(launchMode, async (sub) => {
      if (launchMode === "systemd-user" && !hasUserBus) return sub.skip("systemd user bus unavailable");
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-native-longtask-")));
      const dataDir = path.join(root, "state");
      const projectRoot = fs.mkdirSync(path.join(root, "project"), { recursive: true })!;
      const runtime = process.env.XDG_RUNTIME_DIR ?? (hasUserBus ? `/run/user/${process.getuid?.()}` : root);
      const kernel = new SopKernel({ dataDir, rolloverSoftTokenLimit: 12_000, rolloverWindowTurns: 6 });
      const parent = kernel.createRoom({ name: "Native long task", kind: "direct" });
      const secretNames = ["TEDCUB_MCP_SECRET", "TEDCUB_API_TOKEN", "TEDCUB_AUTH_TOKEN",
        "TEDCUB_SESSION_ID", "TEDCUB_INTERNAL_KEY", "TEDCUB_SECRET_KEY", "LLM_API_KEY", "NINEROUTER_API_KEY"];
      const secretValue = `synthetic-${launchMode}-credential`;
      const runner = new WorkflowRunner({
        kernel, dataDir, hubLessonsDir: null,
        executeTurn: async ({ stage }) => ({ ok: true, text: stage === "review"
          ? '```json:workflow-review\n{"verdict":"PASS","summary":"Clean","contractCheck":"OK","findings":[],"requiredChecks":[]}\n```'
          : "fixture" }),
        launchLongTask: (input) => launchWorkflowLongTask({ ...input, forceDetached: launchMode === "detached",
          env: { ...process.env, XDG_RUNTIME_DIR: runtime, CUDA_TEDCUB_TEST: "fixture gpu toolchain",
            ...Object.fromEntries(secretNames.map((name) => [name, secretValue])) },
        }),
      });
      const { runId } = await runner.startRun({
        projectRoomId: parent.id, projectRoot, useWorktree: false, hostAccess: true,
        task: "Verify native long task lifecycle", skipFrontend: true,
      });
      const external = spawn("/bin/sleep", ["30"], { detached: true, stdio: "ignore" });
      const taskGroups = new Set<number>();
      sub.after(async () => {
        try { await runner.stopRun(runId); } finally {
          external.kill();
          // Clean up this fixture even if a mutation leaves a finished task's worker running.
          for (const { pid, group } of await liveProcesses()) {
            if (!taskGroups.has(group)) continue;
            try { process.kill(pid, "SIGKILL"); } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
            }
          }
          runner.dispose();
          kernel.dispose();
          fs.rmSync(root, { recursive: true, force: true });
        }
      });
      const settled = await runner.waitForSettled(runId, 5_000);
      assert.ok(settled?.activeGate);
      const backend = settled?.stages.backend.activeSubRoomId;
      const review = settled?.stages.review.activeSubRoomId;
      assert.ok(backend && review);
      const host = runner.createToolHost();
      assert.equal((await host.startLongTask!({ runId, stage: "backend", command: "true", callerRoomId: review })).statusCode, 403);
      const hostDisk = process.platform === "linux" ? process.env.TEDCUB_TEST_HOST_MOUNTPOINT : undefined;

      const command = [
        "set -e",
        'test -d "$XDG_RUNTIME_DIR"',
        'test "$CUDA_TEDCUB_TEST" = "fixture gpu toolchain"',
        ...secretNames.map((name) => `test -z "\${${name}+present}"`),
        ...(launchMode === "systemd-user" ? ["systemctl --user show -p Version --value"] : []),
        ...(process.platform === "linux" ? ["findmnt -n -o TARGET -T .", "readlink /proc/self/ns/mnt"] : []),
        ...(hostDisk ? ['findmnt -n --mountpoint "$TEDCUB_TEST_HOST_MOUNTPOINT" -o TARGET'] : []),
        'printf "%s\\n" "$XDG_RUNTIME_DIR"',
        "trap '' HUP",
      ].join("; ") + `; sleep 30 & printf 'native-ready:%s\\n' "$!"`;
      const start = async (shellTail = "wait") => {
        const response = await executeWorkflowTool(kernel, backend, {
          action: "start_longtask", command: `${command}; ${shellTail}`,
        }, host);
        assert.equal(response.ok, true, response.text);
        const task = runner.getRun(runId)?.longTasks?.at(-1);
        assert.ok(task?.pid);
        assert.equal(task.launchMode, launchMode);
        assert.equal(task.isolationMode, "host-native");
        const log = await poll(() => fs.readFileSync(task.logPath, "utf8"),
          (value) => /native-ready:\d+\n|__TEDCUB_EXIT:/.test(value));
        const worker = log.match(/^native-ready:(\d+)$/m);
        assert.ok(worker, log);
        const workerPid = Number(worker[1]);
        const group = task.pid;
        taskGroups.add(group);
        const members = (await liveProcesses()).filter((proc) => proc.group === group).map(({ pid }) => pid);
        assert.ok(members.includes(group) && members.includes(workerPid) && group !== workerPid,
          "the shell and background worker must be alive in the same process group");
        assert.ok(log.split("\n").includes(runtime), log);
        if (process.platform === "linux") {
          assert.ok(log.includes(fs.readlinkSync("/proc/self/ns/mnt")), log);
        }
        if (hostDisk) assert.ok(log.split("\n").includes(hostDisk), log);
        assert.ok(!log.includes(secretValue));
        const meta = fs.readFileSync(task.metaPath, "utf8");
        assert.equal(JSON.parse(meta).isolationMode, "host-native");
        assert.ok(!meta.includes(secretValue));
        const store = new WorkflowRunStore(dataDir);
        assert.equal(store.loadRun(settled.projectSlug, runId)?.longTasks?.at(-1)?.isolationMode, "host-native");
        assert.ok(!fs.readFileSync(store.getRunFilePath(settled.projectSlug, runId), "utf8").includes(secretValue));
        assert.match((await host.listLongTasks!(runId)).summary, /isolation=host-native/);
        return { taskId: task.taskId, shellPid: task.pid, workerPid, group, logPath: task.logPath };
      };
      const assertReclaimed = async ({ shellPid, workerPid, group }: Awaited<ReturnType<typeof start>>, action: string) => {
        const remaining = await poll(async () => (await liveProcesses()).filter((proc) =>
          proc.pid === shellPid || proc.pid === workerPid || proc.group === group), (members) => members.length === 0);
        assert.deepEqual(remaining, [], `${action} left live processes (shell=${shellPid}, worker=${workerPid}, group=${group})`);
        taskGroups.delete(group);
        assert.ok((await liveProcesses()).some(({ pid }) => pid === external.pid), "external process must remain alive");
      };

      if (launchMode === "detached") {
        const exited = await start("while [ ! -f release-shell ]; do sleep 0.05; done; exit 0");
        fs.writeFileSync(path.join(projectRoot, "release-shell"), "");
        const log = await poll(() => fs.readFileSync(exited.logPath, "utf8"),
          (value) => value.includes("__TEDCUB_EXIT:0__"));
        assert.match(log, /__TEDCUB_EXIT:0__/, "wrapper must record the shell's normal exit");
        await assertReclaimed(exited, "shell exit");
      }

      const task = await start();
      assert.equal((await host.stopLongTask!({ runId, taskId: task.taskId, callerRoomId: review })).statusCode, 403);
      const stopped = await executeWorkflowTool(kernel, backend, { action: "stop_longtask", taskId: task.taskId }, host);
      assert.equal(stopped.ok, true, stopped.text);
      await assertReclaimed(task, "stop_longtask");

      const second = await start();
      const stoppedAtGate = await runner.answerGate({
        runId, gateId: settled.activeGate.gateId, choice: "stop", decidedBy: "human",
      });
      assert.equal(stoppedAtGate.ok, true, stoppedAtGate.message);
      assert.equal(runner.getRun(runId)?.longTasks?.at(-1)?.status, "stopped");
      await assertReclaimed(second, "gate stop");
    });
  }
});

test("host-native systemd dispatch supplies client environment by name and filters manager credentials", async (t) => {
  if (process.platform !== "linux") return t.skip("systemd dispatch only runs on Linux");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-native-systemd-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of ["systemctl", "systemd-run"]) fs.writeFileSync(path.join(root, name), "", { mode: 0o700 });
  const clientSecrets = {
    TEDCUB_MCP_SECRET: "synthetic-client-mcp-secret",
    LLM_API_KEY: "synthetic-client-llm-secret",
    NINEROUTER_API_KEY: "synthetic-client-ninerouter-secret",
  };
  const managerSecrets = {
    TEDCUB_AUTH_TOKEN: "synthetic-manager-auth-secret",
    LLM_API_KEY: "synthetic-manager-llm-secret",
    NINEROUTER_API_KEY: "synthetic-manager-ninerouter-secret",
  };
  const env = {
    PATH: `${root}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: root, XDG_RUNTIME_DIR: root,
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture-bus", CONDA_PREFIX: "/fixture env",
    ...clientSecrets,
  };
  const prototype = ChildProcess.prototype as ChildProcess & {
    spawn(options: { file: string; args: string[]; envPairs: string[] }): number;
  };
  const originalSpawn = prototype.spawn;
  let wrapperExit: Promise<number | null> | undefined;
  const forwardedCredentials: string[] = [];
  const inheritedClientCredentials: string[] = [];
  let leakedValueInArgs = false;
  t.mock.method(prototype, "spawn", function (this: ChildProcess, options: Parameters<typeof originalSpawn>[0]) {
    const name = path.basename(options.file);
    if (name !== "systemctl" && name !== "systemd-run") return originalSpawn.call(this, options);
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    queueMicrotask(() => {
      if (name === "systemd-run") {
        const vars = options.args.filter((arg) => arg.startsWith("--setenv=")).map((arg) => arg.slice(9));
        assert.ok(vars.includes("PATH") && vars.includes("CONDA_PREFIX") && vars.includes("DBUS_SESSION_BUS_ADDRESS"));
        assert.ok(vars.every((variable) => !variable.includes("=")));
        const clientEnv = Object.fromEntries(options.envPairs.map((pair) => {
          const equals = pair.indexOf("=");
          return [pair.slice(0, equals), pair.slice(equals + 1)];
        }));
        forwardedCredentials.push(...Object.keys(clientSecrets).filter((key) => vars.includes(key)));
        inheritedClientCredentials.push(...Object.keys(clientSecrets).filter((key) => Object.hasOwn(clientEnv, key)));
        leakedValueInArgs = Object.values(clientSecrets).some((value) => options.args.some((arg) => arg.includes(value)));
        const [file, ...args] = options.args.slice(-3);
        const wrapper = spawn(file!, args, { cwd: root, stdio: "ignore", env: {
          ...managerSecrets, ...Object.fromEntries(vars.map((variable) => [variable, clientEnv[variable]])),
        } });
        wrapperExit = new Promise<number | null>((resolve, reject) => {
          wrapper.once("error", reject);
          wrapper.once("exit", resolve);
        });
      }
      if (name === "systemctl") this.stdout!.push("fixture\n");
      this.stdout!.push(null);
      this.stderr!.push(null);
      this.emit("close", 0, null);
    });
    return 0;
  });
  const dataDir = path.join(root, "state");
  const projectRoot = fs.mkdirSync(path.join(root, "project"), { recursive: true })!;
  const kernel = new SopKernel({ dataDir, rolloverSoftTokenLimit: 12_000, rolloverWindowTurns: 6 });
  const runner = new WorkflowRunner({
    kernel, dataDir, hubLessonsDir: null,
    executeTurn: async () => ({ ok: true, text: "fixture" }),
    launchLongTask: (input) => launchWorkflowLongTask({ ...input, env }),
  });
  t.after(() => { runner.dispose(); kernel.dispose(); });
  const run = await runner.startRun({
    projectRoomId: kernel.createRoom({ name: "Systemd long task", kind: "direct" }).id,
    projectRoot, task: "Verify native environment transfer", hostAccess: true,
    skipFrontend: true, useWorktree: false, gateMode: "human",
  });
  await runner.waitForSettled(run.runId, 5_000);
  const command = [
    'test "$CONDA_PREFIX" = "/fixture env"',
    'test "$DBUS_SESSION_BUS_ADDRESS" = "unix:path=/fixture-bus"',
    ...Object.keys({ ...clientSecrets, ...managerSecrets }).map((name) => `test -z "\${${name}+present}"`),
  ].join(" && ");
  const result = await runner.launchLongTask({ runId: run.runId, stage: "backend", command });
  assert.ok(result.ok && result.task, result.message);
  const { task } = result;
  assert.equal(task.launchMode, "systemd-user");
  assert.equal(task.isolationMode, "host-native");
  assert.ok(wrapperExit);
  assert.equal(await wrapperExit, 0, "the business process inherited a credential or missed required host environment");
  assert.deepEqual(forwardedCredentials, []);
  assert.deepEqual(inheritedClientCredentials, []);
  assert.equal(leakedValueInArgs, false);
  assert.equal((await probeWorkflowLongTask(task)).status, "done");
  const ledgerPath = new WorkflowRunStore(dataDir).getRunFilePath(run.projectSlug, run.runId);
  for (const file of [task.metaPath, task.logPath, ledgerPath]) {
    const content = fs.readFileSync(file, "utf8");
    for (const value of [...Object.values(clientSecrets), ...Object.values(managerSecrets)]) {
      assert.ok(!content.includes(value), `credential persisted in ${path.basename(file)}`);
    }
  }
});

test("direct long-task writes never reach the runner", async () => {
  const app = new Hono();
  const ledger = [{ taskId: "existing", status: "running" }];
  let probes = 0;
  const executor = {
    launchLongTask: async () => { ledger.push({ taskId: "unexpected", status: "running" }); },
    stopSingleLongTask: async () => { ledger[0]!.status = "stopped"; },
    probeRunLongTasks: async () => {
      probes += 1;
      return { ok: true, statusCode: 200, tasks: [] };
    },
  };
  mountWorkflowLongTaskRoutes(app, executor);
  const before = JSON.stringify(ledger);
  const route = "/api/workflows/runs/workflow/longtasks";
  for (const uri of [route, `${route}/existing/stop`]) {
    const response = await app.request(`http://127.0.0.1${uri}`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Tedcub-Room-Id": "backend" },
      body: JSON.stringify({ stage: "backend", command: "must not run" }),
    });
    assert.equal(response.status, 403);
  }
  assert.equal(probes, 0);
  assert.equal(JSON.stringify(ledger), before);
  assert.equal((await app.request(route)).status, 200);
  assert.equal(probes, 1);
});

test("MCP bearer cannot change room or persona identity", () => {
  const secret = "example server secret";
  const reviewBearer = `Bearer ${signTedcubMcpCaller(secret, "review", "reviewer")}`;
  assert.ok(verifyTedcubMcpCaller(secret, reviewBearer, "review", "reviewer"));
  assert.equal(verifyTedcubMcpCaller(secret, reviewBearer, "backend", "reviewer"), false);
  assert.equal(verifyTedcubMcpCaller(secret, reviewBearer, "review", "developer"), false);
  assert.equal(verifyTedcubMcpCaller(secret, `Bearer ${secret}`, "backend"), false);
});

test("cancelled long-task dispatch creates no wrapper or task metadata", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-cancel-launch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  const runDir = path.join(root, "state");
  fs.mkdirSync(workspace);
  const controller = new AbortController();
  controller.abort();
  for (const forceDetached of [true, false]) {
    await assert.rejects(launchWorkflowLongTask({
      runId: "fixture-run", stage: "backend", command: "printf fixture", cwd: workspace,
      runDir, access: { preset: "full-auto", writableRoots: [workspace], controlDirectory: runDir },
      forceDetached, signal: controller.signal,
    }), controller.signal.reason);
    assert.equal(fs.existsSync(runDir), false);
  }
});

test("systemd long-task launches isolate same-label jobs and only clean confirmed dispatches", async (t) => {
  if (process.platform !== "linux") return t.skip("systemd dispatch only runs on Linux");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-systemd-dispatch-"));
  const bin = path.join(root, "bin");
  const dataDir = path.join(root, "state");
  const projectRoot = path.join(root, "workspace");
  for (const dir of [bin, projectRoot]) fs.mkdirSync(dir);
  for (const name of ["bwrap", "systemd-run", "systemctl"]) {
    fs.writeFileSync(path.join(bin, name), "", { mode: 0o700 });
  }
  let mode = "success";
  let busUnavailable = false;
  const units = new Map<string, string>();
  const attempted: string[] = [];
  const inspected: string[] = [];
  const stopped: string[] = [];
  const prototype = ChildProcess.prototype as ChildProcess & {
    spawn(options: { file: string; args: string[] }): number;
  };
  const originalSpawn = prototype.spawn;
  t.mock.method(prototype, "spawn", function (this: ChildProcess, options: Parameters<typeof originalSpawn>[0]) {
    const name = path.basename(options.file);
    if (!["bwrap", "systemctl", "systemd-run"].includes(name)) return originalSpawn.call(this, options);
    const args = options.args.slice(1);
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    queueMicrotask(() => {
      let status = 0;
      if (name === "systemd-run") {
        const value = (key: string) => args.find((arg) => arg.startsWith(key + "="))!.slice(key.length + 1);
        const unit = value("--unit");
        attempted.push(unit);
        if (units.has(unit) || mode === "duplicate") {
          if (!units.has(unit)) units.set(unit, "preexisting fixture");
          this.stderr!.push("Failed to start transient service unit: Unit " + unit + " already exists.");
          status = 1;
        } else {
          units.set(unit, mode === "foreign-timeout" ? "preexisting fixture" : value("--description"));
          if (mode !== "foreign-timeout") {
            const metaPath = args.at(-1)!;
            const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
            fs.writeFileSync(metaPath, JSON.stringify({ ...meta, childPid: 12345 }));
          }
          if (mode.endsWith("timeout")) {
            this.stderr!.push("Connection timed out");
            status = 1;
          }
        }
      } else if (name === "systemctl") {
        const unit = args.at(-1)!;
        if (args.includes("Version")) this.stdout!.push("fixture");
        if (args.includes("ActiveState")) this.stdout!.push(`ActiveState=${units.has(unit) ? "active" : "inactive"}\n`);
        if (args.includes("Description")) {
          inspected.push(unit);
          if (busUnavailable) {
            this.stderr!.push("Connection timed out");
            status = 1;
          } else {
            this.stdout!.push(`LoadState=${units.has(unit) ? "loaded" : "not-found"}\nDescription=${units.get(unit) ?? ""}\n`);
          }
        }
        if (args.includes("stop")) {
          stopped.push(unit);
          units.delete(unit);
        }
      }
      this.stdout!.push(null);
      this.stderr!.push(null);
      this.emit("close", status, null);
    });
    return 0;
  });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${oldPath ?? "/usr/bin:/bin"}`;
  const kernel = new SopKernel({ dataDir, rolloverSoftTokenLimit: 12_000, rolloverWindowTurns: 6 });
  const parent = kernel.createRoom({ name: "Project bot", kind: "direct" });
  let firstTask: Awaited<ReturnType<typeof launchWorkflowLongTask>> | undefined;
  const makeRunner = () => new WorkflowRunner({
    kernel, dataDir, hubLessonsDir: null,
    executeTurn: async () => ({ ok: true, text: "fixture" }),
    launchLongTask: (input) => {
      if (mode === "ledger-conflict" && firstTask) {
        throw new WorkflowLongTaskDispatchError({ ...firstTask, taskId: input.taskId! }, new Error("fixture timeout"));
      }
      return launchWorkflowLongTask({ ...input, env: {
        ...process.env, TEDCUB_LONG_TASK_LAUNCH_MODE: "auto",
      } });
    },
  });
  let runner = makeRunner();
  t.after(() => {
    runner.dispose();
    kernel.dispose();
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const { runId } = await runner.startRun({
    projectRoomId: parent.id, projectRoot, task: "Check dispatch isolation", gateMode: "human",
    skipFrontend: true, useWorktree: false,
  });
  const run = await runner.waitForSettled(runId, 5_000);
  assert.ok(run?.activeGate);
  const start = () => runner.launchLongTask({ runId, stage: "backend", label: "integration-tests", command: "printf fixture" });
  const store = new WorkflowRunStore(dataDir);

  mode = "duplicate";
  const refused = await start();
  assert.equal(refused.statusCode, 503, refused.message);
  const duplicate = attempted.at(-1)!;
  assert.equal(stopped.length, 0, "an explicit duplicate must never stop the existing unit");
  assert.equal(units.get(duplicate), "preexisting fixture");

  mode = "success";
  const first = await start();
  const second = await start();
  assert.ok(first.ok && first.task?.unitName, first.message);
  assert.ok(second.ok && second.task?.unitName, second.message);
  assert.equal(first.task.isolationMode, "bwrap");
  assert.equal(JSON.parse(fs.readFileSync(first.task.metaPath, "utf8")).isolationMode, "bwrap");
  firstTask = first.task;
  const firstUnit = first.task.unitName;
  assert.equal(first.task.taskId.slice(0, 24), second.task.taskId.slice(0, 24));
  assert.notEqual(firstUnit, second.task.unitName);
  assert.equal((await runner.stopSingleLongTask(runId, second.task.taskId)).ok, true);

  for (mode of ["ledger-conflict", "foreign-timeout", "accepted-timeout"]) {
    assert.equal((await start()).statusCode, 503, mode);
    assert.ok(units.has(firstUnit), mode);
  }
  assert.equal(attempted.length, 5);
  assert.deepEqual(inspected, attempted.slice(-2));
  assert.deepEqual(stopped, [second.task.unitName, attempted.at(-1)]);
  assert.equal(units.get(duplicate), "preexisting fixture");
  assert.equal(units.get(attempted.at(-2)!), "preexisting fixture");
  assert.deepEqual(store.loadRun(run.projectSlug, runId)?.longTasks?.map(({ taskId, status }) => [taskId, status]),
    [[first.task.taskId, "running"], [second.task.taskId, "stopped"]]);

  busUnavailable = true;
  mode = "accepted-timeout";
  const request = () => runner.launchLongTask({ runId, stage: "backend", command: "printf pending" });
  assert.equal((await request()).statusCode, 503);
  const pendingUnit = attempted.at(-1)!;
  const pending = store.loadRun(run.projectSlug, runId)?.longTasks?.find((task) => task.unitName === pendingUnit);
  assert.ok(pending, "an accepted dispatch must survive a simultaneous bus outage");
  assert.equal(pending.pid, 12345);
  assert.ok(fs.existsSync(pending.metaPath));
  assert.equal(pending.pendingUnitDescription, units.get(pendingUnit));
  assert.equal((await request()).statusCode, 409);
  assert.equal(attempted.length, 6);
  mode = "foreign-timeout";
  assert.equal((await runner.launchLongTask({ runId, stage: "backend", command: "printf foreign" })).statusCode, 503);
  const pendingForeign = attempted.at(-1)!;
  const probed = await runner.probeRunLongTasks(runId, { grace: { minProbes: 1, minMs: 0 } });
  assert.equal(probed.tasks.find((task) => task.unitName === pendingUnit)?.status, "running");
  assert.equal((await runner.stopRun(runId)).statusCode, 503);
  assert.ok(units.has(pendingUnit));
  assert.ok(units.has(pendingForeign));
  assert.ok(!stopped.includes(pendingUnit));

  runner.dispose();
  busUnavailable = false;
  runner = makeRunner();
  await tick();
  const recovered = store.loadRun(run.projectSlug, runId)?.longTasks ?? [];
  assert.equal(recovered.find((task) => task.unitName === pendingUnit)?.status, "stopped");
  assert.equal(recovered.find((task) => task.unitName === pendingForeign)?.ownedByRun, false);
  assert.equal((await runner.stopRun(runId)).statusCode, 200);
  assert.equal((await runner.stopRun(runId)).statusCode, 200);
  assert.equal(stopped.filter((unit) => unit === pendingUnit).length, 1);
  assert.ok(!units.has(pendingUnit));
  assert.ok(units.has(duplicate));
  assert.ok(units.has(attempted[3]!));
  assert.ok(units.has(pendingForeign));
  assert.ok(!stopped.includes(pendingForeign));
});

test("double-timeout systemd task preserves exit receipt after --collect removes unit", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-collected-receipt-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binDir = path.join(root, "bin");
  fs.mkdirSync(binDir);
  const fakeSystemctl = path.join(binDir, "systemctl");
  fs.writeFileSync(
    fakeSystemctl,
    `#!/bin/sh
echo "LoadState=not-found"
exit 0
`,
    { mode: 0o755 },
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH || ""}`,
  };

  const completedAt = "2026-12-17T12:00:00.000Z";
  const metaPath = path.join(root, "task.json");
  const logPath = path.join(root, "task.log");
  fs.writeFileSync(
    metaPath,
    JSON.stringify({ wrapperPid: 999999, childPid: 999998, exitCode: 0, completedAt }),
  );
  fs.writeFileSync(logPath, "done\n");

  const pendingRecord = {
    taskId: "lt_collected_01",
    runId: "wf_collected_01",
    stage: "backend" as const,
    command: "printf ok",
    cwd: root,
    logPath,
    metaPath,
    unitName: "tedcub-wf-collected-01.service",
    pendingUnitDescription: "tedcub workflow longtask wf_collected_01 lt_collected_01",
    launchMode: "systemd-user" as const,
    status: "running" as const,
    ownedByRun: true,
    startedAt: "2026-12-17T11:59:00.000Z",
  };

  const probed = await probeWorkflowLongTask(pendingRecord, { env });
  assert.equal(probed.status, "done");
  assert.equal(probed.exitCode, 0);
  assert.equal(probed.ownedByRun, true);
  assert.equal(probed.completedAt, completedAt);
  assert.equal(probed.pendingUnitDescription, undefined);

  const cleaned = await cleanupOwnedLongTasks([pendingRecord], env);
  assert.equal(cleaned.warnings.length, 0);
  assert.equal(cleaned.cleanedTaskIds.length, 0);
  assert.equal(cleaned.tasks[0]?.status, "done");
  assert.equal(cleaned.tasks[0]?.exitCode, 0);
  assert.equal(cleaned.tasks[0]?.ownedByRun, true);
  assert.equal(cleaned.tasks[0]?.completedAt, completedAt);
  assert.equal(cleaned.tasks[0]?.pendingUnitDescription, undefined);
});

test("detached cleanup waits until the wrapper and child have exited", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-detached-cleanup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wrapperPid = 2_100_000_000;
  const childPid = wrapperPid + 1;
  const alive = new Set([wrapperPid, childPid]);
  const signalled: number[] = [];
  const kill = process.kill;
  t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    if (![wrapperPid, childPid].includes(Math.abs(pid))) return kill(pid, signal);
    if (!alive.has(Math.abs(pid))) throw Object.assign(new Error("No such process"), { code: "ESRCH" });
    if (signal !== 0) signalled.push(pid);
    return true;
  });
  const metaPath = path.join(root, "fixture.json");
  fs.writeFileSync(metaPath, JSON.stringify({ wrapperPid, childPid }));
  let finished = false;
  const cleanup = cleanupOwnedLongTasks([{
    taskId: "fixture", runId: "fixture-run", stage: "backend", command: "printf fixture",
    cwd: root, logPath: path.join(root, "fixture.log"), metaPath, wrapperPid,
    launchMode: "detached", status: "running", ownedByRun: true, startedAt: new Date().toISOString(),
  }]).then((result) => {
    finished = true;
    return result;
  });
  await tick();
  assert.deepEqual(signalled, [wrapperPid, -childPid]);
  assert.equal(finished, false);
  alive.delete(wrapperPid);
  await delay(60);
  assert.equal(finished, false);
  alive.delete(childPid);
  const result = await cleanup;
  assert.equal(result.tasks[0]?.status, "stopped");
  assert.deepEqual(result.cleanedTaskIds, ["fixture"]);
});

test("long-task OS boundaries for both presets and launch modes, or fail closed", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-lt-sandbox-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const worktree = path.join(root, "worktree");
  const extra = path.join(root, "extra");
  const other = path.join(root, "other");
  const runDir = path.join(worktree, "control");
  for (const dir of [worktree, extra, other, runDir]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(worktree, ".env"), "secret fixture");
  fs.writeFileSync(path.join(worktree, ".env.example"), "public fixture");
  fs.mkdirSync(path.join(extra, "nested"));
  fs.writeFileSync(path.join(extra, "nested", ".env.local"), "secret fixture");
  fs.writeFileSync(path.join(extra, "nested", "custom-secret.txt"), "secret fixture");
  fs.symlinkSync(".env", path.join(worktree, "alias"));
  fs.writeFileSync(path.join(runDir, "receipt"), "unchanged");
  fs.symlinkSync(other, path.join(worktree, "outside-link"));

  const canUseSandbox = await new Promise<boolean>((resolve) => {
    const child = spawn("bwrap", ["--unshare-all", "--unshare-user", "--disable-userns", "--ro-bind", "/", "/", "--", "/bin/true"], {
      stdio: "ignore",
    });
    child.once("error", () => resolve(false));
    child.once("exit", (status) => resolve(status === 0));
  });

  for (const preset of ["workspace", "full-auto"] as const) {
    const access = {
      preset, writableRoots: [worktree, extra], controlDirectory: runDir,
      deniedPaths: [path.join(extra, "nested", "custom-secret.txt")],
    };
    await t.test(`${preset} mount plan`, async (sub) => {
      try {
        const { args } = await buildWorkflowLongTaskSandbox(access, worktree);
        assert.equal(args.includes("--share-net"), preset === "full-auto");
        for (const protectedFile of [
          path.join(worktree, ".env"), path.join(extra, "nested", ".env.local"), ...access.deniedPaths,
        ]) {
          assert.ok(args.some((arg, i) => arg === "--ro-bind" && args[i + 1] === "/dev/null" && args[i + 2] === protectedFile));
        }
        assert.equal(args.includes(path.join(worktree, ".env.example")), false);
        assert.equal(args.includes(other), false);
      } catch (error) {
        if (error instanceof WorkflowLongTaskSandboxError && /需要 Linux bubblewrap/.test(error.message)) {
          return sub.skip(error.message);
        }
        throw error;
      }
    });
    for (const forceDetached of [true, false]) {
      const mode = forceDetached ? "detached" : "systemd";
      await t.test(`${preset} ${mode}`, async (sub) => {
        if (!forceDetached && !(await detectSystemdUser())) return sub.skip("systemd user bus unavailable");
        const label = `${preset}-${mode}`;
        const outside = path.join(other, label);
        const command = [
          `set -e; printf ok > ${label}; printf ok > '${extra}/${label}';`,
          `if (printf bad > '${outside}') || (printf bad > outside-link/${label}); then exit 1; fi;`,
          "name=env; test ! -s .$name; test ! -s alias; test -s .env.example;",
          `base='${extra}/nested'; test ! -s "$base/.$name.local"; test ! -s "$base/custom-secret.txt";`,
          "if (printf bad > .$name) || (printf bad > control/receipt); then exit 1; fi;",
        ].join(" ");
        let record;
        try {
          record = await launchWorkflowLongTask({
            runId: "wf_sandbox", stage: "backend", taskId: label, command, cwd: worktree, runDir, forceDetached, access,
          });
        } catch (error) {
          assert.ok(error instanceof WorkflowLongTaskSandboxError);
          assert.equal(canUseSandbox, false, error.message);
          const taskMeta = path.join(runDir, "longtasks", `${label}.meta.json`);
          for (const file of [taskMeta, outside, path.join(worktree, label), path.join(extra, label)]) {
            assert.equal(fs.existsSync(file), false);
          }
          return sub.skip(`Kernel sandbox denied startup; failure checks passed: ${error.message}`);
        }
        for (let i = 0; i < 40 && record.status === "running"; i++) {
          await delay(50);
          record = await probeWorkflowLongTask(record);
        }
        assert.equal(record.launchMode, forceDetached ? "detached" : "systemd-user");
        assert.equal(record.exitCode, 0, fs.readFileSync(record.logPath, "utf8"));
        assert.equal(fs.readFileSync(path.join(worktree, label), "utf8"), "ok");
        assert.equal(fs.readFileSync(path.join(extra, label), "utf8"), "ok");
        assert.equal(fs.existsSync(outside), false);
        assert.equal(fs.readFileSync(path.join(worktree, ".env"), "utf8"), "secret fixture");
        assert.equal(fs.readFileSync(path.join(runDir, "receipt"), "utf8"), "unchanged");
      });
    }
  }
});
