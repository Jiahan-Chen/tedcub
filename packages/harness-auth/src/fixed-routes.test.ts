import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { HarnessAuthManager } from "./manager.js";
import { normalizeWorkspaceGovernance, validateFixedRoutesDag } from "./policy.js";

test("validateFixedRoutesDag accepts empty/legacy inputs, trims & deduplicates valid DAG edges", () => {
  assert.deepEqual(validateFixedRoutesDag(undefined), { ok: true, routes: [] });
  assert.deepEqual(validateFixedRoutesDag(null), { ok: true, routes: [] });
  assert.deepEqual(validateFixedRoutesDag([]), { ok: true, routes: [] });

  const res = validateFixedRoutesDag([
    { fromRoomId: " room_a ", toRoomId: "room_b " },
    { fromRoomId: "room_a", toRoomId: "room_b" }, // duplicate edge collapsed
    { fromRoomId: "room_a", toRoomId: "room_c" },
    { fromRoomId: "room_b", toRoomId: "room_d" },
    { fromRoomId: "room_c", toRoomId: "room_d" }, // diamond DAG (valid)
  ]);
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.deepEqual(res.routes, [
      { fromRoomId: "room_a", toRoomId: "room_b" },
      { fromRoomId: "room_a", toRoomId: "room_c" },
      { fromRoomId: "room_b", toRoomId: "room_d" },
      { fromRoomId: "room_c", toRoomId: "room_d" },
    ]);
  }
});

test("validateFixedRoutesDag normalizes the all-user source and rejects it as a destination", () => {
  assert.deepEqual(validateFixedRoutesDag([{ fromRoomId: " *:user ", toRoomId: "room_pm" }]), {
    ok: true,
    routes: [{ fromRoomId: "*:user", toRoomId: "room_pm" }],
  });
  for (const fromRoomId of ["room_pm", "*:user"]) {
    const result = validateFixedRoutesDag([{ fromRoomId, toRoomId: " *:user " }]);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /toRoomId.*\*:user/);
  }
});

test("validateFixedRoutesDag rejects malformed entries, empty IDs, self-loops, 2-cycles, and multi-hop cycles", () => {
  assert.equal(validateFixedRoutesDag("not-an-array").ok, false);
  assert.equal(validateFixedRoutesDag([null]).ok, false);
  assert.equal(validateFixedRoutesDag([{ fromRoomId: "", toRoomId: "room_b" }]).ok, false);
  assert.equal(validateFixedRoutesDag([{ fromRoomId: "room_a", toRoomId: "   " }]).ok, false);

  const selfLoop = validateFixedRoutesDag([{ fromRoomId: "room_a", toRoomId: "room_a" }]);
  assert.equal(selfLoop.ok, false);
  if (!selfLoop.ok) assert.match(selfLoop.error, /自环/);

  const twoCycle = validateFixedRoutesDag([
    { fromRoomId: "room_a", toRoomId: "room_b" },
    { fromRoomId: "room_b", toRoomId: "room_a" },
  ]);
  assert.equal(twoCycle.ok, false);
  if (!twoCycle.ok) assert.match(twoCycle.error, /DAG/);

  const multiHopCycle = validateFixedRoutesDag([
    { fromRoomId: "room_x", toRoomId: "room_a" },
    { fromRoomId: "room_a", toRoomId: "room_b" },
    { fromRoomId: "room_b", toRoomId: "room_c" },
    { fromRoomId: "room_c", toRoomId: "room_a" },
  ]);
  assert.equal(multiHopCycle.ok, false);
  if (!multiHopCycle.ok) assert.match(multiHopCycle.error, /room_a -> room_b -> room_c -> room_a/);
});

test("normalizeWorkspaceGovernance stays backward-compatible and throws on cyclic fixedRoutes", () => {
  const legacy = normalizeWorkspaceGovernance(undefined);
  assert.deepEqual(legacy.fixedRoutes, []);

  assert.throws(
    () =>
      normalizeWorkspaceGovernance({
        fixedRoutes: [
          { fromRoomId: "room_1", toRoomId: "room_2" },
          { fromRoomId: "room_2", toRoomId: "room_1" },
        ],
      }),
    /DAG/,
  );
});

test("HarnessAuthManager persists valid fixedRoutes, rejects invalid updates without corrupting state, and safely falls back on load", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-auth-dag-"));
  try {
    const manager = new HarnessAuthManager({ dataDir: tmpDir });
    assert.deepEqual(manager.getPolicy().governance?.fixedRoutes, []);

    const validRoutes = [{ fromRoomId: "*:user", toRoomId: "room_pm" }, { fromRoomId: "room_pm", toRoomId: "room_dev" }];
    const updated = manager.updatePolicy({
      governance: {
        dispatchDailyBudget: 30,
        defaultManagerMode: "allow",
        createdEmployeeDefaultPreset: "inherit",
        fixedRoutes: validRoutes,
      },
    });
    assert.deepEqual(updated.governance?.fixedRoutes, validRoutes);

    // Cyclic update must throw and leave prior valid policy intact in memory and on disk.
    assert.throws(
      () =>
        manager.updatePolicy({
          governance: {
            dispatchDailyBudget: 30,
            defaultManagerMode: "allow",
            createdEmployeeDefaultPreset: "inherit",
            fixedRoutes: [
              { fromRoomId: "room_pm", toRoomId: "room_dev" },
              { fromRoomId: "room_dev", toRoomId: "room_pm" },
            ],
          },
        }),
      /DAG/,
    );
    assert.deepEqual(manager.getPolicy().governance?.fixedRoutes, validRoutes);

    // Reloading clean file preserves valid fixedRoutes.
    const reloaded = new HarnessAuthManager({ dataDir: tmpDir });
    assert.deepEqual(reloaded.getPolicy().governance?.fixedRoutes, validRoutes);

    // Corrupted cyclic permissions.json on disk safely falls back to [] instead of crashing startup.
    const policyPath = path.join(tmpDir, "permissions.json");
    const diskJson = JSON.parse(fs.readFileSync(policyPath, "utf-8"));
    diskJson.governance.fixedRoutes = [
      { fromRoomId: "room_a", toRoomId: "room_b" },
      { fromRoomId: "room_b", toRoomId: "room_a" },
    ];
    fs.writeFileSync(policyPath, JSON.stringify(diskJson, null, 2), "utf-8");

    const safeReload = new HarnessAuthManager({ dataDir: tmpDir });
    assert.deepEqual(safeReload.getPolicy().governance?.fixedRoutes, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
