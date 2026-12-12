import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ROOT } from '../config.ts';
import { leadContext } from '../instructions.ts';

export function leadPrompt(home: string, root: string): string {
  const role = fs.readFileSync(path.join(PLUGIN_ROOT, 'roles', 'app-lead.md'), 'utf8');
  return [role.trim().replace('{{RUN_SKILL}}', path.join(PLUGIN_ROOT, 'skills', 'run', 'SKILL.md')), leadContext(home, root)]
    .filter(Boolean).join('\n\n');
}
