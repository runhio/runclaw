/**
 * Onboarding wizard — interactive setup for RunClaw.
 *
 * Creates ~/.runclaw/ directory structure and config.json.
 * Run with: bun run src/onboard.ts
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { RUNCLAW_HOME } from './config.js';

const CONFIG_PATH = join(RUNCLAW_HOME, 'config.json');

// ── Interactive prompt helper ────────────────────────────────

function createPrompt() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return {
    ask: (question: string, defaultVal = ''): Promise<string> =>
      new Promise((resolve) => {
        const hint = defaultVal ? ` [${defaultVal}]` : '';
        rl.question(`  ${question}${hint}: `, (answer) => {
          resolve(answer.trim() || defaultVal);
        });
      }),
    close: () => rl.close(),
  };
}

// ── Main ─────────────────────────────────────────────────────

export async function runOnboard() {
  console.log();
  console.log('  ╔══════════════════════════════════╗');
  console.log('  ║     RunClaw Onboarding Wizard     ║');
  console.log('  ╚══════════════════════════════════╝');
  console.log();

  const prompt = createPrompt();

  // Step 1: Create home directory
  console.log('  Step 1/4: Create directory structure');
  console.log('  ─────────────────────────────────────');
  if (!existsSync(RUNCLAW_HOME)) {
    mkdirSync(RUNCLAW_HOME, { recursive: true });
    console.log(`  ✓ Created ${RUNCLAW_HOME}`);
  } else {
    console.log(`  ✓ ${RUNCLAW_HOME} already exists`);
  }

  // Create subdirectories
  const dirs = ['workspaces', 'skills', 'cache', 'logs'];
  for (const dir of dirs) {
    const path = join(RUNCLAW_HOME, dir);
    if (!existsSync(path)) {
      mkdirSync(path, { recursive: true });
      console.log(`  ✓ Created ${dir}/`);
    }
  }
  console.log();

  // Step 2: Feishu credentials
  console.log('  Step 2/4: Feishu Bot Configuration');
  console.log('  ─────────────────────────────────────');
  console.log('  Get your app credentials from: https://open.feishu.cn/app');
  console.log();

  let appId = '';
  let appSecret = '';
  let domain = 'feishu';

  // Check existing config
  if (existsSync(CONFIG_PATH)) {
    try {
      const existing = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'));
      if (existing?.feishu?.appId && !existing.feishu.appId.startsWith('YOUR_')) {
        console.log('  Config already has credentials configured.');
        const reuse = await prompt.ask('Keep existing credentials? (y/n)', 'y');
        if (reuse.toLowerCase() === 'y') {
          appId = existing.feishu.appId;
          appSecret = existing.feishu.appSecret;
          domain = existing.feishu.domain ?? 'feishu';
          console.log(`  ✓ Using existing App ID: ${appId.slice(0, 8)}...`);
        }
      }
    } catch {}
  }

  if (!appId) {
    appId = await prompt.ask('Feishu App ID');
    appSecret = await prompt.ask('Feishu App Secret');
    domain = await prompt.ask('Domain (feishu/lark)', 'feishu');
  }
  console.log();

  // Step 3: Agent config
  console.log('  Step 3/4: Agent Configuration');
  console.log('  ─────────────────────────────────────');
  const model = await prompt.ask('Claude model', 'claude-opus-4-6');
  console.log();

  // Step 4: Write config
  console.log('  Step 4/4: Write Configuration');
  console.log('  ─────────────────────────────────────');

  const config = {
    agent: {
      model,
      allowedTools: [],
    },
    feishu: {
      appId,
      appSecret,
      domain,
      groupAutoReply: [],
    },
    workspacesDir: join(RUNCLAW_HOME, 'workspaces'),
    skillsDir: join(RUNCLAW_HOME, 'skills'),
    logLevel: 'info',
  };

  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  console.log(`  ✓ Config written to: ${CONFIG_PATH}`);

  // Copy template files to home for reference
  const templatesDir = join(import.meta.dir, '..', 'templates');
  if (existsSync(templatesDir)) {
    for (const file of readdirSync(templatesDir)) {
      if (!file.endsWith('.md')) continue;
      const dest = join(RUNCLAW_HOME, file);
      if (!existsSync(dest)) {
        copyFileSync(join(templatesDir, file), dest);
        console.log(`  ✓ Copied ${file}`);
      }
    }
  }

  prompt.close();

  // Summary
  console.log();
  console.log('  ╔══════════════════════════════════╗');
  console.log('  ║           Setup Complete!          ║');
  console.log('  ╚══════════════════════════════════╝');
  console.log();
  console.log('  Directory structure:');
  console.log(`    ${RUNCLAW_HOME}/`);
  console.log('    ├── config.json      # Bot configuration');
  console.log('    ├── SOUL.md          # Bot personality');
  console.log('    ├── IDENTITY.md      # Bot identity (name, vibe, emoji)');
  console.log('    ├── USER.md          # User profile');
  console.log('    ├── AGENTS.md        # Operating manual');
  console.log('    ├── MEMORY.md        # Long-term memory');
  console.log('    ├── skills/          # Skill directories');
  console.log('    ├── workspaces/      # Per-conversation workspaces');
  console.log('    ├── cache/           # Session cache');
  console.log('    └── logs/            # Log files');
  console.log();
  console.log('  Next steps:');
  console.log('    1. Ensure Claude Code CLI is installed:');
  console.log('       npm install -g @anthropic-ai/claude-code');
  console.log();
  console.log('    2. Configure your Feishu bot:');
  console.log('       - Enable "Bot" capability in Feishu Open Platform');
  console.log('       - Add event subscription: im.message.receive_v1');
  console.log('       - Publish the app version');
  console.log();
  console.log('    3. Start RunClaw:');
  console.log('       bun start');
  console.log();
  console.log('    4. Send a message to your bot in Feishu!');
  console.log();
}
