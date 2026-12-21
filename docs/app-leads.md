# App leads

An app lead is a Codex or Claude Code session that the daemon starts and drives when the user sends a command from a project's composer, on the board or in a desktop app. It leads like a session in a terminal: it loads the real Crew lead tools, plans, hands out jobs, reviews, and merges. The user follows it, answers its approvals, and replies to it in its detail panel. It replaces New Job, which started a single worker with no one to review or merge its work.

**Key files:** `plugin/bridge/leads.ts` (records, turns, news), `plugin/bridge/adapters/claude-lead.ts` and `codex-lead.ts` in the same folder (hosts), `daemon.ts` (routes), `plugin/roles/app-lead.md` (what the session is told), `plugin/board/src/Composer.tsx` and `LeadPanel.tsx`, and `native/Sources/Crew/ComposerView.swift` and `LeadPanelView.swift`. The approved layout is [research/app-lead-mock.html](../research/app-lead-mock.html).

## The lead record

- **Not a job.** A lead has its own record in `~/.crew/leads.json`. A job ends after its turn, fails on a daemon restart, and waits on only one named request; a lead goes idle and can continue its conversation across days. Only the Codex RPC and Claude stream-json plumbing is shared with the worker adapters. Crew keeps the 200 most recent entries per conversation and the 100 most recently released leads; pending messages and approvals stay until settled.
- **States.** `starting`, `working` (a turn is open), `waiting` (an approval is open), `idle`, `stopped` (released by the user), `failed` (the last turn could not run). Sending a message retries a failed lead, delivering any unread messages first. Stop leaves it failed. When the user allows notifications, the first approval a lead waits on and a failed turn each send one notification.
- **Missions.** The session opens its missions with the `mission` tool as any lead does, and they belong to it by session ID. Until it opens one, the board shows the lead's own card, titled with the first line of the user's message.

## Turns

An addressed [session message](session-messages.md) enters the same scheduled news turn as job news. It has no user prompt or job button of its own.

- **The daemon opens turns** on a user message or Crew news. News waits two seconds so jobs finishing together share a turn; if a news turn cannot start, Crew retracts the offer and backs off, from 30 seconds to 10 minutes.
- **Claude Code can open a turn** after a background task finishes. Crew records its responses and approvals in the conversation and waits for that turn to finish before sending a message or news. When a message crosses a task notification on the wire, Claude's result origin identifies which turn ended. Because a background sub-agent can also request approval between turns, Claude's approvals belong to the process rather than a turn, and the lead is `waiting` while any approval is open.
- **One waker.** A session the daemon owns is left out of every other wake path: `/api/lead/watch` gives it no watcher, its Stop hook is offered no news, and `CodexLeads` queues it no notes, because otherwise the same news would open two turns. A watcher also holds a `claude -p` process open after its turn (30 seconds in a check on Claude Code 2.1.346, 2026-12-12).
- **Receipts.** The news text carries its receipt, and the lead acknowledges it as any lead does. Completing a turn does not by itself acknowledge news, because it does not show that the lead acted on it.
- **Not the user's words.** Crew records user prompts only for messages the user sends; Crew news and Claude's background-task turns add no user prompt.
- **A message during a turn** joins a Codex turn with `turn/steer` and is queued for Claude's next turn.
- **State comes from the host's protocol,** not from hooks, because Codex runs hooks only after the user trusts them. On Claude Code, `SessionEnd` fires on every process exit and ends neither the lead nor its missions.
- **Restart.** A turn cut off by a daemon restart is resumed once, with a note telling the lead to check the working tree before continuing. If that resumed turn is cut off too, the lead moves to `failed` and waits for the user. A message from either cut-off turn stays queued until the host starts on it. If the lead failed, unread messages go out with the user's next message. A `working` or `waiting` lead, or one with a background task still running, keeps the daemon from replacing itself.

## Hosts

| | Codex | Claude Code |
| --- | --- | --- |
| Process | An app-server of its own, apart from the workers', which sets the variable that silences lead hooks | One `claude -p` with stream-json input, closed after 10 idle minutes once no sub-agent runs, then `--resume` |
| Session ID | `thread/start` returns the ID. Codex can resume a thread only after its first turn has started; before that, Crew starts a new thread instead | The daemon picks it with `--session-id` |
| Crew tools | `mcp_servers.crew` names this copy's lead server, with `CREW_HOME` and `CREW_PORT` | The installed plugin |
| Asks the user for | Anything outside its permissions profile: network, files outside the project | Commands its settings do not already allow, and edits outside the project |
| Model and effort | `thread/start` and `turn/start` | `--model`, `--effort` |

