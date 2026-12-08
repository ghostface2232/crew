// Measures what Claude Code lead sessions spent themselves for the Crew work they delegated, from local transcripts.
// Compare two date ranges to see whether a change to the lead's instructions moved the lead's own cost.
// Claude Code leads only: Codex lead transcripts have another format. Sub-agent turns are left out, since they
// do not grow the lead's context.
//
//   node scripts/lead-cost.mjs [--since 2026-11-11] [--until 2026-12-07] [--root ~/.claude/projects]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const arg = (name, fallback) => {
  const at = process.argv.indexOf(name);
  return at < 0 ? fallback : process.argv[at + 1];
};
const root = arg('--root', path.join(os.homedir(), '.claude', 'projects'));
const since = arg('--since', '0000');
const until = arg('--until', '9999');
const EDITS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const DELEGATIONS = /^mcp__plugin_crew_crew__(delegate|review|polish|debate)$/;
// One transcript line can hold a whole pasted file; past this it is not a turn worth parsing.
const MAX_LINE = 5e7;

async function measure(file) {
  const r = { file, first: null, calls: 0, cacheRead: 0, output: 0, edits: 0, delegations: 0 };
  for await (const line of readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })) {
    if (line.length > MAX_LINE || !line.includes('"assistant"')) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type !== 'assistant' || e.isSidechain || !e.message?.usage) continue;
    r.first ??= e.timestamp;
    r.calls++;
    r.cacheRead += e.message.usage.cache_read_input_tokens ?? 0;
    r.output += e.message.usage.output_tokens ?? 0;
    for (const c of e.message.content ?? []) {
      if (c.type !== 'tool_use') continue;
      if (EDITS.has(c.name)) r.edits++;
      if (DELEGATIONS.test(c.name)) r.delegations++;
    }
  }
  return r;
}

const sessions = [];
for (const project of fs.readdirSync(root)) {
  const dir = path.join(root, project);
  if (!fs.statSync(dir).isDirectory()) continue;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue;
    const r = await measure(path.join(dir, name));
    // A session belongs to the range it started in.
    if (r.delegations > 0 && r.first >= since && r.first < until) sessions.push({ ...r, project, session: name.slice(0, 8) });
  }
}
sessions.sort((a, b) => a.first.localeCompare(b.first));

const k = (n) => `${Math.round(n / 1000)}k`;
console.log('started           session   calls  deleg  calls/deleg  edits/deleg  cache read/call  project');
for (const s of sessions) {
  console.log(s.first.slice(0, 16), ' ', s.session, String(s.calls).padStart(6), String(s.delegations).padStart(6),
    (s.calls / s.delegations).toFixed(1).padStart(12), (s.edits / s.delegations).toFixed(2).padStart(12), k(s.cacheRead / s.calls).padStart(16), '', s.project);
}
if (!sessions.length) {
  console.log('No lead session in this range delegated Crew work.');
  process.exit(0);
}
const sum = (key) => sessions.reduce((a, s) => a + s[key], 0);
const perSession = sessions.map((s) => s.calls / s.delegations).sort((a, b) => a - b);
console.log(`\n${sessions.length} sessions, ${sum('delegations')} delegations, ${sum('calls')} lead calls`);
console.log(`lead calls per delegation: ${(sum('calls') / sum('delegations')).toFixed(1)} overall, ${perSession[Math.floor(perSession.length / 2)].toFixed(1)} median per session`);
console.log(`lead edits per delegation: ${(sum('edits') / sum('delegations')).toFixed(2)}`);
console.log(`cache read per call: ${k(sum('cacheRead') / sum('calls'))}, ${(sum('cacheRead') / 1e9).toFixed(2)}B in all; output ${(sum('output') / 1e6).toFixed(1)}M`);
