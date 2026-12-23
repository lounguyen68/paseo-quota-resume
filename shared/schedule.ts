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
