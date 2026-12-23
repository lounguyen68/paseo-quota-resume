import type { createHostClient } from "@getpaseo/client/node";
import { isDelegatedAgent } from "@getpaseo/protocol/agent-labels";
import { recoverQuota } from "./detect.ts";
import type { startScheduler } from "./scheduler.ts";
import type { openStore } from "./store.ts";

type Options = {
  localClient: () => Promise<ReturnType<typeof createHostClient>>;
  readSettings: () => Promise<{ includeSubagents: boolean; maxWaitHours: number }>;
  store: ReturnType<typeof openStore>;
  scheduler: ReturnType<typeof startScheduler>;
  inspections: Map<string, object>;
  log: (message: string) => void;
};

export function startRecovery({ localClient, readSettings, store, scheduler, inspections, log }: Options) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  let checked = new Map<string, string>();

  async function scan() {
    const { includeSubagents, maxWaitHours } = await readSettings();
    const client = await localClient();
    const since = Date.now() - maxWaitHours * 3_600_000;
    const next = new Map<string, string>();
    let cursor: string | undefined;
    do {
      const { entries, pageInfo } = await client.fetchAgents({
        scope: "active", includeBackground: true,
        filter: { statuses: ["idle", "error"], excludeSubagents: !includeSubagents },
        page: { limit: 100, cursor },
      });
      for (const { agent } of entries) {
        if (stopped) return;
        const { id, updatedAt } = agent;
        if (!store.enabled(agent.workspaceId) || agent.archivedAt || agent.activeTurn || agent.nextTurnPending || Date.parse(updatedAt) < since
          || (!includeSubagents && isDelegatedAgent(agent)) || store.get(id) || inspections.has(id)) continue;
        if (checked.get(id) === updatedAt) {
          next.set(id, updatedAt);
          continue;
        }

        // A turn or archive hook invalidates this read while it is in flight.
        const inspection = {};
        inspections.set(id, inspection);
        try {
          const tail = await client.fetchAgentTimeline(id, { direction: "tail", limit: 1 });
          if (stopped || inspections.get(id) !== inspection || store.get(id)) continue;
          const current = tail.agent;
          if (!current || current.archivedAt || current.activeTurn || current.nextTurnPending
            || (current.status !== "idle" && current.status !== "error")
            || current.provider !== agent.provider || tail.error) continue;
          next.set(id, updatedAt);
          const last = tail.entries.at(-1);
          if (!last || (current.lastUserMessageAt && Date.parse(current.lastUserMessageAt) > Date.parse(last.timestamp))) continue;
          const workspaceId = current.workspaceId ?? agent.workspaceId;
          if (!store.enabled(workspaceId, Date.parse(last.timestamp))) continue;
          const resume = recoverQuota(last, Date.now(), maxWaitHours);
          if (!resume) continue;
          scheduler.schedule({ agentId: id, workspaceId, provider: agent.provider, ...resume, attempts: 0 }, maxWaitHours);
          log(`Recovered quota stop for ${id}, resume at ${resume.resetAt}.`);
        } catch (error) {
          if (!stopped) log(`Could not check quota for ${id}: ${String(error)}`);
        } finally {
          if (inspections.get(id) === inspection) inspections.delete(id);
        }
      }
      cursor = pageInfo.nextCursor ?? undefined;
    } while (!stopped && cursor);
    checked = next;
  }

  async function run() {
    try {
      await scan();
    } catch (error) {
      if (!stopped) log(`Quota recovery failed: ${String(error)}`);
    } finally {
      if (!stopped) timer = setTimeout(run, 60_000);
    }
  }
  void run();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
