import { randomUUID } from "node:crypto";
import type { PaseoAgent } from "@getpaseo/client";
import type { openOutbox } from "./outbox.ts";
import type { PendingResume, openStore } from "./store.ts";

const maxTimerDelay = 2 ** 31 - 1;
const spacing = 30_000;
const maxAttempts = 3;

type Agent = Pick<PaseoAgent, "provider" | "status" | "archivedAt" | "activeTurn" | "nextTurnPending" | "workspaceId">;
type SchedulerOptions = {
  store: ReturnType<typeof openStore>;
  fetchAgent: (id: string) => Promise<Agent | null>;
  outbox?: ReturnType<typeof openOutbox>;
  send: (id: string, workspaceId?: string | null, prompt?: string) => Promise<boolean>;
  log: (message: string) => void;
};

export function startScheduler({ store, outbox, fetchAgent, send, log }: SchedulerOptions) {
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
        || agent.nextTurnPending || agent.provider !== entry.provider || !store.enabled(agent.workspaceId ?? entry.workspaceId)) {
        cancel(entry.agentId);
        return;
      }
      if (Date.now() < nextSendAt) {
        arm(entry, nextSendAt);
        return;
      }
      // Persist the claim before sending so a restart cannot replay the prompt.
      const sent: PendingResume = { ...entry, phase: "sent" };
      const batch = outbox?.claim(entry);
      let delivered = false;
      try {
        store.put(sent);
        nextSendAt = Date.now() + spacing;
        delivered = await send(entry.agentId, agent.workspaceId ?? entry.workspaceId, batch?.prompt).catch((error: unknown) => {
          log(`Resume send failed for ${entry.agentId}: ${String(error)}`);
          return false;
        });
      } finally {
        batch?.finish(delivered);
      }
      if (!delivered && isPending(sent)) cancel(entry.agentId);
    } catch (error) {
      log(`Resume failed for ${entry.agentId}: ${String(error)}`);
      if (isPending(entry)) arm(entry, Date.now() + 60_000);
    }
  }

  for (const entry of store.entries()) {
    if (entry.phase !== "scheduled") continue;
    if (store.enabled(entry.workspaceId)) arm(entry);
    else cancel(entry.agentId);
  }

  return {
    async setWorkspaceEnabled(workspaceId: string, enabled: boolean) {
      // Schedules written before workspace controls have only an agent ID.
      const legacy = new Set<PendingResume>();
      if (!enabled) {
        for (const entry of store.entries()) {
          if (entry.phase !== "scheduled" || entry.workspaceId) continue;
          const agent = await fetchAgent(entry.agentId);
          if (agent?.workspaceId === workspaceId) legacy.add(entry);
        }
      }
      if (stopped) return;
      store.setEnabled(workspaceId, enabled);
      if (!enabled) {
        for (const entry of store.entries()) {
          if (entry.phase === "scheduled" && (entry.workspaceId === workspaceId || legacy.has(entry))) {
            cancel(entry.agentId);
          }
        }
      }
    },
    schedule(resume: Omit<PendingResume, "phase">, maxWaitHours: number) {
      if (stopped || !store.enabled(resume.workspaceId)) return;
      const entry: PendingResume = { ...resume, queueId: randomUUID(), phase: "scheduled" };
      if (entry.attempts >= maxAttempts) {
        // Recovery must not turn this same stop into a fresh retry after restart.
        clear(entry.agentId);
        store.put({ ...entry, phase: "exhausted" });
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
    cancelScheduled(id: string) {
      if (store.get(id)?.phase !== "sent") cancel(id);
    },
    stop() {
      stopped = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}
