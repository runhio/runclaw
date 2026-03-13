/**
 * Configuration management.
 *
 * Priority: env vars > ~/.runclaw/config.json > defaults.
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const RUNCLAW_HOME = join(homedir(), '.runclaw');

// ── Config schema ────────────────────────────────────────────

export interface McpServerConfig {
  type: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
}

export interface Config {
  agent: {
    model: string;
    systemPrompt: string;
    allowedTools: string[];
  };
  feishu: {
    appId: string;
    appSecret: string;
    verificationToken?: string;
    encryptKey?: string;
    domain?: string;
    groupAutoReply?: string[];
  };
  /** MCP servers to expose to agents. Keyed by server name. */
  mcpServers: Record<string, McpServerConfig>;
  workspacesDir: string;
  skillsDir: string;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
}

// ── Default system prompt ────────────────────────────────────

const DEFAULT_SYSTEM_PROMPT = `\
You are RunClaw, a personal AI assistant.

## Environment
- You operate on Feishu (private chats and group chats)
- Each conversation has its own isolated workspace
- Reply in standard Markdown, match the user's language

## Workspace Files
Your workspace contains these files — read AGENTS.md first, it tells you what to do:

| File | Purpose |
|------|---------|
| \`AGENTS.md\` | **Your operating manual** — session startup checklist, memory rules, behavior guidelines |
| \`SOUL.md\` | Your personality and values |
| \`IDENTITY.md\` | Your name, creature type, vibe, emoji |
| \`USER.md\` | User profile (name, role, preferences) |
| \`MEMORY.md\` | Curated long-term memory (keep concise) |
| \`memory/*.md\` | Detailed topic files (notes, projects, people — create more as needed) |

Follow the instructions in AGENTS.md for session startup and memory management.
`;

// ── Defaults ─────────────────────────────────────────────────

const DEFAULTS: Config = {
  agent: {
    model: 'claude-opus-4-6',
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    allowedTools: [],
  },
  feishu: { appId: '', appSecret: '', domain: 'feishu', groupAutoReply: [] },
  mcpServers: {},
  workspacesDir: join(RUNCLAW_HOME, 'workspaces'),
  skillsDir: join(RUNCLAW_HOME, 'skills'),
  logLevel: 'info',
};

// ── Loader ───────────────────────────────────────────────────

export function loadConfig(): Config {
  const configPath = process.env['RUNCLAW_CONFIG'] ?? join(RUNCLAW_HOME, 'config.json');
  let file: Partial<Config> = {};
  if (existsSync(configPath)) {
    try {
      file = JSON.parse(readFileSync(configPath, 'utf-8')) as Partial<Config>;
    } catch (err) {
      console.error(`Failed to parse config: ${err}`);
    }
  }

  const env = process.env;
  const s = (envKey: string, fileVal: string | undefined, def: string) =>
    (env[envKey] || undefined) ?? (fileVal || undefined) ?? def;

  return {
    agent: {
      model: s('RUNCLAW_MODEL', file.agent?.model, DEFAULTS.agent.model),
      systemPrompt: s('RUNCLAW_SYSTEM_PROMPT', file.agent?.systemPrompt, DEFAULTS.agent.systemPrompt),
      allowedTools: file.agent?.allowedTools ?? DEFAULTS.agent.allowedTools,
    },
    feishu: {
      appId: s('FEISHU_APP_ID', file.feishu?.appId, ''),
      appSecret: s('FEISHU_APP_SECRET', file.feishu?.appSecret, ''),
      verificationToken: env['FEISHU_VERIFICATION_TOKEN'] ?? file.feishu?.verificationToken,
      encryptKey: env['FEISHU_ENCRYPT_KEY'] ?? file.feishu?.encryptKey,
      domain: s('FEISHU_DOMAIN', file.feishu?.domain, 'feishu'),
      groupAutoReply: file.feishu?.groupAutoReply ?? [],
    },
    mcpServers: file.mcpServers ?? {},
    workspacesDir: s('RUNCLAW_WORKSPACES_DIR', file.workspacesDir, DEFAULTS.workspacesDir),
    skillsDir: s('RUNCLAW_SKILLS_DIR', file.skillsDir, DEFAULTS.skillsDir),
    logLevel: (s('RUNCLAW_LOG_LEVEL', file.logLevel, 'info') as Config['logLevel']),
  };
}
