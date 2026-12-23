import type { PaseoProviderUsageResult } from "@getpaseo/client";
import type { PluginHookEvents } from "@getpaseo/plugin/server";

type Outcome = PluginHookEvents["agent.turn.after"]["outcome"];
type Window = PaseoProviderUsageResult["providers"][number]["windows"][number];
type TimelineItem = { type: string; text?: string; message?: string };
type Entry = { item: TimelineItem; timestamp: string; turnId?: string | null };

const quotaMessage = /^(?:\[System Error\]\s*)?(?:You['’]ve hit your (?:(?:5-hour|session|weekly|monthly) limit|usage limit)\b|Rate limit exceeded\.|Free usage limit reached\.|OpenCode Go (?:[\w -]+ )?usage limit reached\.|Your workspace is out of credits\.|(?:⚠\s*)?(?:Third-party|Individual) quota reached\.|⚠\s*(?:[\w-]+ )*usage limit reached\.)/i;
const resetHint = /\bresets\s|\btry again at\s/i;
const grace = 90_000;

export function classifyQuota(outcome: Outcome, timeline: readonly TimelineItem[]) {
  let detected = outcome.kind === "failed" && quotaMessage.test(outcome.error.message.trim())
    ? { reason: outcome.error.message, kind: "outcome.failed" }
    : null;
  if (detected && resetHint.test(detected.reason)) return detected;

  // A quota stop ends the turn, so only the trailing run of quota messages counts.
  for (const item of timeline.toReversed()) {
    const message = item.type === "assistant_message" ? item.text
      : item.type === "error" || item.type === "notification" ? item.message
      : undefined;
    if (!message || !quotaMessage.test(message.trim())) break;
    const match = { reason: message, kind: item.type };
    if (resetHint.test(message)) return match;
    detected ??= match;
  }
  return detected;
}

// A provider can append its error outside the turn. Never attach an older
// unscoped item to a later reply, or treat a different turn as our own.
export function turnQuota(outcome: Outcome, turnId: string | null, entries: readonly Entry[], lastUserMessageAt?: string | null) {
  const last = entries.at(-1);
  if (last && last.turnId == null) {
    if (lastUserMessageAt && Date.parse(last.timestamp) < Date.parse(lastUserMessageAt)) {
      return classifyQuota(outcome, []);
    }
    return classifyQuota(outcome, [last.item]);
  }
  const items = turnId && last?.turnId === turnId
    ? entries.filter((entry) => entry.turnId === turnId).map((entry) => entry.item)
    : [];
  return classifyQuota(outcome, items);
}

export function recoverQuota(last: Entry, now: number, maxWaitHours: number) {
  const occurred = Date.parse(last.timestamp);
  const maxWait = maxWaitHours * 3_600_000;
  if (!Number.isFinite(occurred) || occurred > now || now - occurred > maxWait) return;
  const detection = classifyQuota({ kind: "completed" }, [last.item]);
  if (!detection) return;
  // Resolve wall-clock and relative resets at the original event, never at startup.
  const reset = messageReset(detection.reason, occurred);
  if (reset === undefined || reset <= now || reset + grace - occurred > maxWait) return;
  return { reason: detection.reason, resetAt: new Date(reset + grace).toISOString(), source: "message" as const };
}

const minute = 60_000;
const day = 24 * 60 * minute;

const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function zoneFormat(zone?: string) {
  try {
    const format = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    });
    // Wall-clock time in the zone, encoded as if it were UTC.
    return (instant: number) => {
      const parts = Object.fromEntries(format.formatToParts(instant).map(({ type, value }) => [type, Number(value)]));
      return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    };
  } catch {
    return;
  }
}

// Instants whose wall-clock time is `target`. Test both offsets around a clock change. A skipped local time has no match.
function instantsAt(asLocal: (instant: number) => number, target: number) {
  return [-day, 0, day]
    .map((delta) => target - (asLocal(target + delta) - (target + delta)))
    .filter((time) => asLocal(time) === target);
}

function hour24(hours: string, period: string) {
  return Number(hours) % 12 + (period.toLowerCase() === "pm" ? 12 : 0);
}

// Claude: "resets 4:30am (Asia/Saigon)", the next such time in that zone.
function wallClockReset(message: string, now: number): number | undefined {
  const match = message.match(/\bresets\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)/i);
  if (!match) return;
  const [, hours, minutes = "0", period, zone] = match;
  const minuteOfHour = Number(minutes);
  if (Number(hours) < 1 || Number(hours) > 12 || minuteOfHour > 59) return;
  const asLocal = zoneFormat(zone);
  if (!asLocal) return;

  const localMidnight = Math.floor(asLocal(now) / day) * day;
  for (let daysAhead = 0; daysAhead <= 2; daysAhead++) {
    const target = localMidnight + daysAhead * day + (hour24(hours, period) * 60 + minuteOfHour) * minute;
    const next = instantsAt(asLocal, target).filter((time) => time > now);
    if (next.length) return Math.min(...next);
  }
}

// Codex: "try again at 3:15 PM." for today or "try again at Dec 16th, 2026 3:15 PM.", in the machine's local zone.
function retryAtReset(message: string, now: number): number | undefined {
  const match = message.match(
    /\btry again at (?:([a-z]{3}) (\d{1,2})(?:st|nd|rd|th), (\d{4}) )?(\d{1,2}):(\d{2}) (am|pm)\./i,
  );
  if (!match) return;
  const [, month, date, year, hours, minutes, period] = match;
  if (Number(hours) < 1 || Number(hours) > 12 || Number(minutes) > 59) return;
  const asLocal = zoneFormat();
  if (!asLocal) return;

  const time = (hour24(hours, period) * 60 + Number(minutes)) * minute;
  let localDay = Math.floor(asLocal(now) / day) * day;
  if (month) {
    const monthIndex = months.indexOf(month.toLowerCase());
    if (monthIndex < 0) return;
    localDay = Date.UTC(Number(year), monthIndex, Number(date));
    if (new Date(localDay).getUTCDate() !== Number(date)) return;
  }
  const instants = instantsAt(asLocal, localDay + time);
  return instants.length ? Math.min(...instants) : undefined;
}

function messageReset(message: string, now: number) {
  const relative = message.match(/\bresets in\s+(?=\d+[dhms])(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?\b/i);
  if (relative) {
    const [, days = "0", hours = "0", minutes = "0", seconds = "0"] = relative;
    const reset = now + Number(days) * day + Number(hours) * 60 * minute
      + Number(minutes) * minute + Number(seconds) * 1000;
    if (Number.isFinite(new Date(reset + grace).getTime())) return reset;
  }
  return wallClockReset(message, now) ?? retryAtReset(message, now);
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
  const modelFamily = /\bthird-party (?:quota|usage limit)\b/i.test(message) ? "3p"
    : model ? (/gemini/i.test(model) ? "gemini" : "3p") : null;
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
  return { resetAt: new Date(time + grace).toISOString(), source } as const;
}
