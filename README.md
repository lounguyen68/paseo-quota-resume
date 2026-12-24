# Paseo Quota Resume

Paseo Quota Resume sends a follow-up prompt to the same agent after a provider quota stop. It keeps one pending resume per agent and restores pending resumes when the plugin starts.

## Install from GitHub

This requires Paseo 0.21.3 or later and npm on the daemon host.

```sh
paseo plugin install git:https://github.com/lounguyen68/paseo-quota-resume.git --ref main
```

Paseo installs the locked dependencies during setup. To pull a newer revision, run `paseo plugin update paseo-quota-resume`.

## Install from this directory

1. Use Paseo 0.21.3 or later. Run `npm ci` in this checkout so Paseo can compile the client and server entries.
2. Set `"pluginsEnabled": true` in `~/.paseo/config.json`. Add the entry below to the existing `plugins` object. Replace the path with the absolute path to this checkout.

   ```json
   {
     "pluginsEnabled": true,
     "plugins": {
       "paseo-quota-resume": {
         "source": "directory",
         "path": "/absolute/path/to/paseo-quota-resume",
         "enabled": true
       }
     }
   }
   ```

3. Start Paseo with the updated configuration. Look for `[paseo-quota-resume]` in the plugin logs after a quota stop.

## Send when quota returns

While an agent is waiting for quota, select the clock at the bottom right of the chat to queue your last sent text again. A checkmark means it is already queued. Your current draft stays intact.

To queue a new draft, type a message and select **Send when quota resets** above the composer. The regular Send button still sends immediately. Only text is queued. Attachments are excluded.

With the composer empty, select the pending message count and **Restore** to move a message back into the composer. At the scheduled time the plugin sends the selected messages in order as a single prompt, separated by blank lines, in place of the default resume prompt.

The daemon stores the text in `outbox.json` beside the schedule file until Paseo accepts delivery or you take the text back. Canceled or undelivered messages stay available as drafts. They never carry over to a new schedule automatically. The scheduled time includes the plugin's 90-second buffer and does not guarantee that the provider has restored quota.

## Workspace controls

Select the clock in the workspace header to open **Quota Resume**. Switching **Auto-resume** off cancels pending resumes for all agents in that workspace and hides the countdown. Other workspaces keep their schedules. Turning it back on only applies to future quota stops.

Auto-resume defaults to on. Paseo clients on the same host share this preference, saved in `workspaces.json` beside the plugin's schedule file.

## Sidebar

Look under the workspace name for a clock and **Resume in 12m**. When several agents are waiting, **2 waiting · 12m** shows the time until the next attempt. **Resume pending** means the scheduled time has arrived and the agent is still waiting. The badge disappears when no scheduled resumes remain.

Use **Show → Quota Resume** in the sidebar to toggle the badge. Hiding it leaves timers running.

## Settings

The plugin registers host settings with Paseo. Defaults apply when the settings file is absent. To customize them, set `values` in `~/.paseo/plugin-settings/paseo-quota-resume/paseo-quota-resume.json`. Use the equivalent location under `PASEO_HOME` if you configured one.

| Setting | Default | Effect |
| --- | --- | --- |
| `includeSubagents` | `false` | Include agents with a parent when true. |
| `maxWaitHours` | `24` | Skip a reset that falls beyond this many hours, including the buffer. |
| `resumePrompt` | `Your usage limit has reset. Continue the task you were working on from where you stopped.` | Send this text to the agent when its timer fires. |

```json
{
  "version": 1,
  "values": {
    "includeSubagents": false,
    "maxWaitHours": 24
  }
}
```

## Behavior and limits

- At startup and once a minute, the plugin checks recently updated idle or errored agents for missed quota stops. It reads only the last timeline item and skips unchanged agents and existing schedules. Recovery requires a reset time in the message that is still in the future. It calculates that time from the original event, even when the provider omitted the turn ID.
- Once an agent reaches the retry limit, the plugin saves an `exhausted` marker so recovery cannot restart the same sequence. Starting a new turn or archiving the agent clears the marker.
- The plugin checks failed outcomes and the items that end the finished turn. It looks up usage by agent ID through the daemon, which resolves the provider account. If a suitable usage window is unavailable, the plugin reads the reset from the message or backs off for 15, 60, then 180 minutes. It adds 90 seconds to each delay.
- The plugin recognizes the provider messages listed under [Detected messages](#detected-messages). A provider can change its wording or report a limit that requires manual action, such as buying credits. The plugin stops after three automatic resumes that hit quota.
- Resuming manually or archiving the agent clears its scheduled resume. The timer also checks that the agent still exists, uses the original provider, and has no turn running or about to start. Resumes that become due together are staggered by 30 seconds.
- State lives at `~/.paseo/plugin-data/paseo-quota-resume/state.json` under the daemon's Paseo home. If that file cannot be parsed or fails validation, the plugin renames it to `state.json.corrupt-<timestamp>`, logs the new path once, and starts with no pending resumes. The plugin connects through the daemon's owner socket when available. Older hosts use the local listener and local credential.
- The plugin marks an entry as sent before sending its prompt. The next turn outcome clears the entry or schedules the next attempt. Restarting Paseo does not replay sent entries. If the process exits before delivery or the send fails, you may need to resume manually.

## Detected messages

A message counts as a quota stop when it starts with one of these phrases, with or without Paseo's `[System Error]` prefix. The plugin checks the failed outcome and the assistant, error, and notification items at the end of the turn. A quota message counts only when nothing but other quota messages follows it in the turn. A reply that mentions a limit later in its text does not count.

| Provider | Message start | Reset source after usage |
| --- | --- | --- |
| Claude | `You've hit your 5-hour limit`, `session limit`, `weekly limit`, or `monthly limit` | `resets 4:30am (Asia/Saigon)` |
| Codex 0.177.4 | `You’ve hit your usage limit` (curly apostrophe), including `… for <model>. Switch to another model now` | `Try again at 3:15 PM.` or `Try again at Dec 16th, 2026 3:15 PM.`, read in the daemon's local time zone |
| Codex | `Your workspace is out of credits.` | backoff |
| OpenCode 2.5.1 | `Rate limit exceeded.` (seen on `opencode-go` models), `Free usage limit reached.` (free models), or `OpenCode Go usage limit reached.` with an optional limit name before `usage` | backoff |
| Antigravity | `⚠ Third-party quota reached.`, `⚠ Individual quota reached.`, or `⚠ 5-hour third-party usage limit reached.` and other `⚠ … usage limit reached.` notices | `Resets in 2h57m49s.` |

Codex takes the reset from the exhausted `five_hour` or `weekly` usage window first. Codex prints its retry time without a zone, so the plugin assumes Codex runs on the same machine and zone as the Paseo daemon. A message that says `try again later` uses the backoff.

Antigravity reads the third-party usage window when the notice names a third-party limit, and otherwise the window for the agent's model family.

OpenCode messages carry no reset time, so OpenCode resumes use the backoff unless the daemon reports an exhausted usage window. The plugin ignores OpenCode's `Workspace usage limit reached.` budget stop, because an admin must raise that limit.

## Verify a checkout

With Node.js 22 or newer, run `npm run typecheck` and `npm test`.
