import assert from "node:assert/strict";
import test from "node:test";
import { classifyQuota, resolveResetAt } from "../server/detect.ts";

const fiveHour = "[System Error] You've hit your 5-hour limit · resets 4:30am (Asia/Saigon)";
const weekly = "You've hit your weekly limit · resets 8am (Asia/Saigon)";
const session = "You've hit your session limit · resets 2:30am (Asia/Saigon)";
const rateLimit = "[System Error] Rate limit exceeded. Please try again later.";
const codex = "Your workspace is out of credits. Add credits to continue.";
const thirdParty = "\n⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 2h57m49s.\n";
const individual = "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 69h8m43s.\n";

test("classifies provider messages recorded in the Paseo database and Codex logs", () => {
  for (const message of [fiveHour, weekly, session, rateLimit, codex, thirdParty, individual]) {
    assert.deepEqual(classifyQuota({ kind: "failed", error: { message } }, []), {
      kind: "outcome.failed", reason: message,
    });
    assert.deepEqual(classifyQuota({ kind: "completed" }, [{ type: "assistant_message", text: message }]), {
      kind: "assistant_message", reason: message,
    });
  }
  assert.equal(classifyQuota({ kind: "completed" }, [{ type: "user_message", text: session }]), null);
  assert.equal(classifyQuota({ kind: "completed" }, []), null);
});

test("keeps the reset from the timeline when the outcome only reports a rate limit", () => {
  assert.deepEqual(classifyQuota(
    { kind: "failed", error: { message: rateLimit } },
    [{ type: "assistant_message", text: fiveHour }],
  ), { kind: "assistant_message", reason: fiveHour });
});

const now = Date.parse("2026-12-14T16:00:00Z");
const windows = [
  { id: "five_hour", label: "5-hour", usedPct: 100, resetsAt: "2026-12-14T18:00:00Z" },
  { id: "weekly", label: "Weekly", usedPct: 100, resetsAt: "2026-12-16T03:00:00Z" },
  { id: "weekly_model_fable", label: "Fable", usedPct: 40, resetsAt: "2026-12-15T18:00:00Z" },
];

test("selects Claude's session or weekly window for the reported limit", () => {
  assert.deepEqual(resolveResetAt("claude", null, session, windows, now), {
    resetAt: "2026-12-14T18:01:30.000Z", source: "usage",
  });
  assert.deepEqual(resolveResetAt("claude", "claude-fable-5", weekly, windows, now), {
    resetAt: "2026-12-16T03:01:30.000Z", source: "usage",
  });
});

test("selects exhausted Antigravity windows for the agent model family", () => {
  const usage = [
    { id: "gemini-5h", label: "Gemini", usedPct: 100, resetsAt: "2026-12-14T18:00:00Z" },
    { id: "3p-5h", label: "Third-party", usedPct: 100, resetsAt: "2026-12-14T19:00:00Z" },
  ];
  assert.deepEqual(resolveResetAt("antigravity", "gemini-4-neon", individual, usage, now), {
    resetAt: "2026-12-14T18:01:30.000Z", source: "usage",
  });
  assert.deepEqual(resolveResetAt("antigravity", "claude-fable-5", thirdParty, usage, now), {
    resetAt: "2026-12-14T19:01:30.000Z", source: "usage",
  });
});

test("rolls the wall clock across midnight in the reported time zone", () => {
  assert.deepEqual(resolveResetAt("claude", null, fiveHour, [], now), {
    resetAt: "2026-12-14T21:31:30.000Z", source: "message",
  });
  assert.deepEqual(resolveResetAt("claude", null, weekly, [], Date.parse("2026-12-15T02:00:00Z")), {
    resetAt: "2026-12-16T01:01:30.000Z", source: "message",
  });
});

test("parses Antigravity's relative reset and backs off when a message has no reset", () => {
  assert.deepEqual(resolveResetAt("antigravity", null, thirdParty, [], now), {
    resetAt: "2026-12-14T18:59:19.000Z", source: "message",
  });
  assert.deepEqual([0, 1, 2].map((attempts) => resolveResetAt("opencode", null, rateLimit, [], now, attempts)), [
    { resetAt: "2026-12-14T16:16:30.000Z", source: "backoff" },
    { resetAt: "2026-12-14T17:01:30.000Z", source: "backoff" },
    { resetAt: "2026-12-14T19:01:30.000Z", source: "backoff" },
  ]);
});
