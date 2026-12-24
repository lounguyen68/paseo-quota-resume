import { useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  useComposers, useRpc, useSubscription, type PluginChatFooterItemProps,
  type PluginClientContext, type PluginComposerPillItemProps, type PluginPopoverProps,
} from "@getpaseo/plugin/client";
import { ComposerPill, Icon, ScrollView, SettingsAction, SettingsCard, useToast } from "@getpaseo/plugin/client/ui";
import { agentOutbox, queueLastMessage, queueMessage, takeMessage, type OutboxState } from "../shared/schedule.ts";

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
      setError(cause instanceof Error ? cause.message : "Could not restore the message.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <ScrollView contentContainerStyle={{ padding: 12 }}>
      <SettingsCard>
        {state?.messages.map((message, index) => (
          <SettingsAction key={message.id} label={message.pending ? "Queued" : "Draft"}
            hint={message.text} actionLabel="Restore" disabled={busy}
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
    return <ComposerPill icon="Clock" label="Send when quota resets"
      title="Queue draft text only. Queued messages will be sent together."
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
  const label = [pending && `${pending} queued`, drafts && `${drafts} draft${drafts === 1 ? "" : "s"}`].filter(Boolean).join(" · ");
  return <ComposerPill icon="Inbox" label={label} onPress={() => openPopover(
    ({ close }) => <Messages agentId={agentId} client={client} close={close} />,
  )} />;
}

function LastMessageButton({ agentId, theme, layout }: PluginChatFooterItemProps) {
  const state = useOutbox(agentId);
  const enqueue = useRpc(queueLastMessage);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [hovered, setHovered] = useState(false);
  const queueId = state?.queueId;
  if (!queueId) return null;
  const queued = state.messages.some((m) => m.pending && m.lastSent);
  const label = queued ? "Last message queued" : "Queue last message for quota reset";
  const size = layout.compact ? 44 : 32;
  const color = hovered ? theme.colors.foreground : theme.colors.foregroundMuted;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", paddingHorizontal: 8 }}>
      {hovered && <Text style={{ fontSize: 12, color }}>{label}</Text>}
      <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={busy || queued}
        onHoverIn={() => setHovered(true)} onHoverOut={() => setHovered(false)}
        style={({ pressed }) => ({
          width: size, height: size, borderRadius: 8, alignItems: "center", justifyContent: "center",
          backgroundColor: pressed || hovered ? theme.colors.surface2 : "transparent",
        })}
        onPress={async () => {
          setBusy(true);
          try {
            await enqueue({ agentId, queueId });
            toast.show("Last message queued for quota reset.");
          } catch (cause) {
            toast.error(cause instanceof Error ? cause.message : "Could not queue the last message.");
          } finally {
            setBusy(false);
            setHovered(false);
          }
        }}>
        <Icon name={queued ? "Check" : "Clock"} size={16} color={queued ? theme.colors.statusSuccess : color} />
      </Pressable>
    </View>
  );
}

export function addOutbox(client: PluginClientContext) {
  function Item({ agentId, openPopover }: PluginComposerPillItemProps) {
    const state = useOutbox(agentId);
    if (!state || (!state.queueId && !state.messages.length)) return null;
    return <QueueButton client={client} agentId={agentId} state={state} openPopover={openPopover} />;
  }
  const removeFooter = client.addChatFooterItem({
    id: "quota-last-message",
    Component: (props) => <LastMessageButton key={props.agentId} {...props} />,
  });
  const removePill = client.addComposerPillItem({
    id: "quota-outbox", title: "Send when quota resets",
    Component: (props) => <Item key={props.agentId} {...props} />,
  });
  return () => { removeFooter(); removePill(); };
}
