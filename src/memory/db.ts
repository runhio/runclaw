/** SQLite FTS5 search index for conversation history. */

import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

interface Entry {
  date: string;
  time: string;
  workspace: string;
  question: string;
  answer: string;
  tools: string;
}

/** Parse Q&A entries from a daily log file. */
function parseEntries(content: string, workspace: string, date: string): Entry[] {
  let body = content;
  const summaryMatch = body.match(/^## Summary[\s\S]*?\n---\n/);
  if (summaryMatch) body = body.slice(summaryMatch[0].length);
  body = body.replace(/<!-- consolidated -->/g, '');

  const entries: Entry[] = [];
  const parts = body.split(/(?=^### \d{2}:\d{2})/m);

  for (const part of parts) {
    const hdr = part.match(/^### (\d{2}:\d{2})(?:\s*\(([^)]*)\))?/);
    if (!hdr) continue;
    const time = hdr[1]!;
    const tools = hdr[2]?.trim() ?? '';

    const qMatch = part.match(/\*\*Q:\*\* ([\s\S]*?)(?=\n\*\*A:\*\*)/);
    const aMatch = part.match(/\*\*A:\*\* ([\s\S]+)/);
    if (!qMatch || !aMatch) continue;

    entries.push({ date, time, workspace, question: qMatch[1]!.trim(), answer: aMatch[1]!.trim(), tools });
  }
  return entries;
}

/** Open (or create) the FTS5 search database. */
export function openDb(dbPath: string): Database {
  mkdirSync(join(dbPath, '..'), { recursive: true });
  const db = new Database(dbPath);
  db.run('PRAGMA journal_mode = WAL');

  db.run(`
    CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
      question,
      answer,
      date      UNINDEXED,
      time      UNINDEXED,
      workspace UNINDEXED,
      tools     UNINDEXED,
      tokenize  = 'trigram'
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS file_index (
      path  TEXT PRIMARY KEY,
      mtime REAL NOT NULL
    )
  `);

  return db;
}

/**
 * Incrementally index all workspace daily logs.
 * Only re-indexes files whose mtime has changed since last run.
 */
export function indexAll(db: Database, workspacesDir: string): void {
  if (!existsSync(workspacesDir)) return;

  let workspaces: string[];
  try {
    workspaces = readdirSync(workspacesDir);
  } catch {
    return;
  }

  const getMtime = db.prepare<{ mtime: number }, [string]>(
    'SELECT mtime FROM file_index WHERE path = ?',
  );
  const upsertMtime = db.prepare(
    'INSERT OR REPLACE INTO file_index (path, mtime) VALUES (?, ?)',
  );
  const deleteStale = db.prepare(
    'DELETE FROM entries_fts WHERE date = ? AND workspace = ?',
  );
  const insertEntry = db.prepare(
    'INSERT INTO entries_fts (question, answer, date, time, workspace, tools) VALUES (?, ?, ?, ?, ?, ?)',
  );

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
      const path = join(memDir, file);
      const date = file.slice(0, 10);

      let mtime: number;
      try {
        mtime = statSync(path).mtimeMs;
      } catch {
        continue;
      }

      const stored = getMtime.get(path);
      if (stored && Math.abs(stored.mtime - mtime) < 1000) continue;

      let content: string;
      try {
        content = readFileSync(path, 'utf-8');
      } catch {
        continue;
      }

      deleteStale.run(date, ws);
      for (const e of parseEntries(content, ws, date)) {
        insertEntry.run(e.question, e.answer, e.date, e.time, e.workspace, e.tools);
      }
      upsertMtime.run(path, mtime);
    }
  }
}
