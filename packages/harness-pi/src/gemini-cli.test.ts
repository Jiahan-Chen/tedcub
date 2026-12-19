import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  discoverAgyModels, discoverAgyModelsWithStatus, getAgyCliModels, getDiscoveredAgyModels,
  parseAgyModelsOutput, parseAgyModelsTsv,
} from "./gemini-cli.js";

test("agy models TSV accepts new model IDs and preserves safe official names", () => {
  const longestId = "a".repeat(128);
  const stdout = [
    "\x1b[2K⠋ Fetching available models…",
    "",
    "\x1b[32mgemini-helium-high\x1b[0m\tGemini Helium (High)",
    "deepseek-r2-high\tDeepSeek R2 (High)",
    "my-new-codename-medium  Codename X (Medium)",
    "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
    "future_vendor/model:v2.0\t模型 2.0",
    "my-new-codename-medium\tDuplicate",
    "logging-without-columns",
    "extra-columns\tOne\tTwo",
    "\tMissing ID",
    "invalid id\tSpace in ID",
    "invalid\u0000id\tControl in ID",
    "./-:\tNo alphanumerics",
    `${longestId}a\tToo long`,
    `${longestId}\tAccepted length`,
    "unsafe-label\t<script>",
    "secret-label\tBearer fixture",
    "bidi-label\tHidden\u202E characters",
  ].join("\r\n");
  const expected = [
    { id: "gemini-helium-high", displayName: "Gemini Helium (High)" },
    { id: "deepseek-r2-high", displayName: "DeepSeek R2 (High)" },
    { id: "my-new-codename-medium", displayName: "Codename X (Medium)" },
    { id: "gemini-pro-orchestrator-neon", displayName: "Orchestrator (Neon)" },
    { id: "future_vendor/model:v2.0", displayName: "模型 2.0" },
    { id: longestId, displayName: "Accepted length" },
    { id: "unsafe-label" },
    { id: "secret-label" },
    { id: "bidi-label" },
  ];
  assert.deepEqual(parseAgyModelsTsv(stdout), expected);
  assert.deepEqual(parseAgyModelsOutput(stdout), expected.map(({ id }) => id));
  assert.deepEqual(parseAgyModelsTsv(""), []);
});

test("agy discovery recovers from cold failure, refreshes its snapshot and tolerates write failure", {
  skip: process.platform === "win32",
}, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "tedcub-agy-test-"));
  const bin = join(home, "fake-agy");
  const file = join(home, ".tedcub", "cache", "agy-models-snapshot.json");
  const cacheDir = dirname(file);
  const env = { HOME: process.env.HOME, AGY_CLI_BIN: process.env.AGY_CLI_BIN };
  t.after(() => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  process.env.AGY_CLI_BIN = bin;
  mkdirSync(cacheDir, { recursive: true });
  const writeAgy = (script: string) => writeFileSync(bin, `#!/bin/sh\n${script}\n`, { mode: 0o700 });

  writeAgy("exit 1");
  assert.deepEqual(await discoverAgyModels(), []);
  writeFileSync(file, "{invalid JSON}");
  assert.deepEqual(await discoverAgyModels(), []);
  const updatedAt = "2026-12-19T04:23:00.000Z";
  writeFileSync(file, JSON.stringify({ updatedAt, models: [{ id: "ends-with-newline\n" }] }));
  assert.deepEqual(await discoverAgyModels(), []);

  const snapshot = JSON.stringify({ updatedAt, models: [{ id: "snapshot-model", displayName: "Snapshot" }] });
  writeFileSync(file, snapshot);
  writeAgy("exec sleep 5");
  const fallback = await discoverAgyModelsWithStatus({ timeoutMs: 50 });
  assert.deepEqual(fallback, { models: [{ id: "snapshot-model", displayName: "Snapshot" }], stale: true });
  assert.equal(readFileSync(file, "utf8"), snapshot);
  assert.deepEqual(getDiscoveredAgyModels(), ["snapshot-model"]);
  assert.deepEqual(getAgyCliModels(), ["snapshot-model"]);

  writeAgy("printf 'new-model-high\\tNew Model (High)\\n'; printf 'other-model\\tNot stdout\\n' >&2");
  const live = await discoverAgyModels();
  assert.deepEqual(live, [{ id: "new-model-high", displayName: "New Model (High)" }]);
  const saved = readFileSync(file, "utf8");
  assert.deepEqual(JSON.parse(saved).models, live);
  assert.notEqual(JSON.parse(saved).updatedAt, updatedAt);

  writeAgy("printf 'next-model\\tNext Model\\n'");
  assert.deepEqual(await discoverAgyModels(), live);
  assert.equal(readFileSync(file, "utf8"), saved);
  const next = await discoverAgyModels({ force: true });
  assert.deepEqual(next, [{ id: "next-model", displayName: "Next Model" }]);
  const nextSnapshot = readFileSync(file, "utf8");
  assert.deepEqual(JSON.parse(nextSnapshot).models, next);
  writeAgy("printf 'single-column-noise\\n'");
  assert.deepEqual(await discoverAgyModelsWithStatus({ force: true }), { models: next, stale: true });
  assert.equal(readFileSync(file, "utf8"), nextSnapshot);

  rmSync(file);
  mkdirSync(file);
  writeAgy("printf 'write-failure\\tStill Live\\n'");
  assert.deepEqual(await discoverAgyModelsWithStatus({ force: true }), {
    models: [{ id: "write-failure", displayName: "Still Live" }], stale: false,
  });
  assert.deepEqual(readdirSync(cacheDir), ["agy-models-snapshot.json"]);
});
