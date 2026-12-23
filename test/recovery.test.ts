import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import type { createHostClient } from "@getpaseo/client/node";
import { startRecovery } from "../server/recovery.ts";
import { startScheduler } from "../server/scheduler.ts";
import { openStore } from "../server/store.ts";

test("restore missed stops and catch late errors without racing hooks or replaying saved entries", async (t) => {
  const now = Date.parse("2026-12-23T17:55:00Z");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const dir = mkdtempSync(join(tmpdir(), "quota-recovery-"));
  const store = openStore(join(dir, "state.json"), assert.fail);
  const scheduler = startScheduler({ store, send: assert.fail, fetchAgent: assert.fail, log: assert.fail });
  const inspections = new Map<string, object>();
  const agents = ["missed", "late", "active", "manual", "race", "child", "sent", "exhausted"].map((id) => ({
    id, workspaceId: id === "missed" ? "A" : "B", updatedAt: new Date(now).toISOString(), provider: "claude", status: "idle",
    labels: id === "child" ? { "paseo.parent-agent-id": "parent" } : {},
  }));
  for (const phase of ["sent", "exhausted"] as const) {
    store.put({ agentId: phase, provider: "claude", phase, source: "message", attempts: 2,
      reason: "previous stop", resetAt: new Date(now).toISOString() });
  }
  const reads: string[] = [];
  const client = {
    async fetchAgents({ page }: { page: { cursor?: string } }) {
      const group = page.cursor ? agents.slice(1) : agents.slice(0, 1);
      return { entries: group.map((agent) => ({ agent })), pageInfo: { nextCursor: page.cursor ? null : "p2" } };
    },
    async fetchAgentTimeline(id: string) {
      reads.push(id);
      if (id === "race") inspections.delete(id);
      const agent = agents.find((a) => a.id === id)!;
      const text = id === "late" && Date.now() === now ? "Done" : "You've hit your 5-hour limit · resets 3am (Asia/Saigon)";
      return {
        agent: { ...agent, activeTurn: id === "active", lastUserMessageAt: id === "manual" ? agent.updatedAt : null },
        entries: [{ timestamp: "2026-12-23T16:01:20Z", item: { type: "assistant_message", text } }],
      };
    },
  };
  const stop = startRecovery({
    localClient: async () => client as unknown as ReturnType<typeof createHostClient>,
    readSettings: async () => ({ includeSubagents: false, maxWaitHours: 24 }),
    store, scheduler, inspections, log: () => {},
  });
  t.after(() => { stop(); scheduler.stop(); rmSync(dir, { recursive: true, force: true }); });
  await setImmediate();
  assert.deepEqual(reads, ["missed", "late", "active", "manual", "race"]);
  assert.equal(store.get("missed")?.resetAt, "2026-12-23T20:01:30.000Z");
  assert.equal(store.entries().length, 3);
  await scheduler.setWorkspaceEnabled("A", false);
  assert.equal(store.get("missed"), undefined);
  agents[1].updatedAt = new Date(now + 10_000).toISOString();
  reads.length = 0;
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.equal(store.get("late")?.phase, "scheduled");
  assert.deepEqual(reads, ["late", "active", "race"]);
  await scheduler.setWorkspaceEnabled("A", true);
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.equal(store.get("missed"), undefined, "re-enabling must not restore a canceled stop");
  stop();
  reads.length = 0;
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.deepEqual(reads, []);
});
