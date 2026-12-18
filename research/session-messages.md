# Messages between sessions

A design for letting any agent session on this machine find another one and talk to it through Crew: sessions the user opened, app leads, and workers, on Claude Code, Codex, and Antigravity. Nothing here is built. The delivery paths were tried with a throwaway prototype on 2026-12-15 ([What was tested](#what-was-tested)).

## Why

- **Context stays where the work happened.** "Why is the retry limit 7?" is best answered by the session that chose it. A new worker has to work it out again from the code.
- **Sessions collide.** Two sessions in one repository cannot tell each other which files they are changing.
- **The user is the courier.** Today they copy text from one session to another.

Handing out new work stays with `delegate`, `review`, and `debate`. Messages are for asking, telling, and handing over context.

This changes a recorded decision. [The 2026-11-25 source survey](codex-claude-code-source-2026-11-25.md#not-for-crew) ruled out cross-session messages because coordination goes through the lead. The lead still decides scope, file ownership, and merges; peers may now exchange facts without it.

## Tools

Every session gets the same two tools, from the lead or worker MCP server it already has.

| Tool | Behavior |
| --- | --- |
| `sessions` | Lists sessions in this project: address, agent, title, what it is working on, state (`working`, `idle`, `ended`), and whether a message can wake it. The caller's own entry is marked. Other projects appear only when asked for |
| `message` | Sends text to one address, optionally as a reply (`reply_to`), and returns at once. The result says how it will arrive: now, at the end of the turn, by waking the session, or not until the user returns |

Incoming messages arrive through the existing news path rather than an inbox tool the agent must remember to poll. A short bounded wait, like `lead_answers` has, covers a sender with nothing else to do.

## Delivery

| Receiver | While working | While idle or ended |
| --- | --- | --- |
| Claude session | Hook digest or Crew tool result | `asyncRewake` watcher |
| Codex session | Hook digest or Crew tool result | `thread/queue/add`, or `codex queue` |
| Antigravity session | `Stop` hook returning `decision: "continue"`; possibly `PreInvocation` with `injectSteps` | A background command that exits when a message arrives |
| Codex or Antigravity worker | Joins the running turn | Follow-up turn |
| Claude worker | Queued until the turn ends | Follow-up turn |

What has to change in Crew:

- **Claude.** The daemon gives no watcher to a session that leads nothing ([delivery.md](../docs/delivery.md#hooks-and-response-bounds)). One that can receive messages needs it, except under `claude -p`, where the watcher would hold the process open.
- **Codex.** A session is known as Codex-hosted only after its first Crew call. `SessionStart` should register it too.
- **Antigravity.** Crew registers nothing in a session the user opens. It needs an MCP server and hooks (`~/.gemini/config/`, or `.agents/` in a workspace). No documented hook wakes an idle session, so the agent itself must start the background command, and again after each wake-up. Until that proves reliable, show these sessions as reachable only at the end of a turn.

## Rules

1. **A message is not the user.** It arrives labeled with the sender and "another agent, not the user". It cannot approve an action, answer a permission request, or change settings.
2. **No borrowed permissions.** A read-only worker must not get a writable peer to act for it. The receiver treats a request to act as information and stays inside its own task.
3. **Scope stays with the lead.** A worker sends anything that would change its task or files to `ask_lead`.
4. **Reviews stay independent.** A reviewer may ask the author for facts. The author cannot message the reviewer first.
5. **Visible.** Messages appear on the board and, for workers, in the lead's `status`. They do not wake the lead.
6. **Bounded.** Each exchange has a cap on messages, and each session a cap on wake-ups per hour, so two agents cannot keep waking each other unnoticed.
7. **An ended worker only answers.** Waking one runs a read-only turn, so work that was already reviewed cannot change.

## What was tested

Windows 11, Claude Code 2.1.345 (Sonnet), Codex CLI 0.177.1, agy 1.5.31. The prototype was a 30-line stdio MCP server over a shared log file, outside Crew; the idle tests used a small script that waits for a file. Sessions were started as separate processes, each told one fact the others needed.

| Test | Result |
| --- | --- |
| Discovery and conversation, headless sessions | Worked. agy asked Codex and got its answer in 3 seconds; Claude asked agy and got its own fact plus the one relayed from Codex |
| Message to a session that had already ended (Claude to Codex) | Never answered. Claude waited about two and a half minutes |
| Idle Claude session that leads nothing, `asyncRewake` `Stop` hook, under `claude -p` with streaming input | Woke in about 3 seconds |
| Idle Codex session in its TUI, `codex queue` | Ran the message as its next turn and answered |
| Idle agy, background command that exits on a message, print mode with streaming input | Woke and answered within 5 seconds |
| agy `SessionStart` and `Stop` hooks from `.agents/hooks.json`, print mode | Both worked: the injected session name and the message at the end of the turn reached the model. `conversationId` identifies the session |

What the tests changed in the design:

- **Name the reply tool in the message.** The woken Claude tried to answer with Claude Code's own `SendMessage`, which does not know Crew's addresses, and the answer was not delivered.
- **Mark the caller in `sessions`.** Without it, Claude sent its question to itself too.
- **Say how a message will arrive.** A sender that does not know the receiver has ended waits for nothing.
- **Keep the source of a fact.** Claude reported the relayed fact as second-hand only because its question had asked how the peer knew. The tool description should ask for it.

## Not verified

- agy's background-command wake-up in its interactive TUI. The test stopped at the folder trust prompt, which is the user's to answer.
- Whether an agent restarts that background command reliably over a long session.
- agy `PreInvocation` injection into a running turn. Documented ([hooks](https://antigravity.google/docs/hooks/), read 2026-12-15), not tried.
- Whether adding Crew's hooks to a user's own agy session changes the [terms-of-service risk](../docs/architecture.md#antigravity-policy-risk).
- Messages to Crew's own workers. The table relies on how `reply` behaves today ([jobs.md](../docs/jobs.md#follow-ups-and-sync)).
- A read-only follow-up turn on a worker whose job was writable.
- macOS.

## Order of work

1. `sessions` and `message` between Claude and Codex sessions, and from and to running workers, with the rules above and the board view.
2. Antigravity sessions the user opens, once registration and the interactive wake-up are checked.
3. Waking ended workers for a read-only answer.
