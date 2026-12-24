import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openStore, type PendingResume } from "../server/store.ts";
import { startScheduler } from "../server/scheduler.ts";

const now = Date.parse("2026-12-14T16:00:00Z");
const message = "[System Error] Rate limit exceeded. Please try again later.";
const entry = (agentId: string, offset: number, attempts = 0): PendingResume => ({
  agentId, provider: "opencode", resetAt: new Date(now + offset).toISOString(),
  source: "backoff", reason: message, attempts, phase: "scheduled",
});

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const dir = mkdtempSync(join(tmpdir(), "quota-resume-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "state.json");
  const sent: string[] = [];
  const logs: string[] = [];
  const start = (archived = new Set<string>(), running = new Set<string>()) => {
    const scheduler = startScheduler({
      store: openStore(file, assert.fail),
      fetchAgent: async (id) => ({
        workspaceId: id === "other" ? "B" : "A",
        provider: "opencode", status: running.has(id) ? "running" : "idle",
        archivedAt: archived.has(id) ? new Date(now).toISOString() : null,
      }),
      send: async (id) => { sent.push(id); return true; },
      log: (message) => logs.push(message),
    });
    t.after(() => scheduler.stop());
    return scheduler;
  };
  return { file, sent, logs, start };
}

test("workspace opt-out cancels known and legacy timers, survives restart and leaves other workspaces alone", async (t) => {
  const { file, sent, start } = setup(t);
  const scheduler = start();
  scheduler.schedule(entry("legacy", 1_000), 24);
  scheduler.schedule({ ...entry("new", 1_000), workspaceId: "A" }, 24);
  scheduler.schedule({ ...entry("other", 1_000), workspaceId: "B" }, 24);
  await scheduler.setWorkspaceEnabled("A", false);
  scheduler.schedule({ ...entry("blocked", 1_000), workspaceId: "A" }, 24);
  const saved = openStore(file, assert.fail);
  assert.equal(saved.enabled("A"), false);
  assert.equal(saved.enabled("B"), true);
  assert.deepEqual(saved.entries().map(({ agentId }) => agentId), ["other"]);
  scheduler.stop();
  const restarted = start();
  t.mock.timers.tick(1_000);
  await Promise.resolve();
  assert.deepEqual(sent, ["other"]);
  await restarted.setWorkspaceEnabled("A", true);
  const restored = openStore(file, assert.fail);
  assert.equal(restored.enabled("A", now), false);
  assert.equal(restored.enabled("A", now + 2_000), true);
  restarted.schedule({ ...entry("fresh", 60_000), workspaceId: "A" }, 24);
  assert.equal(openStore(file, assert.fail).get("fresh")?.phase, "scheduled");
});

test("overwriting an agent's schedule leaves one durable resume", async (t) => {
  const { file, sent, start } = setup(t);
  const scheduler = start();
  scheduler.schedule(entry("agent", 1_000), 24);
  scheduler.schedule(entry("agent", 2_000), 24);
  const [scheduled] = openStore(file, assert.fail).entries();
  assert.ok(scheduled.queueId);
  assert.deepEqual(scheduled, { ...entry("agent", 2_000), queueId: scheduled.queueId });

  t.mock.timers.tick(1_000);
  await Promise.resolve();
  assert.deepEqual(sent, []);
  t.mock.timers.tick(1_000);
  await Promise.resolve();
  assert.deepEqual(sent, ["agent"]);
  assert.deepEqual(openStore(file, assert.fail).entries(), [{ ...scheduled, phase: "sent" }]);
  scheduler.stop();
  start();
  t.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.deepEqual(sent, ["agent"]);
});

test("restart re-arms future entries and staggers past-due entries", async (t) => {
  const { file, sent, start } = setup(t);
  const first = start();
  first.schedule(entry("overdue", 1_000), 24);
  first.schedule(entry("also-overdue", 1_000), 24);
  first.schedule(entry("future", 90_000), 24);
  first.stop();
  t.mock.timers.tick(5_000);
  start();

  t.mock.timers.tick(0);
  await Promise.resolve();
  assert.deepEqual(sent, ["overdue"]);
  t.mock.timers.tick(29_999);
  await Promise.resolve();
  assert.equal(sent.length, 1);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.equal(sent[1], "also-overdue");
  t.mock.timers.tick(55_000);
  await Promise.resolve();
  assert.equal(sent[2], "future");
  assert.deepEqual(openStore(file, assert.fail).entries().map((entry) => entry.phase), ["sent", "sent", "sent"]);
});

test("drops archived, running, and manually resumed agents", async (t) => {
  const { file, sent, start } = setup(t);
  const scheduler = start(new Set(["archived"]), new Set(["running"]));
  for (const id of ["archived", "running", "manual"]) scheduler.schedule(entry(id, 1_000), 24);
  scheduler.cancelScheduled("manual");

  t.mock.timers.tick(1_000);
  await Promise.resolve();
  assert.deepEqual(sent, []);
  assert.deepEqual(openStore(file, assert.fail).entries(), []);
});

test("skips waits beyond 24 hours and stops after the third resume hits quota", async (t) => {
  const { file, sent, logs, start } = setup(t);
  const scheduler = start();
  scheduler.schedule(entry("long-wait", 86_400_001), 24);
  scheduler.schedule(entry("agent", 1_000, 2), 24);
  t.mock.timers.tick(1_000);
  await Promise.resolve();
  assert.deepEqual(sent, ["agent"]);
  scheduler.schedule(entry("agent", 2_000, 3), 24);
  assert.match(logs[0], /exceeds the 24-hour wait limit/);
  assert.match(logs[1], /All 3 resume attempts/);
  assert.equal(openStore(file, assert.fail).get("agent")?.phase, "exhausted");
  scheduler.cancelScheduled("agent");
  assert.deepEqual(openStore(file, assert.fail).entries(), []);
});

test("chunks delays above the Node timer cap", async (t) => {
  const { sent, start } = setup(t);
  const scheduler = start();
  scheduler.schedule(entry("agent", 2 ** 31 + 1_000), 720);
  t.mock.timers.tick(2 ** 31 - 1);
  await Promise.resolve();
  assert.deepEqual(sent, []);
  t.mock.timers.tick(1_001);
  await Promise.resolve();
  assert.deepEqual(sent, ["agent"]);
});
