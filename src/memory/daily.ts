/**
 * Daily conversation log — per-workspace memory/YYYY-MM-DD.md files.
 *
 * File structure:
 *   ## Summary
 *   [rolling summary]
 *   ---
 *   ### 17:30 (WebSearch)
 *   **Q:** ...
 *   **A:** ...
 *   <!-- consolidated -->
 *   ### 19:00        ← unconsolidated new entries
 *   **Q:** ...
 *   **A:** ...
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { logger } from '../utils.js';
import { readGlobalMemory, writeGlobalMemory } from './global.js';

const log = logger('memory');

const CONSOLIDATED_MARKER = '<!-- consolidated -->';

function todayFile(workspaceDir: string): string {
  const d = new Date();
  const date = `${d.getFullYear()}-${(d.getMonth() + 1).toString().padStart(2, '0')}-${d.getDate().toString().padStart(2, '0')}`;
  const memDir = join(workspaceDir, 'memory');
  mkdirSync(memDir, { recursive: true });
  return join(memDir, `${date}.md`);
}

function timeStr(): string {
  const d = new Date();
  return `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`;
}

/**
 * Parse a daily file into its parts:
 * - existingSummary: text between "## Summary" and "---"
 * - allEntries: all ### entries with consolidated markers stripped
 * - newEntries: entries after the last <!-- consolidated --> marker
 */
function parseDailyFile(content: string): {
  existingSummary: string;
  allEntries: string;
  newEntries: string;
} {
  let body = content;
  let existingSummary = '';

  const summaryMatch = body.match(/^## Summary\n([\s\S]*?)\n---\n/);
  if (summaryMatch) {
    existingSummary = summaryMatch[1]!.trim();
    body = body.slice(summaryMatch[0].length);
  }

  const parts = body.split(CONSOLIDATED_MARKER);
  const newEntries = parts[parts.length - 1]!.trim();
  const allEntries = body.replace(new RegExp(CONSOLIDATED_MARKER, 'g'), '').trim();

  return { existingSummary, allEntries, newEntries };
}

/** Append a Q&A entry to today's daily log. */
export function appendDailyEntry(
  workspaceDir: string,
  userText: string,
  responseText: string,
  tools?: string[],
): void {
  const file = todayFile(workspaceDir);
  const toolNote = tools && tools.length > 0 ? ` (${tools.join(', ')})` : '';
  const entry = `### ${timeStr()}${toolNote}\n**Q:** ${userText}\n**A:** ${responseText}\n\n`;

  try {
    appendFileSync(file, entry);
  } catch (err) {
    log.warn(`Failed to append daily entry: ${err}`);
  }
}

/**
 * Consolidate daily log via Claude Code CLI.
 *
 * Only sends entries added since the last <!-- consolidated --> marker to the LLM.
 * Rebuilds the file with a fresh summary and updates global MEMORY.md if needed.
 *
 * @param date — optional YYYY-MM-DD to consolidate a specific day (defaults to today).
 */
export async function consolidate(workspaceDir: string, model: string, date?: string): Promise<boolean> {
  const file = date
    ? join(workspaceDir, 'memory', `${date}.md`)
    : todayFile(workspaceDir);
  let content = '';
  try {
    if (existsSync(file)) content = readFileSync(file, 'utf-8');
  } catch {}

  if (!content.trim()) {
    log.info('Consolidation skipped: no daily entries');
    return true;
  }

  const { existingSummary, allEntries, newEntries } = parseDailyFile(content);

  if (!newEntries) {
    log.info('Consolidation skipped: no new entries since last consolidation');
    return true;
  }

  const currentMemory = readGlobalMemory();

  const prompt = `You are a memory consolidation agent. Process the new conversation entries.

- "summary": An updated summary (2-5 sentences) covering ALL of today's conversations. If there's a previous summary, expand it with the new information.
- "memory_update": The full updated long-term memory as concise markdown. Record facts briefly (user preferences, decisions, key people). Omit verbatim web search results. Return existing memory unchanged if nothing new is worth adding.

${existingSummary ? `## Previous Summary\n${existingSummary}\n` : ''}
## New Conversation Entries
${newEntries}

## Current Long-term Memory
${currentMemory || '(empty)'}`;

  const jsonSchema = JSON.stringify({
    type: 'object',
    properties: {
      summary: { type: 'string' },
      memory_update: { type: 'string' },
    },
    required: ['summary', 'memory_update'],
  });

  try {
    log.info(`Consolidating ${newEntries.split('###').length - 1} new entries...`);

    const proc = Bun.spawn(
      ['claude', '--model', model, '--print', '--output-format', 'json', '--json-schema', jsonSchema, '--dangerously-skip-permissions', '-p', prompt],
      { stdout: 'pipe', stderr: 'pipe', cwd: workspaceDir },
    );

    const output = await new Response(proc.stdout).text();
    await proc.exited;

    if (proc.exitCode !== 0) {
      log.warn(`Consolidation process exited with code ${proc.exitCode}`);
      return false;
    }

    let result: { summary?: string; memory_update?: string };
    try {
      const cliOutput = JSON.parse(output.trim()) as { structured_output?: { summary?: string; memory_update?: string } };
      result = cliOutput.structured_output ?? {};
    } catch {
      log.warn(`Consolidation: failed to parse JSON output: ${output.slice(0, 200)}`);
      return false;
    }

    if (!result.summary) {
      log.warn('Consolidation: missing summary in output');
      return false;
    }

    const rebuilt = `## Summary\n${result.summary}\n\n---\n\n${allEntries}\n\n${CONSOLIDATED_MARKER}\n`;
    writeFileSync(file, rebuilt);
    log.info('Daily log consolidated');

    if (result.memory_update && result.memory_update.trim() !== currentMemory.trim()) {
      writeGlobalMemory(result.memory_update);
      log.info('Global MEMORY.md updated');
    }

    return true;
  } catch (err) {
    log.warn(`Consolidation failed: ${err}`);
    return false;
  }
}

