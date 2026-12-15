import { createHash } from "node:crypto";
import type { PaseoAgent } from "@getpaseo/client";
import type { PendingResume, openStore } from "./store.ts";

const maxTimerDelay = 2 ** 31 - 1;
const spacing = 30_000;
const maxAttempts = 3;

type Agent = Pick<PaseoAgent, "provider" | "status" | "archivedAt" | "activeTurn" | "nextTurnPending">;
type SchedulerOptions = {
  store: ReturnType<typeof openStore>;
  fetchAgent: (id: string) => Promise<Agent | null>;
  send: (id: string, messageId: string) => Promise<void>;
  log: (message: string) => void;
};

function resumeMessageId(entry: PendingResume) {
  const hash = createHash("sha256").update(JSON.stringify([entry.agentId, entry.resetAt])).digest("hex");
  return `paseo-quota-resume:${entry.attempts + 1}:${hash}`;
}

export function resumeAttempts(messageId: string | undefined) {
  return Number(/^paseo-quota-resume:([1-3]):[a-f0-9]{64}$/.exec(messageId ?? "")?.[1] ?? 0);
}

export function startScheduler({ store, fetchAgent, send, log }: SchedulerOptions) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let stopped = false;
  let nextSendAt = -Infinity;

  function clear(id: string) {
    clearTimeout(timers.get(id));
    timers.delete(id);
  }

  function cancel(id: string) {
    store.remove(id);
    clear(id);
  }

  function arm(entry: PendingResume, due = Date.parse(entry.resetAt)) {
    clear(entry.agentId);
    const delay = Math.max(0, Math.min(maxTimerDelay, due - Date.now()));
    timers.set(entry.agentId, setTimeout(() => {
      timers.delete(entry.agentId);
      if (Date.now() < due) arm(entry, due);
      else void fire(entry);
    }, delay));
  }

  function isPending(entry: PendingResume) {
    return !stopped && store.get(entry.agentId) === entry;
  }

  async function fire(entry: PendingResume) {
    if (!isPending(entry)) return;
    if (Date.now() < nextSendAt) {
      arm(entry, nextSendAt);
      return;
    }
    try {
      const agent = await fetchAgent(entry.agentId);
      if (!isPending(entry)) return;
      if (!agent || agent.archivedAt || agent.status === "running" || agent.activeTurn
        || agent.nextTurnPending || agent.provider !== entry.provider) {
        cancel(entry.agentId);
        return;
      }
      if (Date.now() < nextSendAt) {
        arm(entry, nextSendAt);
        return;
      }
      // Consume the entry first so a crash after sending cannot replay the prompt.
      cancel(entry.agentId);
      nextSendAt = Date.now() + spacing;
      await send(entry.agentId, resumeMessageId(entry));
    } catch (error) {
      log(`Resume failed for ${entry.agentId}: ${String(error)}`);
      if (isPending(entry)) arm(entry, Date.now() + 60_000);
    }
  }

  for (const entry of store.entries()) arm(entry);

  return {
    schedule(entry: PendingResume, maxWaitHours: number) {
      if (stopped) return;
      if (entry.attempts >= maxAttempts) {
        cancel(entry.agentId);
        log(`Skipped ${entry.agentId}. All ${maxAttempts} resume attempts hit a usage limit.`);
        return;
      }
      if (Date.parse(entry.resetAt) - Date.now() > maxWaitHours * 3_600_000) {
        cancel(entry.agentId);
        log(`Skipped ${entry.agentId}. The ${entry.source} reset at ${entry.resetAt} exceeds the ${maxWaitHours}-hour wait limit.`);
        return;
      }
      store.put(entry);
      arm(entry);
    },
    cancel,
    stop() {
      stopped = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}
