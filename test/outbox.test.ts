import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { lastSentText, openOutbox } from "../server/outbox.ts";
import { startScheduler } from "../server/scheduler.ts";
import { openStore } from "../server/store.ts";

const now = Date.parse("2026-12-24T15:00:00Z");
const resume = {
  agentId: "a", workspaceId: "w", provider: "claude", attempts: 0,
  reason: "limit", source: "message" as const, resetAt: new Date(now + 1_000).toISOString(),
};

function fixture(t: TestContext, delivered = true) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const dir = mkdtempSync(join(tmpdir(), "quota-outbox-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sent: Array<string | undefined> = [];
  return function start() {
    const store = openStore(join(dir, "state.json"), assert.fail);
    const outbox = openOutbox(join(dir, "outbox.json"), store);
    const scheduler = startScheduler({
      store, outbox, log: assert.fail,
      fetchAgent: async () => ({ provider: "claude", workspaceId: "w", status: "idle", archivedAt: null }),
      send: async (_, __, prompt) => { sent.push(prompt); return delivered; },
    });
    t.after(scheduler.stop);
    return { store, outbox, scheduler, sent };
  };
}

function timeline(...pages: unknown[][]) {
  return {
    async refetch(options: { direction: string }) {
      const entries = pages.shift()!.map((item) => ({ item }));
      return { entries, hasOlder: pages.length > 0, startCursor: { seq: pages.length, epoch: "test" } };
    },
  } as unknown as Parameters<typeof lastSentText>[0];
}

test("the chat clock queues the latest sent text once even across pages and clients", async (t) => {
  const { outbox, scheduler, sent } = fixture(t)();
  scheduler.schedule(resume, 24);
  const queue = outbox.read("a").queueId!;
  const text = await lastSentText(timeline(
    [{ type: "tool_call" }, { type: "assistant_message", text: "Quota limit" }],
    [{ type: "user_message", text: "older" }, { type: "user_message", text: "latest" }],
  ));
  assert.equal(text, "latest");
  const id = outbox.enqueue("a", queue, text, true);
  assert.equal(outbox.enqueue("a", queue, text, true), id);
  assert.deepEqual(outbox.read("a").messages, [{ id, text, pending: true, lastSent: true }]);
  assert.equal(outbox.take("a", id), text);
  assert.notEqual(outbox.enqueue("a", queue, text, true), id);
  t.mock.timers.tick(1_000);
  await setImmediate();
  assert.deepEqual(sent, ["latest"]);
});

test("never resend an older prompt when the latest message is empty or includes images", async () => {
  for (const message of [{ text: " " }, { text: "caption", images: [{}] }]) {
    await assert.rejects(lastSentText(timeline([
      { type: "user_message", text: "older" }, { type: "user_message", ...message },
    ])), /Only text/);
  }
  await assert.rejects(lastSentText(timeline([{ type: "assistant_message", text: "No prompt" }])), /No sent message/);
});

test("deliver only selected text once, in order, after restart", async (t) => {
  const start = fixture(t);
  const { scheduler, outbox, sent } = start();
  scheduler.schedule(resume, 24);
  const queue = outbox.read("a").queueId!;
  outbox.enqueue("a", queue, "first\nline");
  const removed = outbox.enqueue("a", queue, "edit me");
  outbox.enqueue("a", queue, "second");
  assert.deepEqual(outbox.read("b").messages, []);
  assert.throws(() => outbox.take("b", removed));
  assert.equal(outbox.take("a", removed), "edit me");
  scheduler.stop();
  const restored = start();
  assert.equal(restored.outbox.read("a").messages.length, 2);
  t.mock.timers.tick(999);
  await setImmediate();
  assert.deepEqual(sent, []);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(sent, ["first\nline\n\nsecond"]);
  assert.deepEqual(restored.outbox.read("a").messages, []);
  assert.throws(() => restored.outbox.enqueue("a", queue, "too late"));
  restored.scheduler.stop();
  const reloaded = start();
  assert.deepEqual(reloaded.outbox.read("a").messages, []);
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.equal(sent.length, 1);
});

test("workspace cancellation holds drafts, even if the next stop has the same reset time", async (t) => {
  const { scheduler, outbox, sent } = fixture(t)();
  scheduler.schedule(resume, 24);
  const queue = outbox.read("a").queueId!;
  const id = outbox.enqueue("a", queue, "old");
  await scheduler.setWorkspaceEnabled("w", false);
  assert.equal(outbox.read("a").queueId, null);
  assert.equal(outbox.read("a").messages[0].pending, false);
  await scheduler.setWorkspaceEnabled("w", true);
  scheduler.schedule(resume, 24);
  assert.throws(() => outbox.enqueue("a", queue, "stale"));
  t.mock.timers.tick(1_000);
  await setImmediate();
  assert.deepEqual(sent, [undefined], "use the normal resume prompt");
  assert.equal(outbox.take("a", id), "old");
});

test("legacy schedules accept messages and failed delivery leaves a recoverable draft", async (t) => {
  const start = fixture(t, false);
  const first = start();
  first.store.put({ ...resume, phase: "scheduled" });
  first.scheduler.stop();
  const { outbox, sent } = start();
  const id = outbox.enqueue("a", outbox.read("a").queueId!, "retry later");
  t.mock.timers.tick(1_000);
  await setImmediate();
  assert.deepEqual(sent, ["retry later"]);
  assert.deepEqual(outbox.read("a").messages, [{ id, text: "retry later", pending: false }]);
});
