/**
 * RunClaw — Entry point.
 *
 * Commands:
 *   bun start           Start the bot (default)
 *   bun run src/index.ts onboard   Interactive setup wizard
 *
 * Flow: Feishu WebSocket → Dispatcher → Claude Code Agent → Feishu Card Reply
 */

import { ClaudeCodeAgent } from './agent.js';
import { loadConfig } from './config.js';
import { Dispatcher } from './dispatcher.js';
import { FeishuGateway } from './gateway/feishu.js';
import { runOnboard } from './onboard.js';
import { startScheduler, stopScheduler } from './scheduler/index.js';
import { setLogLevel, logger } from './utils.js';

const log = logger('main');
const command = process.argv[2] ?? 'start';

switch (command) {
  case 'onboard': {
    await runOnboard();
    break;
  }

  case 'start':
  default: {
    const config = loadConfig();
    setLogLevel(config.logLevel);

    log.info('RunClaw starting...');
    log.info(`Model: ${config.agent.model}`);
    log.info(`Workspaces: ${config.workspacesDir}`);
    log.info(`Skills: ${config.skillsDir}`);

    const agent = new ClaudeCodeAgent({
      model: config.agent.model,
      allowedTools: config.agent.allowedTools,
      systemPrompt: config.agent.systemPrompt,
      workspacesDir: config.workspacesDir,
      skillsDir: config.skillsDir,
      mcpServers: config.mcpServers,
    });

    const gateway = new FeishuGateway(config.feishu);
    const dispatcher = new Dispatcher(agent);
    dispatcher.addGateway(gateway);

    // Start scheduler
    startScheduler({ agent, gateways: [gateway], dispatcher });

    // Graceful shutdown
    const shutdown = async () => {
      log.info('Shutting down...');
      stopScheduler();
      await dispatcher.stop();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    await dispatcher.start();
  }
}
