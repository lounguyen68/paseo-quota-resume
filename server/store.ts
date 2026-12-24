import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

const pendingResume = z.strictObject({
  agentId: z.string(),
  queueId: z.string().optional(),
  workspaceId: z.string().nullable().optional(),
  provider: z.string(),
  resetAt: z.iso.datetime(),
  source: z.enum(["usage", "message", "backoff"]),
  reason: z.string(),
  attempts: z.number().int().nonnegative(),
  phase: z.enum(["scheduled", "sent", "exhausted"]).default("scheduled"),
});

export type PendingResume = z.infer<typeof pendingResume>;
export type State = Record<string, PendingResume>;

function parseState(text: string): State {
  const stored = z.record(z.string(), pendingResume).parse(JSON.parse(text));
  if (Object.entries(stored).some(([id, entry]) => id !== entry.agentId)) {
    throw new Error("Quota resume state contains a mismatched agent ID");
  }
  return stored;
}

export function save(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function openStore(file: string, log: (message: string) => void) {
  let state: State = {};
  // null disables a workspace. A timestamp excludes stops from before re-enabling.
  const preferences = join(dirname(file), "workspaces.json");
  let enabledSince: Record<string, number | null> = {};
  try {
    enabledSince = z.record(z.string(), z.number().nullable()).parse(JSON.parse(readFileSync(preferences, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  function enabled(workspaceId?: string | null, at = Infinity) {
    if (!workspaceId || !Object.hasOwn(enabledSince, workspaceId)) return true;
    const since = enabledSince[workspaceId];
    return since !== null && at >= since;
  }
  const listeners = new Set<() => void>();
  let text: string | undefined;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (text !== undefined) {
    try {
      state = parseState(text);
    } catch (error) {
      const aside = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      renameSync(file, aside);
      log(`Moved unreadable state to ${aside} and started empty: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function write(next: State) {
    save(file, next);
    state = next;
    for (const listener of listeners) listener();
  }

  return {
    enabled,
    setEnabled(workspaceId: string, value: boolean) {
      if (enabled(workspaceId) === value) return;
      const next = { ...enabledSince, [workspaceId]: value ? Date.now() : null };
      save(preferences, next);
      enabledSince = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    get: (id: string) => Object.hasOwn(state, id) ? state[id] : undefined,
    entries: () => Object.values(state),
    put: (entry: PendingResume) => write({ ...state, [entry.agentId]: entry }),
    remove(id: string) {
      if (!Object.hasOwn(state, id)) return;
      const next = { ...state };
      delete next[id];
      write(next);
    },
  };
}
