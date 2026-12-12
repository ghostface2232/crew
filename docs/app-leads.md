# App leads

An app lead is a Codex or Claude Code session that the daemon starts and drives because the user typed a command in a project's composer, on the board or in a desktop app. It leads like a session in a terminal: it loads the real Crew lead tools, plans, hands out jobs, reviews, and merges. The user follows it, answers its approvals, and replies to it in its detail panel. It replaces New Job, which started a single worker with no one to review or merge its work.

**Key files:** `plugin/bridge/leads.ts` (records, turns, news), `plugin/bridge/adapters/claude-lead.ts` and `codex-lead.ts` in the same folder (hosts), `daemon.ts` (routes), `plugin/roles/app-lead.md` (what the session is told), `plugin/board/src/Composer.tsx` and `LeadPanel.tsx`, and `native/Sources/Crew/ComposerView.swift` and `LeadPanelView.swift`. The approved layout is [research/app-lead-mock.html](../research/app-lead-mock.html).

## The lead record

- **Not a job.** A lead is a record of its own in `~/.crew/leads.json`. A job ends when its turn ends, is marked failed by a daemon restart, and waits only on one named request; a lead goes idle and takes up its conversation again for days. Only the Codex RPC and Claude stream-json plumbing is shared with the worker adapters. Crew keeps 200 recent entries per conversation and the 100 most recently released leads. Pending messages and approvals stay until settled.
- **States.** `starting`, `working` (a turn is open), `waiting` (an approval is open), `idle`, `stopped` (released by the user), `failed` (the last turn could not run; a message tries again, after any the agent never read).
- **Missions.** The session opens its missions with the `mission` tool as any lead does, and they belong to it by session ID. Until it opens one, the board shows the lead's own card, titled with the first line of the user's message.

## Turns

- **The daemon opens turns** on a user message or Crew news. News waits two seconds so that jobs ending together share a turn, and a turn that cannot start gives its offer back and backs off, from 30 seconds to 10 minutes.
- **Claude Code can open a turn** after a background task finishes. Crew records its responses and approvals in the conversation and waits for it to finish before sending a message or news. When a message crosses a task notification on the wire, Claude's result origin identifies which turn ended. A background sub-agent also asks for approvals between turns, so Claude's approvals belong to its process rather than to a turn, and the lead is `waiting` while one is open.
- **One waker.** A session the daemon owns is left out of every other wake path: `/api/lead/watch` gives it no watcher, its Stop hook is offered no news, and `CodexLeads` queues it no notes. Otherwise the same news would open two turns. A watcher also holds a `claude -p` process open after its turn (30 seconds in a check on Claude Code 2.1.346, 2026-12-12).
- **Receipts.** The news text carries its receipt, and the lead acknowledges it as any lead does. A turn that ended well does not acknowledge news, since it does not show that the lead acted on it.
- **Not the user's words.** Crew records user prompts only for messages the user sends. News and Claude's background task turns add no user prompt.
- **A message during a turn** joins a Codex turn with `turn/steer` and is queued for Claude's next turn.
- **State comes from the host's protocol,** not from hooks, which Codex runs only once the user trusts them. A Claude Code `SessionEnd` comes with every process exit and ends neither the lead nor its missions.
- **Restart.** A turn cut off by a daemon restart is resumed once, with a note telling the lead to check the working tree before it goes on. If that turn is cut off too, the lead is `failed` and waits for the user. A working or waiting lead keeps the daemon from replacing itself.

## Hosts

| | Codex | Claude Code |
| --- | --- | --- |
| Process | An app-server of its own, apart from the workers', which sets the variable that silences lead hooks | One `claude -p` with stream-json input, closed after 10 idle minutes once no sub-agent runs, then `--resume` |
| Session ID | `thread/start` returns it | The daemon picks it with `--session-id` |
| Crew tools | `mcp_servers.crew` names this copy's lead server, with `CREW_HOME` and `CREW_PORT` | The installed plugin |
| Asks the user for | Anything outside its permissions profile: network, files outside the project | Commands its settings do not already allow, and edits outside the project |
| Model and effort | `thread/start` and `turn/start` | `--model`, `--effort` |

