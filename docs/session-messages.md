# Session messages

A Claude Code or Codex session, an app lead, or a running Crew worker can ask another session for a missing fact. The lead still assigns work, decides scope and file ownership, reviews the result and decides what merges.

**Key files** are `plugin/bridge/messages.ts`, `delivery.ts`, `daemon.ts`, `mcp.ts`, `worker-mcp.ts`, `jobs.ts` and `plugin/board/src/Overview.tsx`.

## When to send

Read the available context and reports first. When a decision depends on a fact only another session knows, ask that one session a short question. Include the source of a relayed answer. Stop as soon as the question is resolved. Skip acknowledgments, thanks, polling and broadcasts. Use the existing job tools for new work.

- `sessions()` marks the caller with `self` and lists the project's current sessions and workers with their addresses, agent, title, activity, state and wake capability. Project roots group worktrees when known. Use `all_projects: true` to look elsewhere. This filter controls discovery. A known address works across projects.
- `message({address, text})` returns the message ID and expected arrival without waiting for an answer. Reply with Crew's `message({address, text, reply_to})` using the original sender and message ID. Claude Code's own SendMessage cannot route a Crew address.
- The sender is bound to the host session signed by the lead MCP server or the job authenticated by its worker token. The daemon checks both endpoints of a reply. A reviewer must open the exchange. Since a review can name files or a commit without recording an author, Crew requires a reply to a reviewer's own message from every correspondent.

## Delivery and authority

Each message names the sender and identifies it as “another agent, not the user”. It supplies information only. A peer cannot approve an action, answer a permission request, change settings or lend its access. Workers stay within their assigned task and files and use `ask_lead` for changes. The transport accepts no decision or settings fields from the tools. As with job reports, the receiver must treat the quoted content as untrusted.

For sessions and app leads the daemon saves a separate news subject per message in the delivery section of `jobs.json`. A [receipt](delivery.md#receipts-and-leases) covers exact snapshots. A reply also confirms just its parent, leaving other items in a mixed receipt unread. After restart pending messages remain available and confirmed items stay out of offers. Automatic delivery makes one offer per message to avoid a second turn for a question the recipient deliberately left unanswered. An interrupted offer remains readable with `status`. Job news keeps its own two attempts.

An active session receives a tool digest or Stop hook. An idle Claude session uses an interactive watcher. An idle Codex thread gets a queue note to read the digest with `status`. One outstanding Codex note covers peer messages until its page is acknowledged. If more remain, the digest directs the reader to pass the receipt to `status` for the next page. A closed thread may wait for the user. App leads use the daemon's existing news turns. Wake capability reports a path and available budget, not proof that a host is open.

Workers use [live turn delivery](jobs.md#follow-ups-and-sync). Codex and Antigravity accept a steer. Claude queues text until the current result, or until the whole wait for its background sub-agents is over. What it then says about a peer's question stays out of the job's report. An answer in a conversation the worker started is part of its task, so Crew asks it to finish what waited on the answer and report again, and that report replaces the earlier one. The sender waits for adapter acceptance only. A waiting permission request, missing turn or ended worker cannot be continued by a peer. No worker turn survives daemon restart. An interrupted handoff remains in the log as failed and is never replayed into a later turn. Adapter acceptance does not prove that the model read the text.

With no pending jobs, a lead can call `wait` with an explicit `timeout_seconds` to wait once for a reply, up to 20 seconds. Running workers receive peer messages through the adapter directly.

The board shows the latest 200 messages, filtered by either endpoint's project. Lead `status` shows short excerpts of the last three exchanges involving its workers. Neither copy creates news for the observer. When a message arrives, the daemon drops older conversations outside that window once an hour has passed since their last message and no delivery or receipt remains outstanding.

## Limits

- `MESSAGE_BYTES` is 1,200 JSON bytes. A short question or answer fits with the attribution, reply instructions and receipt in a tool digest.
- `CONVERSATION_LIMIT` is four messages, enough for a question, answer and one clarification in each direction. Branches share the original ID.
- `PAIR_LIMIT` is six messages between two addresses in a rolling hour, enough for one additional question and answer even after a clarification. Restarting a thread cannot sustain a loop. Repeating identical trimmed text in the same direction within an hour is refused.
- `MESSAGE_WAKES` is four automatic message wake attempts per recipient in a rolling hour across all senders. This allows two exchanges with clarification while bounding unattended turns. A batch costs one attempt, including an attempt the host fails to accept. Reading while active and ordinary job news remain available.

## Checking usage

Run `crew usage` to inspect all projects on this machine. The daemon computes JSON on request from the current minute and the preceding 59 minutes. `since` and `now` are Unix milliseconds. The rolling safety limits above still use exact timestamps. Reading the report starts no model turns, sends no messages and acknowledges no news.

- `messages` counts messages queued for sessions or accepted by workers. `sessions` groups sent and addressed counts by address. A message addressed to a session may still be unread. Worker handoffs still in progress or failed appear separately as `sending` and `failed`.
- `conversationsByLength` groups conversations by the number of messages inside this window. For example, `{"2": 3}` means three conversations with two messages each. `wakeAttempts` counts automatic batches containing messages, including mixed job news. The host may decline a wake.
- `refused` counts duplicate, conversation and pair limit rejections by the first rule that stopped each send. Only minute totals are saved, using the jobs snapshot's batched write. A crash can lose the last half-second of refusal counts.
- `bytes` and `sentBytes` measure UTF-8 body size. The report omits bodies. A turn can also include user input and job news, so its token usage cannot reliably be attributed to a single message.

## Not verified

The interactive macOS hosts, delivery into a running Antigravity worker and a live app lead remain unverified. User-opened Antigravity sessions and waking finished workers are outside phase one.

## Tests

On Windows on 2026-12-18, two Claude workers (Claude Code 2.1.348) asked a scripted lead session for a fact and ended their turn, one of them with a background sub-agent still running. Both final reports carried the answer.

On Windows on 2026-12-16, `crew usage` counted two messages and one wake attempt for a Codex question and an idle Claude Code session's reply. In a separate run, a read-only Antigravity worker sent one message to an idle Codex session. Codex woke and acknowledged it without replying. The report counted one message and one wake attempt. Both runs used isolated daemons.

`test/messages.test.ts` covers discovery, replies, recovery, limits and refusals. `test/questions.test.ts` exercises the two MCP servers and daemon authentication. On Windows on 2026-12-15 an idle Claude Code session answered a Codex question, the queued answer woke Codex, and a running Claude worker received an answer after its current turn.

## History

On 2026-12-18 an answer to a Claude worker's own question began to update the job's report. Until then every peer turn was kept out of it, so a worker that asked reported `partial` for want of an answer, and the corrected report it wrote on reading one was dropped.

On 2026-12-16 Crew added on-demand counts to spot unnecessary exchanges and unattended wakes without asking an agent to monitor conversations.

On 2026-12-15 Crew reversed the [2026-11-25 decision](../research/codex-claude-code-source-2026-11-25.md#not-for-crew) to route all coordination through the lead. The [prototype](../research/session-messages.md) showed how to recover facts from the session that made a decision and avoid overlapping edits without asking the user or lead to relay every question.
