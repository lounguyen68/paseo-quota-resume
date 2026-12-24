import { useRef, useState } from "react";
import {
  useComposers, useRpc, useSubscription,
  type PluginClientContext, type PluginComposerPillItemProps, type PluginPopoverProps,
} from "@getpaseo/plugin/client";
import { ComposerPill, ScrollView, SettingsAction, SettingsCard } from "@getpaseo/plugin/client/ui";
import { agentOutbox, queueMessage, takeMessage, type OutboxState } from "../shared/schedule.ts";

type Target = { client: PluginClientContext; agentId: string };

function useOutbox(agentId: string) {
  const [state, setState] = useState<OutboxState>();
  const stream = useSubscription(agentOutbox, { agentId }, setState);
  return stream.status === "live" ? state : undefined;
}

function Messages({ client, agentId, close }: Target & Pick<PluginPopoverProps, "close">) {
  const state = useOutbox(agentId);
  const take = useRpc(takeMessage);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function restore(id: string) {
    const [composer] = client.composers({ agentId });
    if (!composer || busy) return;
    setBusy(true);
    try {
      const text = await take({ agentId, id });
      const [latest = composer] = client.composers({ agentId });
      latest.setPrompt(latest.prompt ? latest.prompt + "\n\n" + text : text);
      close();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Không thể lấy lại tin.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <ScrollView contentContainerStyle={{ padding: 12 }}>
      <SettingsCard>
        {state?.messages.map((message, index) => (
          <SettingsAction key={message.id} label={message.pending ? "Chờ quota" : "Bản nháp"}
            hint={message.text} actionLabel="Lấy lại" disabled={busy}
            error={index === 0 ? error : undefined} onPress={() => restore(message.id)} />
        ))}
      </SettingsCard>
    </ScrollView>
  );
}

function QueueButton({ agentId, client, state, openPopover }: Target & {
  state: OutboxState; openPopover: PluginComposerPillItemProps["openPopover"];
}) {
  const [composer] = useComposers({ agentId });
  const enqueue = useRpc(queueMessage);
  const saving = useRef(false);
  const { queueId, messages } = state;
  const text = composer?.prompt ?? "";
  if (queueId && text.trim()) {
    return <ComposerPill icon="Clock" label="Gửi khi có quota"
      title="Chỉ lưu văn bản. Các tin chờ sẽ được gửi chung một lượt."
      disabled={!!composer?.attachments.length}
      onPress={async () => {
        if (saving.current) return;
        saving.current = true;
        try {
          await enqueue({ agentId, queueId, text });
          const [latest] = client.composers({ agentId });
          if (latest?.prompt === text) latest.setPrompt("");
        } finally {
          saving.current = false;
        }
      }} />;
  }
  if (!messages.length) return null;
  const pending = messages.filter((m) => m.pending).length;
  const drafts = messages.length - pending;
  const label = [pending && `${pending} tin chờ gửi`, drafts && `${drafts} bản nháp`].filter(Boolean).join(" · ");
  return <ComposerPill icon="Inbox" label={label} onPress={() => openPopover(
    ({ close }) => <Messages agentId={agentId} client={client} close={close} />,
  )} />;
}

export function addOutbox(client: PluginClientContext) {
  function Item({ agentId, openPopover }: PluginComposerPillItemProps) {
    const state = useOutbox(agentId);
    if (!state || (!state.queueId && !state.messages.length)) return null;
    return <QueueButton client={client} agentId={agentId} state={state} openPopover={openPopover} />;
  }
  return client.addComposerPillItem({
    id: "quota-outbox", title: "Gửi khi có quota",
    Component: (props) => <Item key={props.agentId} {...props} />,
  });
}
