import type { PaseoProviderUsageResult } from "@getpaseo/client";
import type { PluginHookEvents } from "@getpaseo/plugin/server";

type Outcome = PluginHookEvents["agent.turn.after"]["outcome"];
type Window = PaseoProviderUsageResult["providers"][number]["windows"][number];
type TimelineItem = { type: string; text?: string; message?: string };

const quotaMessage = /^(?:\[System Error\]\s*)?(?:You've hit your (?:5-hour|session|weekly|monthly) limit\b|Rate limit exceeded\.|Your workspace is out of credits\.|(?:⚠\s*)?(?:Third-party|Individual) quota reached\.)/i;
const resetHint = /\bresets\s/i;

export function classifyQuota(outcome: Outcome, timeline: readonly TimelineItem[]) {
  let detected = outcome.kind === "failed" && quotaMessage.test(outcome.error.message.trim())
    ? { reason: outcome.error.message, kind: "outcome.failed" }
    : null;
  if (detected && resetHint.test(detected.reason)) return detected;

  for (const item of timeline.slice(-8).reverse()) {
    const message = item.type === "assistant_message" ? item.text
      : item.type === "error" || item.type === "notification" ? item.message
      : undefined;
    if (message && quotaMessage.test(message.trim())) {
      const match = { reason: message, kind: item.type };
      if (resetHint.test(message)) return match;
      detected ??= match;
    }
  }
  return detected;
}

const minute = 60_000;
const day = 24 * 60 * minute;

function wallClockReset(message: string, now: number): number | undefined {
  const match = message.match(/\bresets\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)/i);
  if (!match) return;
  const [, hours, minutes = "0", period, zone] = match;
  const hour = Number(hours);
  const minuteOfHour = Number(minutes);
  if (hour < 1 || hour > 12 || minuteOfHour > 59) return;

  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    });
  } catch {
    return;
  }

  const asLocalTimestamp = (instant: number) => {
    const parts = Object.fromEntries(format.formatToParts(instant).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  };

  const localMidnight = Math.floor(asLocalTimestamp(now) / day) * day;
  const localHour = hour % 12 + (period.toLowerCase() === "pm" ? 12 : 0);
  // Test both offsets around a clock change. A skipped local time has no match.
  for (let daysAhead = 0; daysAhead <= 2; daysAhead++) {
    const target = localMidnight + daysAhead * day + (localHour * 60 + minuteOfHour) * minute;
    const candidates = [-day, 0, day].map((delta) => {
      const sample = target + delta;
      return target - (asLocalTimestamp(sample) - sample);
    });
    const next = candidates.filter((time) => time > now && asLocalTimestamp(time) === target);
    if (next.length) return Math.min(...next);
  }
}

function messageReset(message: string, now: number) {
  const relative = message.match(/\bresets in\s+(?=\d+[dhms])(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?\b/i);
  if (relative) {
    const [, days = "0", hours = "0", minutes = "0", seconds = "0"] = relative;
    const reset = now + Number(days) * day + Number(hours) * 60 * minute
      + Number(minutes) * minute + Number(seconds) * 1000;
    if (Number.isFinite(new Date(reset + 90_000).getTime())) return reset;
  }
  return wallClockReset(message, now);
}

export function resolveResetAt(
  provider: string,
  model: string | null,
  message: string,
  usage: readonly Window[],
  now: number,
  attempts = 0,
) {
  const windowKind = /\byour (5-hour|session|weekly|monthly) limit\b/i.exec(message)?.[1].toLowerCase();
  const limit = windowKind === "5-hour" || windowKind === "session"
    ? /^(?:five[_-]hour|5h|session)$/
    : windowKind ? new RegExp(`^${windowKind}(?:$|[_-])`) : null;
  const modelFamily = model ? (/gemini/i.test(model) ? "gemini" : "3p")
    : /third-party quota/i.test(message) ? "3p" : null;
  const candidates = usage.flatMap((window) => {
    let id = window.id;
    if (provider === "antigravity") {
      if (!modelFamily || !id.startsWith(`${modelFamily}-`)) return [];
      id = id.slice(modelFamily.length + 1);
    }
    const modelLimit = id.match(/^weekly_model_(.+)$/)?.[1];
    if (modelLimit && !model?.toLowerCase().includes(modelLimit)) return [];
    const exhausted = (window.usedPct ?? 0) >= 100;
    if (limit ? !limit.test(id) : !exhausted) return [];
    const time = Date.parse(window.resetsAt ?? "");
    return time > now ? [{ time, exhausted }] : [];
  });
  candidates.sort((a, b) => Number(b.exhausted) - Number(a.exhausted)
    || (a.exhausted && b.exhausted ? b.time - a.time : a.time - b.time));

  const reported = candidates[0]?.time;
  const parsed = reported === undefined ? messageReset(message, now) : undefined;
  const time = reported ?? parsed ?? now + ([15, 60, 180][attempts] ?? 180) * minute;
  const source = reported !== undefined ? "usage" : parsed !== undefined ? "message" : "backoff";
  return { resetAt: new Date(time + 90_000).toISOString(), source } as const;
}
