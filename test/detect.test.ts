import assert from "node:assert/strict";
import test from "node:test";
import { classifyQuota, recoverQuota, resolveResetAt, turnQuota } from "../server/detect.ts";

// Codex formats its retry time in the local zone of the machine running it.
process.env.TZ = "Asia/Saigon";

const fiveHour = "[System Error] You've hit your 5-hour limit · resets 4:30am (Asia/Saigon)";
const weekly = "You've hit your weekly limit · resets 8am (Asia/Saigon)";
const session = "You've hit your session limit · resets 2:30am (Asia/Saigon)";
const rateLimit = "[System Error] Rate limit exceeded. Please try again later.";
const codex = "Your workspace is out of credits. Add credits to continue.";
const thirdParty = "\n⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 2h57m49s.\n";
const individual = "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 69h8m43s.\n";

const orphan = {
  timestamp: "2026-12-23T16:01:20.872Z",
  item: { type: "assistant_message", text: "[System Error] You've hit your 5-hour limit · resets 3am (Asia/Saigon)\n\ncode: rate_limit" },
};

test("only the final unscoped quota notice can stand in for a missing turn ID", () => {
  const completed = { kind: "completed" } as const;
  const reply = { ...orphan, turnId: "first", item: { type: "assistant_message", text: "Done" } };
  for (const id of ["first", null]) {
    assert.equal(turnQuota(completed, id, [reply, orphan])?.reason, orphan.item.text);
    assert.equal(turnQuota(completed, id, [orphan, reply]), null);
    assert.equal(turnQuota(completed, id, [{ ...orphan, turnId: "other" }]), null);
    assert.equal(turnQuota(completed, id, [orphan], "2026-12-23T16:05:00Z"), null);
  }
});

test("recover the original reset across midnight, never roll an expired stop forward", () => {
  const now = Date.parse("2026-12-23T17:55:00Z");
  assert.equal(recoverQuota(orphan, now, 24)?.resetAt, "2026-12-23T20:01:30.000Z");
  assert.equal(recoverQuota(orphan, Date.parse("2026-12-23T20:00:01Z"), 24), undefined);
  assert.equal(recoverQuota(orphan, now, 2), undefined);
  assert.equal(recoverQuota({ ...orphan, item: { type: "error", message: rateLimit } }, now, 24), undefined);
  assert.equal(recoverQuota({ ...orphan, item: { type: "notification", message: thirdParty } }, now, 24)?.resetAt,
    "2026-12-23T19:00:39.872Z");
});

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

