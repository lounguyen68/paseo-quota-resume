import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { PaseoAgentTimelineHandle, PaseoAgentTimelineRefetchOptions } from "@getpaseo/client";
import { z } from "zod";
import type { OutboxState } from "../shared/schedule.ts";
import { save, type openStore, type PendingResume } from "./store.ts";

const messages = z.array(z.object({
  id: z.string(), agentId: z.string(), queueId: z.string(), text: z.string(), lastSent: z.boolean().optional(),
}));

export async function lastSentText(timeline: Pick<PaseoAgentTimelineHandle, "refetch">) {
  let cursor: PaseoAgentTimelineRefetchOptions["cursor"];
  for (;;) {
    const page = await timeline.refetch({ direction: cursor ? "before" : "tail", cursor, limit: 50 });
    if (page.error || page.staleCursor) throw new Error("Could not read the latest message. Try again.");
    const item = page.entries.findLast(({ item }) => item.type === "user_message")?.item;
    if (item?.type === "user_message") {
      if (item.images?.length || !item.text.trim()) {
        throw new Error("Only text messages can be queued. Type a draft to send instead.");
      }
      return item.text;
    }
    const next = page.startCursor;
    if (!page.hasOlder || !next || (cursor && next.seq >= cursor.seq)) break;
    cursor = next;
  }
  throw new Error("No sent message found in this chat.");
}

// Older schedules have no queue ID. New schedules always get a fresh ID, even
// when a canceled stop and a new one have the same reset time.
function key(entry: PendingResume) {
  return entry.queueId ?? entry.resetAt;
}

export function openOutbox(file: string, store: ReturnType<typeof openStore>) {
  let items: z.infer<typeof messages> = [];
  try {
    items = messages.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const sending = new Set<string>();
  const listeners = new Set<() => void>();
  function write(next: typeof items) {
    save(file, next);
    items = next;
    for (const listener of listeners) listener();
  }
  function current(agentId: string) {
    const entry = store.get(agentId);
    return entry?.phase === "scheduled" && store.enabled(entry.workspaceId) ? key(entry) : null;
  }
  return {
    read(agentId: string): OutboxState {
      const queueId = current(agentId);
      return {
        queueId,
        messages: items.filter((m) => m.agentId === agentId && !sending.has(m.id))
          .map((m) => ({ id: m.id, text: m.text, pending: m.queueId === queueId, ...(m.lastSent && { lastSent: true }) })),
      };
    },
    subscribe(listener: () => void) {
      const stop = store.subscribe(listener);
      listeners.add(listener);
      return () => { stop(); listeners.delete(listener); };
    },
    enqueue(agentId: string, queueId: string, text: string, lastSent = false) {
      if (current(agentId) !== queueId) throw new Error("The schedule changed. Your message was not queued.");
      if (lastSent) {
        const existing = items.find((m) => m.agentId === agentId && m.queueId === queueId && m.lastSent);
        if (existing) return existing.id;
      }
      const id = randomUUID();
      write([...items, { agentId, queueId, text, id, lastSent }]);
      return id;
    },
    take(agentId: string, id: string) {
      const item = items.find((m) => m.id === id && m.agentId === agentId);
      if (!item || sending.has(id)) throw new Error("This message is no longer in the queue.");
      write(items.filter((m) => m !== item));
      return item.text;
    },
    claim(entry: PendingResume) {
      const batch = items.filter((m) => m.agentId === entry.agentId && m.queueId === key(entry));
      for (const item of batch) sending.add(item.id);
      return {
        prompt: batch.length ? batch.map((item) => item.text).join("\n\n") : undefined,
        finish(delivered: boolean) {
          if (!batch.length) return;
          for (const item of batch) sending.delete(item.id);
          if (delivered) write(items.filter((m) => !batch.includes(m)));
          else for (const listener of listeners) listener();
        },
      };
    },
  };
}
