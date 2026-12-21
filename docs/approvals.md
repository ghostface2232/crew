# Approvals and worker questions

Crew brings worker approvals and user questions to the user. A worker can also ask the lead for a decision and keep working while it waits.

**Key files:** `plugin/bridge/mcp.ts`, `daemon.ts`, `jobs.ts`, `worker-mcp.ts`, and the Codex, Claude, and Antigravity adapters in `plugin/bridge/adapters/`. See [sandbox.md](sandbox.md) for role permissions, [delivery.md](delivery.md) for wake-ups, and [daemon-api.md](daemon-api.md#authentication) for daemon authentication.

## Approval requests and user questions

Codex approval requests go first to its automatic reviewer (`codex.approvalsReviewer`, default `auto_review`), and a writable Claude worker's to Claude Code's automatic mode ([Claude worker approvals](#claude-worker-approvals)). Anything it refuses twice, along with every user-bound request or question reaching Crew, goes to the user. The lead's only decision on an approval is to decline a clearly out-of-scope request with a reason (`reply` with `decision: "decline"` and `message`), which grants nothing and spares the user a prompt, unless the user [puts the lead in charge](#approvals-the-lead-handles) of a job's approvals.

Crew's Codex plugin sets `default_tools_approval_mode` to `approve` for the lead's `crew` server, so its tool calls skip Codex's approval review just as calls to the worker server do (verified with Codex 0.172.0, 2026-11-27). That includes `reply`, which relays a decision on a worker's request. Crew cannot check that such a decision came from the user, for either lead, so an approval the lead passes on is recorded in the job's activity as passed on by the lead.

- While the lead blocks inside a job call (`wait`, or `background: false`), the MCP server sends `elicitation/create` so the lead's app shows its native input prompt and forwards the user's answer straight to the worker.
- For background jobs, the wake hook wakes the lead and the prompt appears when it calls `wait`. Answering first on the board or in the desktop app, or returning early from the call, withdraws the in-app prompt immediately.
- A `reply` to a request that is no longer pending says what became of it: approved, denied, declined, answered, or allowed for the whole job, by the user (the board, an app, or the prompt in the lead's app) or by the lead (a call with `lead_session`), and how long ago. A request that no reply settled was withdrawn: its turn moved on, ended or was cancelled, or the daemon restarted. The daemon keeps the last 500 in memory. Most such replies come from the lead answering what the user already answered on the board.
- Multiple waiting jobs prompt sequentially and skip any settled on the board meanwhile. If the prompt is dismissed, unsupported, or fails to show, `wait` returns distinct guidance so the lead asks in chat.
- **Deny** sends `decline` for Codex command and network approvals so the worker can continue the turn. Crew sends `cancel` when cancelling a request or denying terminal input (`writeStdin`). Codex 0.172's generated protocol confirms both decision values and the separate terminal-input kind (2026-11-25). The distinction between continuing and interrupting the turn comes from upstream Codex source at `cec14d27`.
  When Crew answers an approval with `cancel`, the interrupted job turn fails. The lead is notified of the action and who refused it. If Crew requested the interrupt to stop the turn, a late confirmation still records the cancellation or budget stop.
- Antigravity permission requests follow [role policy](sandbox.md), so only an engineer's non-edit actions reach the user. On macOS, an engineer's commands in a worktree do not reach the user either while the [confined server](sandbox.md#the-confined-server) is on and could start: Crew's sandbox holds them, so Crew allows them. On Windows the same holds once the user turns on the [sandboxed server](sandbox.md#the-sandboxed-server-on-windows). agy ends a turn when a request is rejected, often before the worker has written anything, and a rejection carries no reason. So when the lead declines a request, or role policy refuses one (an editor's `ls`, say), and the turn ends with no report, Crew sends the reason as the next prompt and the turn goes on. A role refusal is sent back at most twice per turn, so a worker that keeps trying the same thing ends with the refusal in its notes. Antigravity's questions arrive via `elicitation/create` form prompts (choices match by text or number, free text passes as written, and declining declines the form).

### Approvals the lead handles

When the user tells the lead to approve a job's requests ("approve everything for it"), the lead passes `approvals: "lead"` with the user's words in `approved_by_user`, on `delegate` or on `reply` for a running job. Crew takes over only if it finds those words in the user's recent messages in that lead session, as its hooks recorded them (the last five), or among words it already found there for an earlier job of the session, so a standing instruction covers the session's later jobs; the words found are kept in memory until the daemon restarts. A lead whose host records no prompts cannot take over. The board cannot set it.

From then on, each of the job's approval requests is marked `waiting.lead`: the user gets no desktop notification and no prompt in the lead's app, the board shows the request as "Lead is deciding" without buttons and leaves it out of Needs You, and the lead's status says to decide it. The lead approves what the task needs and declines the rest, and each approval is recorded in the job's activity as the lead's, as the user allowed. Questions still go to the user. `approvals: "user"` on `reply` hands the approvals back, and a request then waiting is put to the user.

Before this, the rule was that the lead never approves, and a lead the user told to approve everything had nowhere to put that: its `reply` raced the user's own answer on the board ("no longer pending") and the user ended up answering every request (2026-12-11). The user's recorded words are what lets the lead decide, not the lead's say-so.

### Antigravity approvals

The user answers Antigravity approvals one at a time and sees the full request fields and workspace. On Windows an engineer's command that only reads inside the job's directory does not reach the user (`readsOnly` in `adapters/antigravity.ts`): every part of its pipelines and `;`, `&&` and `||` chains is a cmdlet that reads, filters or formats (`Get-Content`, `Get-ChildItem`, `Select-String`, `Select-Object`, `Where-Object`, `Sort-Object`, `Measure-Object`, `Format-*`, `Get-Process`, `ConvertFrom-Json` and the like, with their aliases) or `git status`, `diff`, `log`, `show`, `rev-parse`, `ls-files`, `blame` or `grep` without options that write or run something; a script block only compares `$_` and its properties; and every literal stays inside the job's directory, so no `~`, `..`, other folder, network path, provider (`env:`, `HKLM:`) or variable other than `$PID`, `$true`, `$false` and `$null`. A cmdlet that opens paths may take them from the pipeline only when everything before it in that pipeline lists files, because text read from a file could name any path. The check fails on call and redirection operators, subexpressions, type literals, splatting, typographic quotes and dashes, a quoted part or constant joined to a bare word, and `ForEach-Object` (which calls a method by name). Commands that run the job's code, such as tests and builds, still ask: without a sandbox they could do anything. A command already asked about in the same turn says how many times (`Asked 3 times this turn.`), since a worker checking on a long run asks the same thing again and again; each still needs its own answer. Grants use only `allow_once`. Crew excludes `allow_always` and keeps sessions in `default` mode because `accept-edits` and `auto` skip per-edit path checks ([Antigravity's own settings](sandbox.md#antigravitys-own-settings)). Denials use `reject_once` when offered. Cancelling the job, ending the turn, or exiting the server cancels open requests. Since agy 1.6, agy also stops waiting on a permission request from a `self` subagent or a hidden `run_workflow` worker after 60 seconds and ends that tool call `failed`, sending no cancel (seen live with agy 1.6.1, 2026-12-21); Crew then removes the request from the user's queue (the next request, if any, comes forward) and refuses an answer to it as withdrawn.

### Claude worker approvals

A read-only Claude worker (a review, question or debate) stays in the manual mode: no OS sandbox holds it to reading, and automatic mode would let its commands write. A writable one runs in Claude Code's automatic mode (`--permission-mode auto`), the default most users pick, as a Codex worker runs with Codex's automatic reviewer. Claude Code then runs most actions without asking, edits and commands inside the job's folder among them, and its classifier refuses actions the task did not ask for. Each refusal reaches the lead as a REFUSED action (a `permission_denied` event whose `decision_reason_type` is `classifier`; other types, such as `--restricted` keeping a file tool inside the job, are noted as the job's limits), and the lead sends it back with `approved_by_user` as for Codex. The first retry is judged by the classifier again, with the user's words in the message; a second retry switches the session to the manual mode (`set_permission_mode`) for that turn, so each request reaches the user, and back to automatic for the next. The retry message is sent only once Claude Code confirms the switch, and a turn whose `init` reports another mode is stopped. A process relaunched with `--resume` may bring back the mode its session was saved in, so its first message also waits for a confirmed switch. Claude Code has 30 seconds to confirm a permission mode change before Crew stops the worker and fails the turn. Where the model or plan offers no automatic mode, Claude Code starts in the manual one, or refuses the switch to automatic: Crew lets the job go on there, since that only asks more, and notes it once. A message sent during a turn waits in Crew until that turn's result: Claude Code may read several queued sends in one turn, and a result's `queued_turn_count` cannot say whether a message still in the pipe was read, so one written early could run unseen after the job was reported done. In automatic mode the classifier also judges the `browser` tool, as it judges a command.

What automatic mode leaves to the host reaches Crew as a stream-json `can_use_tool` control request (`--permission-prompt-tool stdio`). With `--restricted` that includes every write to settings, git and tool-configuration files (checked on Claude Code 2.1.328). Crew allows its own read-only worker MCP tools, edits in the job's evidence directory, and, in a writable job, edits inside the job's folder outside `.git`. It refuses other edits, and brings every other request, such as a command in a read-only job or a manual turn that is not read-only, to the user as an approval. *Allow for This Job* covers the same command in the same folder. The event shapes were read from Claude Code 2.1.328's own code: it emits `permission_denied` only for a denial decided before asking the host, with `decision_reason_type` one of `rule`, `mode`, `subcommandResults`, `permissionPromptTool`, `hook`, `asyncAgent`, `sandboxOverride`, `workingDir`, `safetyCheck`, `classifier` or `other`. After a run of classifier refusals the action turns into an ask (`denialLimitFallback`), which reaches Crew as a `can_use_tool` request and so the user, for anything but an edit Crew allows. No live probe made the real classifier refuse: it took the task as the user's intent and allowed every harmless action asked for. A local stand-in for the API that refused a command did (Claude Code 2.1.349, 2026-12-18): the refusal, in the main thread and in a sub-agent (with its `agent_id`), arrived only as a `permission_denied` event, and no `can_use_tool` request followed it, so the prompts Claude Code 2.1.347 and 2.1.349 added for allowing a blocked action do not reach Crew. Since Claude Code 2.1.337, when automatic mode cannot check an action, the run ends with `is_error` and exit code 1 unless `CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR` is set. Crew deliberately leaves it unset: the turn fails with Claude Code's message, and the job keeps its session for `reply`. No probe reached that path (2026-12-11): when direct connections to the API were refused on 2.1.341, commands still ran and the turn ended without an error.

### Allow for This Job

- *Codex plugin tools:* Requests matching `Allow <who> to use "<target>"?` (such as Computer Use per-app prompts) offer *Allow for This Job* (`allow_for_job`) beside Approve and Deny. The grant uses the MCP server and message as its only keys. It stays in memory for the rest of that job, including its sub-agents and follow-ups, and expires on daemon restart. A different app, server, or job needs its own grant. Matching queued and later requests auto-approve and log to job activity.
- *Antigravity commands:* Simple engineer commands that reach the user (on macOS, only those of a job outside the [confined server](sandbox.md#the-confined-server), such as one that edits the user's directory in place) offer *Allow for This Job*, keyed by program, its first argument, and the request's working directory (`running "<program> <subcommand>" in <directory>`, or `the job workspace` when the request names none). The first argument must be a plain word. Later arguments may vary unless they contain an absolute path or a `..` path component, so `npm test` covers `npm test --watch` but not `npm test --prefix=/other` or `npm run lint`.

  Only non-MCP `execute` requests qualify. The input may hold one command field, an optional working-directory field, and the two fields agy 1.5 sends beside them (`WaitMsBeforeAsync`, `toolSummary`). The POSIX request recorded on 2026-11-21 used `cd <workspace> && <command>`, so a leading `cd` to a literal path supplies the working directory. A directory named by `cd` or a working-directory field must be absolute, with no `.` or `..` components or doubled slashes. Crew resolves it to a real directory when granting and matching, and shows the path as written. A symlink retargeted to a different directory prompts again.

  Shell operators (`;`, `&`, `|`, backticks, `<`, `>`, `()`, newlines), shell expansions (`$`, `~`, `{}`), leading variable assignments (`PATH=…`), directory-changing commands (`cd`, `pushd`, `popd`), shells, and programs that run another command (`sudo`, `env`, `xargs`, `nohup`, `timeout`, `find`, `ssh`, `osascript`, and the like) never get a grant. A grant for a command that runs workspace files (`npm test`, `make build`, `node script.js`) also covers what the worker later writes into them, since workspace edits need no approval. Windows commands get no grant. On Windows agy 1.5.28 runs a command in PowerShell 7 (`pwsh`) and sends it as `CommandLine`, beside `WaitMsBeforeAsync`, `toolSummary` and sometimes `NotificationTimeoutSeconds`, with no working directory field or `cd` (captured 2026-12-11). Most of its commands are pipelines and `;` chains, and PowerShell's own quoting, expansion and script blocks are not what the checks above model, so a grant would cover more than its label says. An engineer's job in a worktree can instead run its commands unasked in the [sandboxed server](sandbox.md#the-sandboxed-server-on-windows). The lead's status says when a waiting request offers no grant.

  Grants live in memory for the job and its follow-up turns. When the agy server restarts after being idle, it loses the grants and the user is asked again. Crew still answers each call with `allow_once`, so role policy checks every request. Read-only jobs get none.

### Automatic reviewer and refusals

Set `{"codex": {"approvalsReviewer": "user"}}` in `~/.crew/config.json` to send all Codex approvals straight to the user.

When `auto_review` denies or times out (`item/autoApprovalReview/completed`), the bridge records action fields (program/arguments, `cwd`, and MCP input recovered from the started item by `targetItemId`), omits environment fields, and caps free-form input at 4,000 characters, reasons at 2,000, and descriptions at 8,000. Missing reasons are labeled missing, and the bridge quotes generic messages as received. The lead checks whether the user's conversation request covers the refused action.

1. If it does, the lead calls `reply` with `approved_by_user` quoting the user's words. The bridge sends the user's recent recorded prompts plus the quote for one more automatic review. The lead session's hooks record those prompts, in Claude Code and in Codex; a Codex sub-agent's task and Crew's own queued note are not recorded as the user's (`claude.ts`).
2. If refused again on that retry turn, the same call runs the next turn with `approvalsReviewer: user` so the user decides, then returns to `auto_review` on later turns. “Again” means the preceding turn was itself a retry. An unrelated later refusal starts over with `auto_review`.
3. If the user's request does not cover it, the lead asks the user.

Crew sets `auto_review.circuit_break_action = "strict"`, which Codex 0.172 accepts (2026-11-25). In upstream Codex source at `cec14d27`, three consecutive denials or ten out of the last fifty trigger a circuit breaker. Codex sends `guardianWarning` and ends the turn as `interrupted`, attaching `tooManyDenials` in strict mode. Crew treats an interruption it did not request as a failure. When a circuit breaker stops the turn, Crew tells the lead and points to that turn's recorded refusals when available.

## App lead approvals

The daemon relays an [app lead’s requests](app-leads.md#hosts) to the board or app. For a separate worker request, the user answers in Needs You unless they gave the lead that job’s approvals.

## Questions to the lead

Each job receives a small per-job MCP server (`plugin/bridge/worker-mcp.ts`) with six tools and an optional peer rating tool.

| Tool | Does |
| --- | --- |
| `ask_lead` | Records a question (optional `blocks` and evidence `attachments`, max 20 questions per job) and returns at once so the worker keeps going |
| `lead_answers` | Returns newly arrived answers and open questions, waiting up to 600 seconds (`wait_seconds`) |
| `browser` | Starts a sandboxed headless Playwright server outside the worker's sandbox on macOS and returns its WebSocket endpoint |
| `siblings` | Lists other unfinished jobs in the same mission or project |
| `search` | Runs `git grep` inside the job's working tree (for workers that cannot run commands) |
| `recent_changes` | Shows the last 5 commits and latest diff for a path inside the working tree |
| `rate` | Offered only when `CREW_JOB_RATES` is set (`review` or `delegate`); submits the worker's peer rating ([peer ratings](roles.md#peer-ratings)) |

The worker waits in requests of at most two minutes against a single deadline. Each request includes the number of answers already shown so an answer arriving between requests wakes the worker even when another question remains open.

A new `ask_lead` question wakes the lead while the worker keeps running. The lead responds with `answer`, a separate tool from the flow for user approvals and user questions.

| Request | Body | From |
| --- | --- | --- |
| `POST /api/jobs/:id/questions` | `{ text, blocks?, attachments?, token }` | Worker MCP server |
| `GET /api/jobs/:id/questions?token=&wait=&answered=` | | Worker MCP server |
| `GET /api/jobs/:id/siblings?token=` | | Worker MCP server |
| `POST /api/jobs/:id/browser` | `{ token }` | Worker MCP server |
| `POST /api/jobs/:id/questions/:questionId` | `{ answer, attachments? }` | Lead |

The worker MCP server also calls `POST /api/jobs/:id/rating`. See the [endpoint table](daemon-api.md#endpoints) for its request body. The job's in-memory token is passed via an environment variable and never written to disk or sent to boards. Codex registers the server with `default_tools_approval_mode = "approve"` so `approvalPolicy: "never"` jobs can call it.

## Not verified

- Live restoration of an Antigravity session with the worker MCP server.
- A live `ask_lead` call from a Codex sub-agent thread.

## Tests

`test/codex-refusals.test.ts`, `test/antigravity.test.ts`, `test/mcp.test.ts`, and `test/questions.test.ts`.

Verified via `codex app-server` that `auto_review` approves a user-requested external deletion when the thread prompt authorizes it. The `denied` paths are covered by stub-server tests.

The worker MCP server was verified on Codex CLI 0.167.0 (read-only and writable jobs) and Antigravity CLI 1.5.5 (`polish` via ACP `mcpServers`).

## History

- 2026-12-21: Crew began removing a pending Antigravity request when its tool call ends (`failed` or `completed`). Since agy 1.6, agy stops waiting on a permission request from a `self` subagent or a hidden `run_workflow` worker after 60 seconds and ends that tool call `failed`, sending no cancel; before, the expired request stayed on the board and hid the main agent's next request behind it.
- 2026-11-24: A writable Claude worker moved from the manual mode to Claude Code's automatic mode. The first design kept every Claude worker manual because an automatic mode decides actions Crew never sees. Automatic mode is the default most Claude Code and Codex users pick, and Codex workers already run with Codex's automatic reviewer; Crew still sees each action in the stream, gets the classifier's refusals as `permission_denied` events, and sends the second retry of one to the user. Read-only jobs stayed manual, since no OS sandbox holds a Claude worker to reading.
- 2026-11-12–13: `auto_review` became the default.
- 2026-11-11: Approvals moved to the user. Live testing showed that Antigravity's `accept-edits` skipped workspace bounds, so Crew reverted to default mode.
