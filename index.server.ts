import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHostClient } from "@getpaseo/client/node";
import { defineSettings } from "@getpaseo/plugin";
import type { PluginServerContribution } from "@getpaseo/plugin/server";
import { z } from "zod";
import { resolveResetAt, turnQuota } from "./server/detect.ts";
import { localEndpoint } from "./server/endpoint.ts";
import { lastSentText, openOutbox } from "./server/outbox.ts";
import { startRecovery } from "./server/recovery.ts";
import { startScheduler } from "./server/scheduler.ts";
import { openStore } from "./server/store.ts";
import { agentOutbox, queueLastMessage, queueMessage, scheduledResumes, setWorkspaceEnabled, takeMessage, workspaceStatus } from "./shared/schedule.ts";

const id = "paseo-quota-resume";
const settingsDefinition = defineSettings({
  id,
  scope: "host",
  version: 1,
  schema: z.strictObject({
    includeSubagents: z.boolean().default(false),
    maxWaitHours: z.number().positive().default(24),
    resumePrompt: z.string().trim().min(1).default(
      "Your usage limit has reset. Continue the task you were working on from where you stopped.",
    ),
  }),
});

const contribute: PluginServerContribution = (server) => {
  const home = process.env.PASEO_HOME ?? join(homedir(), ".paseo");
  const log = (message: string) => console.info(`[${id}] ${message}`);
  const store = openStore(join(home, "plugin-data", id, "state.json"), log);
  const outbox = openOutbox(join(home, "plugin-data", id, "outbox.json"), store);
  server.handle(agentOutbox, ({ agentId }, { push }) => {
    const publish = () => {
      void push(outbox.read(agentId)).catch(() => log("Cannot update message queue."));
    };
    publish();
    return outbox.subscribe(publish);
  });
  server.handle(queueMessage, ({ agentId, queueId, text }) => outbox.enqueue(agentId, queueId, text));
  server.handle(queueLastMessage, async ({ agentId, queueId }, { paseo }) => {
    if (outbox.read(agentId).queueId !== queueId) throw new Error("This agent is no longer waiting for quota.");
    const text = await lastSentText(paseo.agents.ref(agentId).timeline);
    return outbox.enqueue(agentId, queueId, text, true);
  });
  server.handle(takeMessage, ({ agentId, id }) => outbox.take(agentId, id));
  const settings = server.registerSettings(settingsDefinition);
  server.handle(scheduledResumes, (_, { push }) => {
    function publish() {
      const entries = store.entries()
        .filter((entry) => entry.phase === "scheduled" && store.enabled(entry.workspaceId))
        .map(({ agentId, resetAt }) => ({ agentId, resetAt }));
      void push(entries).catch((error) => log(`Schedule update failed: ${String(error)}`));
    }
    publish();
    return store.subscribe(publish);
  });
  const inspections = new Map<string, object>();
  let client: ReturnType<typeof createHostClient> | undefined;
  let connecting: Promise<NonNullable<typeof client>> | undefined;
  let stopped = false;

  async function readSettings() {
    const state = await settings.read();
    if (state.status === "invalid") throw new Error(state.error);
    return state.values;
  }

  // Hooks receive a scoped API, but startup timers have no hook context.
  function connect() {
    connecting ??= (async () => {
      const { address, needsCredential } = localEndpoint(
        JSON.parse(await readFile(join(home, "paseo.pid"), "utf8")),
      );
      await client?.close();
      if (stopped) throw new Error("Quota resume plugin is stopping");
      const connection = createHostClient(address, {
        clientId: `${id}-${randomUUID()}`,
        clientType: "cli",
        connectTimeoutMs: 5_000,
        reconnect: { enabled: false },
        localCredential: needsCredential
          ? async () => (await readFile(join(home, "local-credential"), "utf8")).trim()
          : undefined,
      });
      client = connection;
      try {
        await connection.connect();
        return connection;
      } catch (error) {
        await connection.close();
        throw error;
      }
    })().finally(() => { connecting = undefined; });
    return connecting;
  }

  async function localClient() {
    if (stopped) throw new Error("Quota resume plugin is stopping");
    return client?.getConnectionState().status === "connected" ? client : connect();
  }

  const scheduler = startScheduler({
    store,
    outbox,
    log,
    fetchAgent: async (agentId) => (await (await localClient()).fetchAgent({ agentId }))?.agent ?? null,
    send: async (agentId, workspaceId, prompt) => {
      const { resumePrompt } = await readSettings();
      const connection = await localClient();
      if (stopped || !store.enabled(workspaceId)) return false;
      const messageId = randomUUID();
      const receipt = await connection.sendAgentMessage(agentId, prompt ?? resumePrompt, {
        messageId,
        activeTurnBehavior: "queue",
      });
      if (receipt.deliveryStatus === "queued") {
        await connection.withdrawAgentQueueItem(agentId, receipt.messageId ?? messageId);
        return false;
      }
      return true;
    },
  });

  server.handle(workspaceStatus, ({ workspaceId }, { push }) => {
    const publish = () => {
      void push(store.enabled(workspaceId)).catch((error) => log(`Workspace update failed: ${String(error)}`));
    };
    publish();
    return store.subscribe(publish);
  });
  server.handle(setWorkspaceEnabled, async ({ workspaceId, enabled }) => {
    await scheduler.setWorkspaceEnabled(workspaceId, enabled);
    return enabled;
  });

  const unhook = [
    server.addHook("agent.turn.before", async ({ agent }) => {
      inspections.delete(agent.id);
      scheduler.cancelScheduled(agent.id);
    }),
    server.addHook("agent.archive.after", async ({ agent }) => {
      inspections.delete(agent.id);
      scheduler.cancel(agent.id);
    }),
    server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
      const endedAt = Date.now();
      if (!store.enabled(agent.workspaceId)) return;
      const inspection = {};
      inspections.set(agent.id, inspection);
      try {
        const values = await readSettings();
        if (agent.parentAgentId && !values.includeSubagents) return;

        const timeline = await paseo.agents.ref(agent.id).timeline
          .refetch({ direction: "tail", limit: 1, wholeTurns: true })
          .catch(() => null);
        const activeTurn = timeline?.agent?.activeTurn;
        if (activeTurn && activeTurn.turnId !== turnId) return;
        const workspaceId = timeline?.agent?.workspaceId ?? agent.workspaceId;
        const detection = turnQuota(outcome, turnId, timeline?.entries ?? [], timeline?.agent?.lastUserMessageAt);
        if (inspections.get(agent.id) !== inspection || !store.enabled(workspaceId, endedAt)) return;
        const previous = store.get(agent.id);
        if (!detection) {
          if (previous?.phase === "sent") scheduler.cancel(agent.id);
          return;
        }

        log(`Detected quota stop for ${agent.id} (${agent.provider}), payload kind ${detection.kind}, outcome ${outcome.kind}.`);
        const attempts = previous?.phase === "sent" ? previous.attempts + 1 : previous?.attempts ?? 0;
        const usage = await localClient().then((connection) => connection.listUsageReports({ agentId: agent.id }))
          .then(({ reports }) => reports.flatMap(({ report }) => report.status === "available" ? report.windows : []))
          .catch(() => []);
        if (inspections.get(agent.id) !== inspection || !store.enabled(workspaceId, endedAt)) return;

        scheduler.schedule({
          agentId: agent.id,
          workspaceId,
          provider: agent.provider,
          ...resolveResetAt(agent.provider, timeline?.agent?.model ?? null, detection.reason, usage, Date.now(), attempts),
          reason: detection.reason,
          attempts,
        }, values.maxWaitHours);
      } finally {
        if (inspections.get(agent.id) === inspection) inspections.delete(agent.id);
      }
    }),
  ];

  const stopRecovery = startRecovery({ localClient, readSettings, store, scheduler, inspections, log });
  return async () => {
    stopped = true;
    stopRecovery();
    inspections.clear();
    for (const stop of unhook) stop();
    scheduler.stop();
    await client?.close();
  };
};

export default contribute;
