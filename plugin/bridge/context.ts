import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOME } from './config.ts';
import { projectRoot } from './git.ts';
import { leadContext, loadFailure } from './instructions.ts';

/**
 * SessionStart and SubagentStart hook: gives a Claude session the same shared instructions the
 * workers get with each job. It runs again after compaction, which may have dropped the earlier copy.
 * It reads the files itself, so it works before the daemon is up.
 */

/**
 * Subagents that only search and read: the shared instructions are notes for building, running, and checking,
 * so these subagents would carry them unused. The self-reviewer runs checks and the app, so it keeps them.
 */
const READERS = new Set(['Explore', 'Plan', 'claude-code-guide', 'web-fetch']);

/** The hook's JSON output for this input, or '' when it has nothing to add. The lead's MCP server answers SubagentStart with it too. */
export async function sharedContext(input: { hook_event_name?: string; agent_type?: string; cwd?: string }): Promise<string> {
  const event = input.hook_event_name ?? 'SessionStart';
  let additionalContext: string;
  try {
    if (event === 'SessionStart' && process.env.CREW_APP_LEAD) return '';
    if (event === 'SubagentStart' && READERS.has(input.agent_type ?? '')) return '';
    const cwd = input.cwd ?? process.cwd();
    // Same lookup as a worker job, so the lead and the workers are given the same files.
    additionalContext = leadContext(HOME, (await projectRoot(cwd)) ?? process.env.CLAUDE_PROJECT_DIR ?? cwd);
  } catch (err) {
    additionalContext = loadFailure(err);
  }
  return additionalContext ? JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext } }) : '';
}

// Node resolves links in a module's URL but not in argv, and the plugin folder may be reached through one.
const real = (file: string) => {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
};

if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  let input = {};
  try {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    input = JSON.parse(raw);
  } catch (err) {
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: loadFailure(err) } }));
    process.exit(0);
  }
  const output = await sharedContext(input);
  if (output) console.log(output);
}