- **Approvals are the user's.** They come only from the board or a desktop app, never from the lead's own `reply` tool. Crew's own tools are allowed on both hosts. Claude's file tools may edit inside the project and read Crew's own plugin files without asking. Edits outside the project, under any `.git`, or to files that grant permissions, hooks, or servers (`.claude/settings*.json`, `.mcp.json`) go to the user. Codex's permissions profile includes the git write access needed for merging. It leaves `.codex` read-only in the project folder and in every folder above it up to the repository root. Crew declines a Codex file change that names no files. Each approval shows the whole command or every tool argument; requests over 64 KB are refused because they are too long to show before approving. A `reply` that tries to approve a worker request is refused unless the user put the lead in charge of that job's approvals; otherwise the user answers the worker directly in Needs You. *Allow for This Conversation* approves future runs of the same exact command.
- **Permissions match between hosts.** Claude Code runs in `default` mode, and Crew sends the first message only after the control protocol confirms `default`; if a later init reports another mode, Crew stops the process before approving any tool call. Claude's automatic mode is left for later.
- **The token.** The Codex profile denies `~/.crew/token`, while the Crew server—which runs outside the sandbox—still signs in with it (checked on Codex 0.177.1, 2026-12-12). Because Claude Code has no sandbox, a deny rule blocks its file tools from that file, and any command that would read it goes to the user.
- **Merging.** Because a linked worktree's `.git` is a file, the Codex profile grants write access to the repository's real git directories (`git rev-parse --absolute-git-dir` and `--git-common-dir`).
- **Codex trusts the project.** Starting a thread that can write makes Codex add the project to `~/.codex/config.toml` as trusted, unless the file already has an entry for it. The user's own Codex sessions there then load the project's `.codex` settings (the entry was seen on Codex 0.177.1, macOS and Windows, 2026-12-12).
- **Questions.** The structured question and plan-mode tools are off. The lead asks in its message and ends its turn, and the user answers in the panel.
- **Going on elsewhere.** *Continue in Terminal* releases the session and returns the `codex resume` or `claude --resume` command; from then on it is an ordinary session, woken the ordinary way. A release during a turn is refused.

## HTTP

`:id` is the lead's `ld-…` ID. All routes need the secret or a board credential unless marked.

| Route | Body | Answer |
| --- | --- | --- |
| `POST /api/leads` | `{requestId, project, host, model?, effort?, text, images?}` | The lead. The same `requestId` returns the lead it already started |
| `GET /api/leads/:id` | | The lead with `entries` |
| `POST /api/leads/:id/messages` | `{requestId, text, images?}` | The lead |
| `POST /api/leads/:id/decide` | `{approvalId, decision: "approve" \| "deny" \| "allow_for_lead", message?}` | The lead. `message` is passed on with a denial to Claude Code; Codex has no field for it. 409 when the approval is no longer open |
| `POST /api/leads/:id/stop` | | Interrupts the turn and denies open approvals; the lead ends idle, or stays failed if its last turn failed |
| `POST /api/leads/:id/release` | | `{lead, command}` |
| `POST /api/lead-default` | `{host, model?, effort?}` | The saved default |
| `POST /api/projects/open` (secret only) | `{path}` | `{project}`, after which the daemon knows the folder |

- `project` must be one the daemon knows, as elsewhere. Only a desktop app, which holds the secret and has a folder picker, can add one.
- `images` holds up to four `{name, type, data}` objects with base64 PNG, JPEG, GIF, or WebP data. `POST /api/leads` and `POST /api/leads/:id/messages` accept bodies of up to 20 MB.
- `GET /api/state` and the first stream frame add `openedProjects` (paths opened with `/api/projects/open`), `leads`, `leadDefault` (null until the user has chosen), and `leadHosts`. Each host has `available`, `models` (each with `id`, `name`, and `efforts`), and an optional `defaultModel` matching an ID in `models`. Optional `defaultEffort` on the host and each model gives the effort used when none is picked.
- The daemon asks each host without starting a turn. Codex uses `config/read` for the configured model and effort and `model/list` for the defaults. Claude Code reports the applied model and effort in `get_settings`; the model must match a listed choice ID or resolve to the same model as a single listed choice (protocol references checked 2026-12-21).
- Claude's model IDs, display names, order, and supported efforts come from Claude Code's `initialize` response (verified 2026-12-15), and the same process reads their default efforts. The `default` and overflow entries are left out, and only efforts Crew accepts are offered; Haiku, Sonnet, and Opus stand in until Claude Code answers or when it lists none.
- The stream sends `lead` (a lead without entries), `leadEntry` (`{id, entry}`, sent again with the same `seq` when an entry changes), `leadDefault`, `leadHosts`, and `openedProjects` (the whole list).

