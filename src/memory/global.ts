/** Global MEMORY.md — long-term facts shared across all conversations. */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RUNCLAW_HOME } from '../config.js';

const GLOBAL_MEMORY_DIR = join(RUNCLAW_HOME, 'memory');
const GLOBAL_MEMORY_FILE = join(GLOBAL_MEMORY_DIR, 'MEMORY.md');

export function readGlobalMemory(): string {
  try {
    if (existsSync(GLOBAL_MEMORY_FILE)) return readFileSync(GLOBAL_MEMORY_FILE, 'utf-8');
  } catch {}
  return '';
}

export function writeGlobalMemory(content: string): void {
  mkdirSync(GLOBAL_MEMORY_DIR, { recursive: true });
  writeFileSync(GLOBAL_MEMORY_FILE, content);
}

/** Extract the ## Summary section from a daily log file. */
export function extractSummary(content: string): string {
  const match = content.match(/^## Summary\n([\s\S]*?)\n---/);
  return match ? match[1]!.trim() : '';
}

/**
 * Read the ## Summary sections from the last N days' daily logs in a workspace.
 * Returns a formatted string ready for system prompt injection.
 */
export function readRecentSummaries(workspaceDir: string, days: number): string {
  const memDir = join(workspaceDir, 'memory');
  if (!existsSync(memDir)) return '';

  const results: string[] = [];
  const today = new Date();

  for (let i = 0; i < days; i++) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    const date = `${d.getFullYear()}-${(d.getMonth() + 1).toString().padStart(2, '0')}-${d.getDate().toString().padStart(2, '0')}`;
    const file = join(memDir, `${date}.md`);
    if (!existsSync(file)) continue;

    try {
      const summary = extractSummary(readFileSync(file, 'utf-8'));
      if (summary) results.push(`### ${date}\n${summary}`);
    } catch {}
  }

  return results.join('\n\n');
}
