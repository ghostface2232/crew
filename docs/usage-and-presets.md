# Usage, presets, and tiers

Crew reads agent quota and uses it to advise the lead who should take a role. Presets set effort and model ceilings globally or per mission, and tiers select a model family for a job.

**Key files:** `plugin/bridge/usage.ts`, `config.ts`, `tiers.ts`, `jobs.ts`, and `mcp.ts`. See [roles.md](roles.md#role-assignments) for configured holders, [missions.md](missions.md) for mission state, and [daemon-api.md](daemon-api.md) for usage and preset routes.

## Usage status

| Status | Means |
| --- | --- |
| `ok` | Room to spare |
| `tight` | 15% or less of the window is left; returns to `ok` once 30% is left (hysteresis prevents flapping) |
| `exhausted` | Nothing left (`usedRatio >= 0.999`), or a job just failed on this agent's usage limit |
| `stale` | AgentGauge's reading is older than 45 minutes |
| `unknown` | No reading: AgentGauge is absent, signed out, or uses an unknown cache format |

A provider's status equals its tightest account-wide window. Single-model windows (`group` set) report their own status without deciding the provider's.

Antigravity checks both account-wide windows (when present) and the configured model's family: every word of a family name must appear in the model name (`/` separates alternatives, such as `Claude/GPT`), so non-Argon Gemini matches `Gemini` over `Gemini 4 Argon`. Without a configured model, account-wide windows decide if present. When neither a model nor account-wide windows are available, or if no family matches, the tightest family decides because jobs cannot switch models.

The board classifies each window by remaining quota. Routing also considers how soon quota resets. It ignores recent burn because a pace projection once marked Codex `tight` with 57% of its weekly quota left. Usage readings retain `projectedExhaustion` for compatibility.

On the board, a provider that is `stale`, `unknown`, or `exhausted` by a reported limit shows that status on its account-wide gauges instead of each window's own. When Antigravity reports no account-wide window, both the board and the app show its Gemini five-hour and weekly windows.

## Where usage comes from

| Source | Used for | Freshness |
| --- | --- | --- |
| AgentGauge's `usage-cache.json` | Every agent's windows | As AgentGauge polls: 3 to 10 minutes, stretching to 30 while the user is away |
| AgentGauge's `usage-history.db` | Last 90 minutes of samples per window, for `projectedExhaustion` | Same |
| Codex's own rate limits (`account/rateLimits/*` on `app-server`) | Codex, whenever newer than AgentGauge's reading | Live while a Codex job runs |
| A job failing on a usage limit | Marks that agent `exhausted` immediately | Lifted by a newer reading showing room in all deciding windows ([usage status](#usage-status)), or after 5 hours |

Codex's live `account/rateLimits/read` and `account/rateLimits/updated` readings display on the board and supplement AgentGauge for `route` whenever newer than AgentGauge's cache.

Both AgentGauge files open read-only. Crew holds no credentials and makes no provider requests. Two cache formats are supported: macOS (version 1 in `~/Library/Application Support/AgentGauge`) and Windows (version 4 in `%APPDATA%\Gauge`). Windows PascalCase tool names and ID-less window names (`Claude`, `Weekly`) normalize to macOS spelling, and SQLite history queries ignore case (`COLLATE NOCASE`) so Codex readings match on both platforms. Signed-out tools are skipped. On unsupported platforms or unknown versions, agents report `unknown` and roles run as assigned.

Stale and unknown readings never move work: `route` keeps the assigned holder and notes that usage is unknown only when the work stays with a worker, not the lead.

G2 (`--json` output) and G3 (activity signal and threshold hook) remain open in AgentGauge. Until G3 lands, AgentGauge slows polling during unattended runs, so Claude usage can go `stale`. Codex has its live supplement, and Claude and Antigravity fall back to limit failures. See the [AgentGauge integration notes](../research/agentgauge-integration.md).

## Routing

`route` assigns work only to a role's configured holders or the lead. It treats a `tight` window as `ok` when its reset is within 15 minutes or 10% of the window's duration, whichever is longer (15 minutes if no duration is recorded). All applicable `tight` windows must meet their own threshold for the holder to count as `ok`, and the reason includes the reset time.

Among usable workers, routing prefers Antigravity for `polish` and Codex for other roles, placing Claude last among workers. Cross-checks (`review`, `verify`, `debate`) and wording (`polish`) go to a worker first. For worker selection in the table below, a holder that is not `tight` or `exhausted` comes before one that is, and a `tight` holder comes before an `exhausted` one; the `exhausted` column applies only when every usable holder is `exhausted`. Within the same usable status (`ok` or `tight`), a holder drops behind its peers if its longest applicable window has less than half the quota expected under even spending—for example, with 80% of the window's time left, the tie-breaker applies below 40% quota remaining. This tie-breaker never changes the holder's status, and an `unknown` or `stale` reading keeps its place in the preference order.

When the lead holds `delegate`, `refactor`, or `release` alongside usable, non-`exhausted` workers, `route` assigns the lead with those workers as alternatives: the lead chooses per piece whether to hand it to a listed worker, do it itself, or use a subagent. If the lead is `tight` or `exhausted` and a worker has room, `route` assigns that worker; an `exhausted` lead hands the piece even to a `tight` worker (when both lead and workers are `tight`, the lead still chooses per piece). Each `tight` alternative is named in the reason, and one that also holds `review` gets a note to keep its usage for the cross-review. If no usable worker is non-`exhausted`, the lead does the work itself. A job call that omits `agent` still starts a worker when one is available.

When the lead's own agent holds `fix` (the default, where both Codex and Claude hold it), routing keeps fixing with the lead to triage and decide whether to fix the findings itself or share them with a worker—considering sharing first when there is a lot to fix—and hands the fix to a worker with room only when the lead is short. An `exhausted` lead hands it even to a `tight` worker; otherwise, if no worker has room, the lead fixes it itself. When only workers hold `fix`, the table below applies.

A `review`, `verify`, or `debate` goes to an available configured holder, including one with `tight` quota. If all usable holders are `exhausted` and every exhausted deciding window on the selected holder resets within 30 minutes, the lead runs the cross-check after the last reset: the holder keeps the work, `deferUntil` gives that reset time, and `degraded` stays `false` (otherwise the `exhausted` column below applies).

| Kind | Holder `tight` | Holder `exhausted` |
| --- | --- | --- |
| `delegate`, `refactor` | If the lead holds the role, it chooses per piece (or hands off if `exhausted`); otherwise, the lead takes the work unless also short | Lead takes the work |
| `release` | As `delegate` | Lead prepares the release itself and publishes/deploys nothing |
| `fix` | Lead takes the work unless the lead is also short | Lead fixes findings itself |
| `review` | Still the holder, one round | Lead repeats its self-review; `degraded` |
| `verify` | Still the holder, one round | Lead runs the app in its own self-review; `degraded` |
| `debate` | Still the holder, one or two rounds | Lead decides alone and notes debate was skipped; `degraded` |
| `polish` | Deferred until reset; lead makes urgent wording fixes | Same |
| `lead` | The lead keeps to planning/merging and hands more implementation to the engineer | Still the lead (`degraded`): finish the current step if the engineer has room, else stop, and tell the user the lead is out of usage (no other agent can lead this session) |

Each role maps explicitly to a policy (`build`, `review`, `debate`, or `polish`) in `route()`, so a new role cannot fall through to another's.

A Codex lead asks with `lead=codex`. "The lead" in the table means that session, and an assignee or fallback that is the lead's own agent (`claude` for a Claude lead, `codex` for a Codex lead) means "you, the lead". A role the lead's own agent holds is the lead's own work ("Codex holds the role: do the work yourself"), and under a Codex lead `claude` is a worker judged by Claude's own usage.

## Presets

`preset` in `~/.crew/config.json` is `economy`, `balanced`, or `best` (unset by default). A role setting overrides the preset, and the preset overrides the agent's global config.

| Preset | Codex and Claude effort | Lead's subagents | Worker tier cap (`maxTier`) |
| --- | --- | --- | --- |
| `economy` | `low` | `haiku`, `sonnet` at most (`subagentMax`) | `standard` |
| `balanced` | `medium` | `sonnet` | none |
| `best` | `high` | lead's own model (`inherit`) | none |

`subagentModel` and `subagentMax` name Claude models, so a Codex lead is told to keep its subagents on its own model under every preset.

Under `economy`, `maxTier: "standard"` caps worker models at the `standard` tier (Sol for Codex, Helium for Antigravity, Sonnet for Claude): a larger model the lead names is lowered to it, while the lead may still set a custom effort per job.

Built-in presets name no worker models because account availability differs. Customize a preset's `codex`, `claude`, or `antigravity` `model` and `effort` under `presets`:

```json
{
  "preset": "best",
  "presets": { "best": { "codex": { "model": "gpt-6.1-sol" } } }
}
```

### Presets per mission

A mission's `preset` overrides the global preset for jobs started under it. Role models and efforts still win. The lead passes `preset` to `mission` only when the user names one and never picks one itself. Users can also change it from the mission menu on the board or in the app. Changes apply to new jobs. Each job records `Job.preset` at start and keeps its preset and model across follow-ups.

The preset belongs to the work, not the card. Stopping tracking on the board keeps the mission ID (`costMission`) and preset on new jobs until the lead finishes the mission or opens another. A job naming an unknown mission fails once with no fallback to the global preset. After an MCP server restart, the next job or `route` reads the session's open mission from the daemon. If the mission closed while the MCP server was down, the lead keeps the preset and leaves the card closed. Because session instructions are fixed at start, `mission` and `route` replies state the active preset and subagent cap.

### Tiers

The lead sets `model` and `effort` separately on a job (`delegate`, `review`, `polish`, `debate`), within the agent picked by `route` or `agent`. Tiers are internal: they rank model families for a preset's `maxTier` cap and choose the default model when neither the lead nor the user set one (`light` for read-only questions, `standard` otherwise) ([tiers.ts](../plugin/bridge/tiers.ts)).

| Tier | Codex | Antigravity | Claude worker |
| --- | --- | --- | --- |
| `fast` | Luna | Helium | `haiku` |
| `light` | Terra | Helium | `haiku` |
| `standard` | Sol | Helium | `sonnet` |
| `frontier` | Astra | Neon | `opus` |

A family name passed as `model` must be the full family name in any case (`"Astra"`); it runs that family's newest model and is capped at its tier. Passing another agent's family is refused with a list of this agent's families. Any other value is treated as an exact model ID. When a preset cap lowers a named model, or lets an exact ID through because it cannot rank it, the job's notes say so.

Tiers name model families, not versions. For Codex, Crew picks the newest unhidden model in that family from `$CODEX_HOME/models_cache.json` (falling back to Codex's default). For Antigravity, Crew matches the session's offered model list (skipping orchestrators) and falls back to the agent's default. Because Antigravity element names do not encode rank, families are mapped manually. `Helium` holds the lower three tiers and `Neon` holds `frontier`. The displaced `Argon` and `Hydrogen` (replaced by Helium on 2026-12-21, which Google released as matching Hydrogen at lower cost) stay recorded in `FORMER_FAMILIES` so explicit models of either still run and preset caps still lower them.

- **Model precedence:** job `model`, configured model (role, preset, or `codex.model`/`antigravity.model`/`claude.model`), then the default tier.
- **Effort precedence:** job `effort`, role or preset `effort`, the agent's own setting (`codex.effort`, `claude.effort`), then `medium` for Codex. The model never sets effort. Under `economy`, jobs stay `low` unless the lead overrides `effort`. Antigravity takes `effort` only from the job, role, or preset (mapped to `thought_level`).

## Tests

`test/usage.test.ts`, `test/settings.test.ts`, and `test/tiers.test.ts`. The macOS cache was checked against AgentGauge 0.8.2 and the Windows cache against a live install.

## History

- 2026-12-01: Dropped `tier` from the lead's job tools; the lead now names `model` and `effort` separately, keeping tiers internal for preset caps and default models. A lead mixed up tier, family name, and exact ID (it asked for Astra with `tier: "standard"` and got Sol), and naming a family raised effort with it. A family name does not pick the holder, so `route`'s usage-based choice holds, and an exact ID the cap cannot rank still runs, with a note, instead of being refused.
- 2026-11-16: Added Windows Gauge usage files as part of bridge parity, verified on Windows 11 with Codex CLI 0.166.0 and Git for Windows 2.53.