```ts
interface AppLead {
  id: string; requestId: string;
  project: string; root: string;
  host: 'codex' | 'claude';
  model?: string; effort?: string;                  // as the user chose; absent means the host's own default
  resolvedModel?: string; resolvedEffort?: string;  // as the host reports
  session: string | null;
  title: string;
  state: 'starting' | 'working' | 'waiting' | 'idle' | 'stopped' | 'failed';
  phase: string;                                    // what it is doing now, one line
  latest: string;                                   // first line of its last message
  error?: string;
  approvals: { id: string; tool: string; detail: string; reason?: string; at: number; canAllowForLead: boolean }[];
  startedAt: number; activeAt: number; turns: number;
}
type LeadEntry = { seq: number; at: number } & (
  | { kind: 'user'; text: string; images?: number; queued?: boolean }
  | { kind: 'lead'; text: string }
  | { kind: 'crew'; text: string; jobs: string[] }  // news that opened a turn
  | { kind: 'approval'; approvalId: string; tool: string; detail: string; decision?: 'approved' | 'denied' | 'allowed' | 'expired' }
  | { kind: 'error'; text: string });
```

## Interface

- **Composer.** It floats at the bottom center of Overview, with the page scrolling beneath it. When idle, it is one line with **+** and Send; focus, a draft, or an open menu expands it and shows the project and lead chips. It replaces the New Job button; **N** focuses it from any page.
- **Project chip.** A project's page names that project. Under All Projects the user picks one, and the desktop apps add *Open Folder…*.
- **Lead chip.** It picks the host, model, and effort. When the host identifies its default model, the picker labels that model *Default* and the summary shows its name. Selecting that row leaves the model up to the host, so the saved choice follows future changes to the host's default. When the default is unknown, the picker offers a separate *Default model* row. The effort bar uses the named model's levels and default effort, falling back to the host's default effort for the default row. With an unknown model, it offers the levels common to all listed models. The last choice becomes the default. On first use nothing is picked for the user: the chip says *Choose Lead*, and Send opens the picker, because the choice decides whose usage the command spends.
- **The + menu.** *Add Images…*, *Quick Question* (a read-only worker, no lead), and *Add to Instructions*. The last two turn the lead chip into a removable chip naming that mode.
- **Mission cards** stay compact: who leads, with its model, and the lead's latest line. No card has a reply field.
- **Lead panel.** Clicking the card of a mission owned by an app lead opens the lead in the detail panel (where job details open), with Conversation, Plan, and Jobs. Conversation holds the thread, approval cards, and the reply field. While the panel is open, the composer centers in the space left beside it. Approvals also appear in Needs You.
- A lead that a terminal or desktop session started has no panel: its conversation is in its own app.

## Not verified

- Everything above on Windows.
- Claude Code's `--settings` deny rule against commands other than its own file tools.

## Tests

`test/leads.test.ts` exercises the daemon over HTTP, its route handlers, and both lead protocols with fake CLIs. It covers request retries across restart, news delivery and release, mode checks, approval decisions, Claude resume, and interrupted-turn recovery.

## History

- 2026-12-12: Confirmed that Claude Code 2.1.346 responds to the permission control request before it emits the first turn's init.
- 2026-12-12: Design settled after a three-round debate with Codex and a layout the user approved. Both hosts were tried against a daemon of their own (Claude Code 2.1.346, Codex 0.177.1): a chosen session ID, resume, relayed approvals, and `mission` from Claude; `mission`, a commit, and a refused read of the token from Codex. The debate proposed one Claude process per turn, which became a process that closes when idle—like a worker's—because ending the process with the turn would also end its background sub-agents.