- **Approvals are the user's.** They come only from the board or an app, never from the lead's own `reply` tool. Claude Code's project file tools can edit inside the project. Edits outside the project, under `.git`, and to the files that give the lead permissions, hooks, or servers of its own (`.claude/settings*.json`, `.mcp.json`) go to the user on Claude Code; Codex's profile includes the git write access needed for merging and leaves `.codex` read-only. An approval shows the whole command or every argument of the tool, and one too long to show (64 KB) is refused. Crew's own tools are allowed. A `reply` that tries to approve a worker request is refused unless the user put the lead in charge of that job's approvals. The user can answer the worker directly in Needs You. *Allow for This Conversation* covers the same exact command again.
- **Permissions match between hosts.** Claude Code runs in its `default` mode, and Crew sends the first message only after the control protocol confirms `default`. A process whose subsequent init reports another mode is stopped before Crew approves any tool call. Its automatic mode is left for later.
- **The token.** The Codex profile denies `~/.crew/token` while the Crew server, which runs outside the sandbox, still signs in with it (checked on Codex 0.177.1, 2026-12-12). Claude Code has no sandbox, so a deny rule covers its file tools and a command that would read the file goes to the user.
- **Merging.** The Codex profile gives write access to the repository's real git directories (`git rev-parse --absolute-git-dir` and `--git-common-dir`), since a linked worktree's `.git` is a file.
- **Questions.** The structured question and plan-mode tools are off. The lead asks in its message and ends its turn, and the user answers in the panel.
- **Going on elsewhere.** *Continue in Terminal* releases the session and gives the `codex resume` or `claude --resume` command. From then on it is an ordinary session, woken the ordinary way. A release during a turn is refused.

## HTTP

`:id` is the lead's `ld-…` ID. All routes need the secret or a board credential unless marked.

| Route | Body | Answer |
| --- | --- | --- |
| `POST /api/leads` | `{requestId, project, host, model?, effort?, text, images?}` | The lead. The same `requestId` returns the lead it already started |
| `GET /api/leads/:id` | | The lead with `entries` |
| `POST /api/leads/:id/messages` | `{requestId, text, images?}` | The lead |
| `POST /api/leads/:id/decide` | `{approvalId, decision: "approve" \| "deny" \| "allow_for_lead", message?}` | The lead. 409 when the approval is no longer open |
| `POST /api/leads/:id/stop` | | Interrupts the turn, denies open approvals, and leaves the lead idle |
| `POST /api/leads/:id/release` | | `{lead, command}` |
| `POST /api/lead-default` | `{host, model?, effort?}` | The saved default |
| `POST /api/projects/open` (secret only) | `{path}` | `{project}`, after which the daemon knows the folder |

- `project` must be one the daemon knows, as elsewhere. Only a desktop app, which holds the secret and has a folder picker, can add one.
- `images` holds up to four `{name, type, data}` with base64 PNG, JPEG, GIF, or WebP data. These two routes accept bodies of up to 20 MB.
- `GET /api/state` and the first stream frame add `openedProjects` (paths opened with `/api/projects/open`), `leads`, `leadDefault` (null until the user has chosen), and `leadHosts`: `{codex: {available, models}, claude: {available, models}}` with each model's `id`, `name`, and `efforts`. `defaultEffort`, on a host for its default model and on each model, is what runs when no effort is picked: the daemon asks each host without a turn (Codex `config/read` and `model/list`, Claude Code `get_settings`), so the user's own settings count. It is absent until a host has answered.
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

- **Composer.** It floats at the bottom center of a project's Overview, with the page scrolling under it. Idle, it is one line with **+** and Send. Focus, a draft, or an open menu expands it and shows the project and lead chips. It replaces the New Job button; **N** focuses it from any page.
- **Project chip.** A project's page names that project. Under All Projects the user picks one, and the desktop apps add *Open Folder…*.
- **Lead chip.** It picks the host, model, and effort. Effort is a bar with one stop per level the model takes, which shows the host's own default until one is picked. The last choice becomes the default. On first use nothing is picked for the user: the chip says *Choose Lead*, and Send opens it, because the choice decides whose usage the command spends.
- **The + menu.** *Add Images…*, *Quick Question* (a read-only worker, no lead), and *Add to Instructions*. The last two turn the lead chip into a removable chip naming that mode.
- **Mission cards** stay compact: who leads, with its model, and the lead's latest line. No card has a reply field.
- **Lead panel.** A click on the card of a mission an app lead owns opens the lead where a job's details open, with Conversation, Plan, and Jobs. Conversation holds the thread, approval cards, and the reply field. While the panel is open, the composer centers in the space left beside it. Approvals are also in Needs You.
- A lead that a terminal or desktop session started has no panel: its conversation is in its own app.

## Not verified

- Everything above on Windows.
- Claude Code's `--settings` deny rule against commands other than its own file tools.

## Tests

`test/leads.test.ts` exercises the daemon over HTTP, its route handlers, and both lead protocols with fake CLIs. It covers request retries across restart, news delivery and release, mode checks, approval decisions, Claude resume, and interrupted-turn recovery.

## History

- 2026-12-12: Confirmed that Claude Code 2.1.346 responds to the permission control request before it emits the first turn's init.
- 2026-12-12: Design settled after a three-round debate with Codex and a layout the user approved. Both hosts were tried against a daemon of their own (Claude Code 2.1.346, Codex 0.177.1): a chosen session ID, resume, relayed approvals, and `mission` from Claude; `mission`, a commit, and a refused read of the token from Codex. The debate proposed one Claude process per turn. It became a process that closes when idle, as a worker's does, since ending it with the turn would also end its background sub-agents.
