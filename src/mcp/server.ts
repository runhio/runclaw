/**
 * MCP Server — entry point (stdio).
 *
 * Pure assembly: creates the server, registers tools from each domain, starts.
 *
 *   Memory    → mcp/memory.ts
 *   Scheduler → mcp/scheduler.ts
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { openDb, indexAll } from '../memory/db.js';
import { registerMemoryTools } from './memory.js';
import { registerSchedulerTools } from './scheduler.js';

// ── Config ────────────────────────────────────────────────────

const RUNCLAW_HOME = join(homedir(), '.runclaw');
const WORKSPACES_DIR = process.env['RUNCLAW_WORKSPACES_DIR'] ?? join(RUNCLAW_HOME, 'workspaces');
const GLOBAL_MEMORY_FILE = join(RUNCLAW_HOME, 'memory', 'MEMORY.md');
const DB_PATH = join(RUNCLAW_HOME, 'memory', 'search.db');

// ── Bootstrap ─────────────────────────────────────────────────

const db = openDb(DB_PATH);
indexAll(db, WORKSPACES_DIR);

const server = new McpServer({ name: 'runclaw', version: '1.0.0' });

registerMemoryTools(server, {
  db,
  workspacesDir: WORKSPACES_DIR,
  runcalwHome: RUNCLAW_HOME,
  globalMemoryFile: GLOBAL_MEMORY_FILE,
});

registerSchedulerTools(server);

// ── Start ─────────────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);
