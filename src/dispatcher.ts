/**
 * Dispatcher — routes messages from Gateway to Agent.
 *
 * Responsibilities:
 * - Serialize per-conversation message handling (prevent race conditions)
 * - Handle slash commands (/clear, /status, /help, /schedule)
 * - Route normal messages to streaming or non-streaming path
 * - Append conversation entries to daily memory log
 * - Trigger memory consolidation on /clear, /new
 */

import type { Agent, AgentStreamEvent, Gateway, InboundMessage, MessageHandler, RunRequest, RunResponse } from './types.js';
import { appendDailyEntry, consolidate } from './memory/index.js';
import { loadTasks, removeTask } from './scheduler/index.js';
import { logger, Mutex } from './utils.js';

const log = logger('dispatcher');

export class Dispatcher {
  private _agent: Agent;
  private _gateways: Gateway[] = [];
  private _queues = new Map<string, Mutex>();

  constructor(agent: Agent) {
    this._agent = agent;
  }

  addGateway(gw: Gateway) {
    this._gateways.push(gw);
  }

  // ── Handler (passed to gateways) ─────────────────────────

  readonly handle: MessageHandler = async (msg, reply, streamHandler?) => {
    const key = this._convKey(msg);
    const queue = this._getQueue(key);
    await queue.acquire();

    try {
      // Slash commands — always non-streaming
      const cmd = this._parseCommand(msg.text);
      if (cmd) {
        log.info(`Command: /${cmd}`);
        await reply(await this._execCommand(cmd, key, msg.text));
        return;
      }

      // Inject context for tool use (e.g. schedule_task needs time & chat_id)
      const now = new Date();
      const context = `[current_time: ${now.toISOString()}, current_chat_id: ${msg.chatId}]\n`;

      const request: RunRequest = {
        text: context + msg.text,
        conversationId: key,
        chatId: msg.chatId,
        attachments: msg.attachments,
      };

      let responseText = '';
      const toolsUsed: string[] = [];

      if (streamHandler) {
        const agentStream = this._agent.stream(request);
        async function* tracked(): AsyncGenerator<AgentStreamEvent> {
          for await (const event of agentStream) {
            if (event.type === 'tool_use') toolsUsed.push(event.name);
            if (event.type === 'done') {
              responseText = event.response.text;
              log.info(`Done: ${responseText.slice(0, 100)}`);
            }
            yield event;
          }
        }
        await streamHandler(tracked());
      } else {
        const response = await this._agent.run(request);
        responseText = response.text;
        await reply(response);
      }

      // Append to daily memory log
      if (responseText) {
        const wsDir = this._agent.getWorkspaceDir(key);
        appendDailyEntry(wsDir, msg.text, responseText, toolsUsed.length > 0 ? toolsUsed : undefined);
      }
    } catch (err) {
      log.error(`Error handling message: ${err}`);
      await reply({ text: `Error: ${String(err)}` });
    } finally {
      queue.release();
    }
  };

  // ── Lifecycle ──────────────────────────────────────────────

  async start() {
    if (this._gateways.length === 0) throw new Error('No gateways registered');
    log.info('Starting dispatcher...');
    await Promise.all(this._gateways.map((gw) => gw.start(this.handle)));
  }

  async stop() {
    for (const gw of this._gateways) await gw.stop().catch(() => {});
    await this._agent.dispose().catch(() => {});
    log.info('Dispatcher stopped');
  }

  // ── Internals ──────────────────────────────────────────────

  private _convKey(msg: InboundMessage): string {
    if (msg.threadRootId) return `${msg.chatId}_thread_${msg.threadRootId}`;
    return msg.chatId;
  }

  private _getQueue(key: string): Mutex {
    let q = this._queues.get(key);
    if (!q) {
      q = new Mutex();
      this._queues.set(key, q);
    }
    return q;
  }

  private _parseCommand(text: string): string | null {
    const t = text.trim();
    if (!t.startsWith('/')) return null;
    const name = t.slice(1).split(' ')[0]!.toLowerCase();
    return ['clear', 'new', 'status', 'help', 'schedule'].includes(name) ? name : null;
  }

  private async _execCommand(name: string, convKey: string, rawText: string): Promise<RunResponse> {
    switch (name) {
      case 'clear':
      case 'new': {
        // Trigger memory consolidation before clearing
        const wsDir = this._agent.getWorkspaceDir(convKey);
        consolidate(wsDir, this._agent.model).catch((err) =>
          log.warn(`Background consolidation failed: ${err}`),
        );
        await this._agent.clearConversation(convKey);
        return { text: 'Context cleared. Memory consolidation started.' };
      }

      case 'status':
        return {
          text: [
            '**RunClaw Status**',
            `- Agent: ${this._agent.kind}`,
            `- Gateways: ${this._gateways.map((g) => g.kind).join(', ')}`,
          ].join('\n'),
        };

      case 'help':
        return {
          text: [
            '**Commands**',
            '- `/clear` or `/new` — Start fresh (triggers memory consolidation)',
            '- `/schedule list` — List scheduled tasks',
            '- `/schedule remove <id>` — Remove a task',
            '- `/status` — Show system info',
            '- `/help` — Show this message',
          ].join('\n'),
        };

      case 'schedule':
        return this._handleSchedule(rawText);

      default:
        return { text: `Unknown command: /${name}` };
    }
  }

  private _handleSchedule(rawText: string): RunResponse {
    const parts = rawText.trim().split(/\s+/);
    const sub = parts[1]?.toLowerCase();

    if (!sub || sub === 'list') {
      const tasks = loadTasks().filter((t) => t.status !== 'completed');
      if (tasks.length === 0) return { text: 'No scheduled tasks.' };

      const lines = tasks.map((t) => {
        const id = t.id.slice(0, 8);
        const schedule = t.scheduleType === 'cron' ? `cron \`${t.scheduleValue}\`` : `once ${t.scheduleValue.slice(0, 16)}`;
        const status = t.status === 'paused' ? ' (paused)' : '';
        const next = t.nextRun ? `next: ${t.nextRun.slice(0, 16)}` : '';
        return `- \`${id}\` ${schedule}${status} — ${t.prompt.slice(0, 50)}${next ? ` (${next})` : ''}`;
      });
      return { text: `**Scheduled Tasks (${tasks.length})**\n${lines.join('\n')}` };
    }

    if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
      const id = parts[2];
      if (!id) return { text: 'Usage: `/schedule remove <id>`' };
      return removeTask(id)
        ? { text: `Task \`${id}\` removed.` }
        : { text: `Task \`${id}\` not found.` };
    }

    return { text: 'Usage: `/schedule list` or `/schedule remove <id>`' };
  }
}