test("ignores a quota phrase that the turn moved past", () => {
  const timeline = [
    { type: "assistant_message", text: "Rate limit exceeded. I'll wait a minute and retry the request." },
    { type: "tool_call" },
    { type: "assistant_message", text: "The retry worked and all tests pass." },
  ];
  assert.equal(classifyQuota({ kind: "completed" }, timeline), null);
  assert.equal(classifyQuota({ kind: "completed" }, timeline.slice(0, 2)), null);
  assert.deepEqual(classifyQuota({ kind: "completed" }, [...timeline, { type: "assistant_message", text: fiveHour }]), {
    kind: "assistant_message", reason: fiveHour,
  });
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

// Codex 0.177.4 templates: codex-rs/protocol/src/error.rs and error_tests.rs at rust-v0.177.4.
const codexPlus = "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 3:15 PM.";
const codexTeam = "You’ve hit your usage limit. To get more access now, send a request to your admin or try again at Dec 16th, 2026 3:15 AM.";
const codexDefault = "You’ve hit your usage limit. Try again at 3:15 PM.";
const codexFree = "You’ve hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again later.";
const codexModel = "You’ve hit your usage limit for codex_other. Switch to another model now, or try again at 3:15 PM.";

test("classifies Codex usage-limit messages", () => {
  for (const message of [codexPlus, codexTeam, codexDefault, codexFree, codexModel]) {
    assert.deepEqual(classifyQuota({ kind: "failed", error: { message } }, []), {
      kind: "outcome.failed", reason: message,
    });
    const timeline = [{ type: "assistant_message", text: `[System Error] ${message}` }];
    assert.deepEqual(classifyQuota({ kind: "completed" }, timeline), {
      kind: "assistant_message", reason: timeline[0].text,
    });
  }
});

test("takes Codex's reset from the exhausted usage window", () => {
  const codexWindows = [
    { id: "five_hour", label: "5-hour", usedPct: 100, resetsAt: "2026-12-14T18:00:00Z" },
    { id: "weekly", label: "Weekly", usedPct: 62, resetsAt: "2026-12-18T03:00:00Z" },
  ];
  assert.deepEqual(resolveResetAt("codex", "gpt-6-sol", codexPlus, codexWindows, now), {
    resetAt: "2026-12-14T18:01:30.000Z", source: "usage",
  });
  const bothSpent = codexWindows.map((window) => ({ ...window, usedPct: 100 }));
  assert.deepEqual(resolveResetAt("codex", "gpt-6-sol", codexPlus, bothSpent, now), {
    resetAt: "2026-12-18T03:01:30.000Z", source: "usage",
  });
});

test("reads Codex's try-again time in the local zone when usage has no exhausted window", () => {
  const morning = Date.parse("2026-12-14T03:00:00Z");
  assert.deepEqual(resolveResetAt("codex", null, codexPlus, [], morning), {
    resetAt: "2026-12-14T08:16:30.000Z", source: "message",
  });
  assert.deepEqual(resolveResetAt("codex", null, codexTeam, [], morning), {
    resetAt: "2026-12-15T20:16:30.000Z", source: "message",
  });
  assert.deepEqual(resolveResetAt("codex", null, codexFree, [], morning), {
    resetAt: "2026-12-14T03:16:30.000Z", source: "backoff",
  });
});

// OpenCode 2.5.1: packages/core/src/session/to-session-error.ts at v2.5.1, also printed by `opencode run`.
const openCodeFree = "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.";
const openCodeGo = "OpenCode Go usage limit reached. Switch to a free model, or turn on Extra Usage on the Go page in OpenCode Console to keep going.";

test("classifies OpenCode free and Go usage-limit messages", () => {
  for (const message of [openCodeFree, openCodeGo]) {
    assert.deepEqual(classifyQuota({ kind: "failed", error: { message } }, []), {
      kind: "outcome.failed", reason: message,
    });
    const timeline = [{ type: "assistant_message", text: `[System Error] ${message}` }];
    assert.deepEqual(classifyQuota({ kind: "completed" }, timeline), {
      kind: "assistant_message", reason: timeline[0].text,
    });
  }
  const budget = "Workspace usage limit reached. Model use is paused until the limit resets.";
  assert.equal(classifyQuota({ kind: "failed", error: { message: budget } }, []), null);
});

// Antigravity assistant message recorded in the Paseo database for a gemini-4-neon agent.
const agyUsageLimit = "\n⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 4h56m53s.\n";

test("classifies Antigravity's usage-limit notice and trusts its named model family", () => {
  assert.deepEqual(classifyQuota({ kind: "completed" }, [{ type: "assistant_message", text: agyUsageLimit }]), {
    kind: "assistant_message", reason: agyUsageLimit,
  });
  const usage = [
    { id: "gemini-5h", label: "Gemini", usedPct: 100, resetsAt: "2026-12-14T18:00:00Z" },
    { id: "3p-5h", label: "Third-party", usedPct: 100, resetsAt: "2026-12-14T19:00:00Z" },
  ];
  assert.deepEqual(resolveResetAt("antigravity", "gemini-4-neon", agyUsageLimit, usage, now), {
    resetAt: "2026-12-14T19:01:30.000Z", source: "usage",
  });
  assert.deepEqual(resolveResetAt("antigravity", null, agyUsageLimit, [], now), {
    resetAt: "2026-12-14T20:58:23.000Z", source: "message",
  });
});
