import { useState } from "react";
import {
  useRpc, useSubscription, type PluginButtonContentProps, type PluginButtonRegistration, type PluginClientContext,
} from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { setWorkspaceEnabled, workspaceStatus } from "../shared/schedule.ts";

function WorkspaceOptions({ workspaceId }: PluginButtonContentProps) {
  const [enabled, setEnabled] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const subscription = useSubscription(workspaceStatus, { workspaceId }, setEnabled);
  const save = useRpc(setWorkspaceEnabled);
  async function change(value: boolean) {
    setSaving(true);
    setError(undefined);
    try {
      setEnabled(await save({ workspaceId, enabled: value }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save this setting.");
    } finally {
      setSaving(false);
    }
  }
  return (
    <SettingsCard>
      <SettingsSwitch
        label="Auto-resume"
        hint={enabled === false
          ? "Off for this workspace. Turning on applies to future quota stops."
          : "Turning off cancels pending resumes in this workspace."}
        value={enabled ?? false}
        disabled={enabled === undefined || saving || subscription.status !== "live"}
        onValueChange={change}
        error={subscription.status === "error" ? subscription.error.message : error}
      />
    </SettingsCard>
  );
}

export function addWorkspaceControls(client: PluginClientContext) {
  const buttons = new Map<string, PluginButtonRegistration>();
  let stopped = false;
  function add(workspaceId: string) {
    if (stopped || buttons.has(workspaceId)) return;
    buttons.set(workspaceId, client.addHeaderButton({
      id: `quota-resume-${workspaceId}`,
      workspaceId,
      button: {
        title: "Quota Resume",
        icon: "Clock",
        behavior: { kind: "popover", Content: WorkspaceOptions },
      },
    }));
  }
  const { workspaces } = client.paseo;
  const unsubscribe = workspaces.subscribe((update) => {
    if (update.kind === "upsert") add(update.workspace.id);
    else {
      buttons.get(update.id)?.remove();
      buttons.delete(update.id);
    }
  });
  async function load() {
    let cursor: string | undefined;
    do {
      const { entries, pageInfo } = await workspaces.list({ includeBackground: true, page: { limit: 100, cursor } });
      for (const workspace of entries) add(workspace.id);
      cursor = pageInfo.nextCursor ?? undefined;
    } while (!stopped && cursor);
  }
  void load().catch((error) => console.error("Could not load Quota Resume workspace controls", error));
  return () => {
    stopped = true;
    unsubscribe();
    for (const button of buttons.values()) button.remove();
    buttons.clear();
  };
}
