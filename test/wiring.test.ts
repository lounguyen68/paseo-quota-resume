import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PluginHookContext, PluginHookEvents, PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server.ts";
import { openStore } from "../server/store.ts";
import { scheduledResumes, type Schedule } from "../shared/schedule.ts";

type After = PluginHookEvents["agent.turn.after"];
type Before = PluginHookEvents["agent.turn.before"];
const reason = "[System Error] Rate limit exceeded. Please try again later.";

test("a resumed turn reconciles sent state without a provider message ID", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "quota-resume-hooks-"));
  const originalHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (originalHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  const file = join(home, "plugin-data", "paseo-quota-resume", "state.json");
  const initial = openStore(file, assert.fail);
  for (const [agentId, attempts] of [["retry", 0], ["cap", 2], ["success", 0]] as const) {
    initial.put({
      agentId, provider: "opencode", resetAt: new Date().toISOString(),
      source: "backoff", reason, attempts, phase: "sent",
    });
  }

  let before!: (event: Before) => Promise<void>;
  let after!: (event: After, context: PluginHookContext) => Promise<void>;
  const updates: Schedule[] = [];
  let unsubscribe!: () => void;
  const server = {
    handle(contract: unknown, handler: (input: object, context: { push(entries: Schedule): Promise<void> }) => () => void) {
      assert.equal(contract, scheduledResumes);
      unsubscribe = handler({}, { async push(entries) { updates.push(entries); } });
    },
    registerSettings: () => ({
      read: async () => ({
        status: "ready",
        values: { includeSubagents: false, maxWaitHours: 24, resumePrompt: "Continue." },
      }),
    }),
    addHook(name: string, handler: never) {
      if (name === "agent.turn.before") before = handler;
      if (name === "agent.turn.after") after = handler;
      return () => {};
    },
  } as unknown as PluginServerContext;

  const cleanup = contribute(server);
  try {
    assert.deepEqual(updates, [[]], "sent entries are hidden on startup");
    const context = {
      paseo: { agents: { ref: () => ({ timeline: { refetch: async () => ({ entries: [] }) } }) } },
    } as unknown as PluginHookContext;
    for (const id of ["retry", "cap", "success"]) {
      const agent: After["agent"] = {
        id, provider: "opencode", parentAgentId: null, workspaceId: null,
        cwd: home, title: null, background: false, metadata: {},
      };
      await before({ agent, turnId: null });
      assert.equal(openStore(file, assert.fail).get(id)?.phase, "sent");
      const outcome: After["outcome"] = id === "success"
        ? { kind: "completed" }
        : { kind: "failed", error: { message: reason } };
      await after({ agent, turnId: null, outcome }, context);
    }
    const saved = openStore(file, assert.fail);
    assert.equal(saved.get("cap")?.phase, "exhausted");
    const entries = saved.entries().filter((entry) => entry.phase === "scheduled");
    assert.equal(entries.length, 1);
    assert.equal(entries[0].agentId, "retry");
    assert.equal(entries[0].phase, "scheduled");
    assert.equal(entries[0].attempts, 1);
    assert.deepEqual(updates.at(-1), [{ agentId: "retry", resetAt: entries[0].resetAt }]);
    await before({ agent: {
      id: "retry", provider: "opencode", parentAgentId: null, workspaceId: null,
      cwd: home, title: null, background: false, metadata: {},
    }, turnId: null });
    assert.deepEqual(updates.at(-1), [], "a manual turn clears the badge");
  } finally {
    unsubscribe();
    await cleanup();
  }
});
