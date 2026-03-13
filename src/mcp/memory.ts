/**
 * Memory MCP tools.
 *
 *   memory_search       — FTS5 full-text search across all conversations
 *   memory_list_by_date — retrieve daily summaries by date range
 *   memory_save         — overwrite global MEMORY.md
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { extractSummary } from '../memory/global.js';
import { indexAll } from '../memory/db.js';

// ── Tool implementations ─────────────────────────────────────

function memorySearch(db: Database, workspacesDir: string, query: string, limit: number): string {
  if (!query.trim()) return 'Query is empty.';

  indexAll(db, workspacesDir);

  type Row = { question: string; answer: string; date: string; time: string; workspace: string; tools: string };
  let rows: Row[];
  try {
    rows = db
      .prepare<Row, [string, number]>(
        `SELECT question, answer, date, time, workspace, tools
         FROM entries_fts
         WHERE entries_fts MATCH ?
         ORDER BY rank
         LIMIT ?`,
      )
      .all(query, limit);
  } catch (err) {
    return `Search error: ${err}`;
  }

  if (rows.length === 0) return `No results found for: "${query}"`;

  return rows
    .map((r) => {
      const meta = `[${r.date} ${r.time}${r.tools ? ` · ${r.tools}` : ''}]`;
      return `${meta}\nQ: ${r.question}\nA: ${r.answer}`;
    })
    .join('\n\n---\n\n');
}

function memoryListByDate(workspacesDir: string, startDate: string, endDate: string): string {
  if (!existsSync(workspacesDir)) return 'No workspaces found.';

  let workspaces: string[];
  try {
    workspaces = readdirSync(workspacesDir);
  } catch {
    return 'Could not read workspaces directory.';
  }

  const results: Array<{ date: string; workspace: string; summary: string }> = [];

  for (const ws of workspaces) {
    const memDir = join(workspacesDir, ws, 'memory');
    if (!existsSync(memDir)) continue;

    let files: string[];
    try {
      files = readdirSync(memDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f));
    } catch {
      continue;
    }

    for (const file of files) {
      const date = file.slice(0, 10);
      if (date < startDate || date > endDate) continue;
      try {
        const summary = extractSummary(readFileSync(join(memDir, file), 'utf-8'));
        if (summary) results.push({ date, workspace: ws, summary });
      } catch {}
    }
  }

  if (results.length === 0) return `No summaries found between ${startDate} and ${endDate}.`;

  results.sort((a, b) => a.date.localeCompare(b.date) || a.workspace.localeCompare(b.workspace));
  return results.map((r) => `## ${r.date} (${r.workspace})\n${r.summary}`).join('\n\n');
}

function memorySave(runcalwHome: string, globalMemoryFile: string, content: string): string {
  mkdirSync(join(runcalwHome, 'memory'), { recursive: true });
  writeFileSync(globalMemoryFile, content.trim() + '\n');
  return 'Memory updated.';
}

// ── Registration ─────────────────────────────────────────────

export interface MemoryToolsConfig {
  db: Database;
  workspacesDir: string;
  runcalwHome: string;
  globalMemoryFile: string;
}

export function registerMemoryTools(server: McpServer, config: MemoryToolsConfig): void {
  const { db, workspacesDir, runcalwHome, globalMemoryFile } = config;

  server.registerTool(
    'memory_search',
    {
      description:
        'Search the full Q&A history from previous sessions. ' +
        'This contains far more detail than the summaries in your system prompt — use it when you need specifics that the summary doesn\'t cover (names, numbers, exact quotes, etc). ' +
        'Also use when the user references something from a prior session. ' +
        'Do NOT use for things discussed in the current conversation.',
      inputSchema: {
        query: z.string().describe('One to three keywords. Shorter terms match more broadly — prefer "银价" over "上次讨论的银价走势".'),
        limit: z.number().optional().describe('Max results to return (default: 10)'),
      },
    },
    async (args) => ({
      content: [{ type: 'text' as const, text: memorySearch(db, workspacesDir, args.query, args.limit ?? 10) }],
    }),
  );

  server.registerTool(
    'memory_list_by_date',
    {
      description: 'Retrieve daily conversation summaries within a date range. Useful for questions like "what did we talk about last month?"',
      inputSchema: {
        start_date: z.string().describe('Start date inclusive (YYYY-MM-DD)'),
        end_date: z.string().describe('End date inclusive (YYYY-MM-DD)'),
      },
    },
    async (args) => ({
      content: [{ type: 'text' as const, text: memoryListByDate(workspacesDir, args.start_date, args.end_date) }],
    }),
  );

  server.registerTool(
    'memory_save',
    {
      description:
        'Overwrite the global long-term memory (MEMORY.md). ' +
        'You already have the current memory in your system prompt under "Long-term Memory". ' +
        'When the user asks you to remember something, merge the new fact into the existing memory and pass the COMPLETE updated content. ' +
        'Do not pass only the new fact — always include everything that should be retained.',
      inputSchema: {
        content: z.string().describe('The full updated memory content (markdown). Must include all existing facts plus any new ones.'),
      },
    },
    async (args) => ({
      content: [{ type: 'text' as const, text: memorySave(runcalwHome, globalMemoryFile, args.content) }],
    }),
  );
}
