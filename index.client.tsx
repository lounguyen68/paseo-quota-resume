import { useEffect, useState, useSyncExternalStore } from "react";
import { useAgents, type PluginClientContribution, type PluginWorkspaceRowBadgeItemProps } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { countdown } from "./client/countdown.ts";
import { addOutbox } from "./client/outbox.tsx";
import { addWorkspaceControls } from "./client/workspace.tsx";
import { scheduledResumes, type Schedule } from "./shared/schedule.ts";

function ResumeTime({ due, count }: { due: number; count: number }) {
  const [now, setNow] = useState(Date.now);
  const { label, updateIn } = countdown(due, now, count);
  useEffect(() => {
    if (updateIn === null) return;
    const timer = setTimeout(() => setNow(Date.now()), updateIn);
    return () => clearTimeout(timer);
  }, [now, updateIn]);

  const time = new Date(due).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const description = count === 1 ? "Scheduled resume" : `${count} agents waiting, next resume`;
  return <WorkspaceRowBadge icon="Clock" label={label} accessibilityLabel={`${description} at ${time}`} />;
}

function WorkspaceSchedule({ host, workspaceId, schedule }: PluginWorkspaceRowBadgeItemProps & { schedule: Schedule }) {
  const agents = useAgents({
    hosts: [host.id],
    where: (agent) => agent.workspaceId === workspaceId,
  });
  const pending = schedule.filter((entry) => agents.some((agent) => agent.id === entry.agentId));
  if (!pending.length) return null;
  const due = Math.min(...pending.map((entry) => Date.parse(entry.resetAt)));
  return <ResumeTime key={due} due={due} count={pending.length} />;
}

const contribute: PluginClientContribution = (client) => {
  // One subscription per host, shared by all visible workspace rows.
  let schedule: Schedule = [];
  const listeners = new Set<() => void>();
  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }
  function update(entries: Schedule) {
    schedule = entries;
    for (const listener of listeners) listener();
  }
  const stream = client.subscribe(scheduledResumes, {}, update, { onClosed: () => update([]) });
  const remove = client.addWorkspaceRowBadgeItem({
    id: "resume",
    title: "Quota Resume",
    icon: "Clock",
    Component(props) {
      const entries = useSyncExternalStore(subscribe, () => schedule);
      return entries.length ? <WorkspaceSchedule {...props} schedule={entries} /> : null;
    },
  });
  const removeControls = addWorkspaceControls(client);
  const removeOutbox = addOutbox(client);
  return () => {
    removeOutbox();
    removeControls();
    stream();
    return remove();
  };
};

export default contribute;
