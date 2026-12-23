import { defineSubscription } from "@getpaseo/plugin";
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
