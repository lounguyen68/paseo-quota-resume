import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

const schedule = z.array(z.object({
  agentId: z.string(),
  resetAt: z.iso.datetime(),
}));

export type Schedule = z.infer<typeof schedule>;

export const scheduledResumes = defineSubscription({
  name: "scheduled-resumes",
  input: z.object({}),
  event: schedule,
});

const workspace = z.object({ workspaceId: z.string().min(1) });

export const workspaceStatus = defineSubscription({
  name: "workspace-status",
  input: workspace,
  event: z.boolean(),
});

export const setWorkspaceEnabled = defineRpc({
  name: "set-workspace-enabled",
  input: workspace.extend({ enabled: z.boolean() }),
  output: z.boolean(),
});

const agent = z.object({ agentId: z.string().min(1) });
const outboxState = z.object({
  queueId: z.string().nullable(),
  messages: z.array(z.object({ id: z.string(), text: z.string(), pending: z.boolean(), lastSent: z.boolean().optional() })),
});
export type OutboxState = z.infer<typeof outboxState>;
export const agentOutbox = defineSubscription({
  name: "agent-outbox",
  input: agent,
  event: outboxState,
});
export const queueMessage = defineRpc({
  name: "queue-message",
  input: agent.extend({ queueId: z.string(), text: z.string().refine((value) => !!value.trim()) }),
  output: z.string(),
});
export const queueLastMessage = defineRpc({
  name: "queue-last-message",
  input: agent.extend({ queueId: z.string() }),
  output: z.string(),
});
export const takeMessage = defineRpc({
  name: "take-message",
  input: agent.extend({ id: z.string() }),
  output: z.string(),
});
