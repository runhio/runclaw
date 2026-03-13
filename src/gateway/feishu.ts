/**
 * Feishu/Lark Gateway — WebSocket long connection.
 *
 * Handles:
 * - WebSocket connection via Lark SDK
 * - Message parsing & deduplication
 * - Streaming card replies (JSON 2.0 cardkit)
 * - Reaction emoji lifecycle (⏳ added on receive, removed after reply)
 */

import * as Lark from '@larksuiteoapi/node-sdk';
import type {
  AgentStreamEvent,
  Attachment,
  Gateway,
  InboundMessage,
  MessageHandler,
  ReplyFn,
  RunResponse,
  StreamHandler,
} from '../types.js';
import { logger } from '../utils.js';

const log = logger('feishu');

// ── Feishu SDK client helpers ────────────────────────────────

function larkDomain(domain?: string): Lark.Domain | string {
  if (domain === 'lark') return Lark.Domain.Lark;
  if (!domain || domain === 'feishu') return Lark.Domain.Feishu;
  return domain.replace(/\/+$/, '');
}

function idType(id: string): 'chat_id' | 'open_id' {
  return id.trim().startsWith('oc_') ? 'chat_id' : 'open_id';
}

// ── Deduplication ────────────────────────────────────────────

const seenIds = new Map<string, number>();
const DEDUP_TTL = 600_000;

function markSeen(messageId: string): boolean {
  const now = Date.now();
  // Periodic cleanup
  if (seenIds.size > 500) {
    for (const [id, ts] of seenIds) {
      if (now - ts > DEDUP_TTL) seenIds.delete(id);
    }
  }
  if (seenIds.has(messageId)) return false;
  seenIds.set(messageId, now);
  return true;
}

// ── Content extraction ───────────────────────────────────────

type RawEvent = {
  sender: { sender_id: { open_id?: string } };
  message: {
    chat_id: string;
    chat_type: 'p2p' | 'group';
    content: string;
    message_id: string;
    message_type: string;
    parent_id?: string;
    thread_id?: string;
    mentions?: Array<{ key: string; id: { open_id?: string }; name: string }>;
  };
};

function extractText(content: string, msgType: string): string {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (msgType === 'text') return (parsed['text'] as string) || '';
    if (msgType === 'post') return extractRichText(parsed);
    return content;
  } catch {
    return content;
  }
}

function extractRichText(parsed: Record<string, unknown>): string {
  const blocks = (parsed['content'] as Array<Array<{ tag: string; text?: string }>>) ?? [];
  let text = (parsed['title'] as string) ? `# ${parsed['title']}\n\n` : '';
  for (const para of blocks) {
    for (const el of para) {
      if (el.tag === 'text' && el.text) text += el.text;
      else if (el.tag === 'at' && 'user_name' in el) text += `@${(el as { user_name: string }).user_name}`;
    }
    text += '\n';
  }
  return text.trim() || '[rich text]';
}

function extractMediaKey(content: string, msgType: string): { key?: string; kind: 'image' | 'file'; fileName?: string } {
  try {
    const p = JSON.parse(content) as Record<string, unknown>;
    if (msgType === 'image') return { key: p['image_key'] as string, kind: 'image' };
    if (msgType === 'file') return { key: p['file_key'] as string, kind: 'file', fileName: p['file_name'] as string };
    return { kind: 'file' };
  } catch {
    return { kind: 'file' };
  }
}

// ── Card builders ────────────────────────────────────────────

function buildCard(text: string, thinking?: string | null, stats?: string | null) {
  const elements: Record<string, unknown>[] = [];
  if (thinking) {
    elements.push({
      tag: 'collapsible_panel', expanded: false,
      border: { color: 'grey-300', corner_radius: '6px' },
      header: {
        title: { tag: 'plain_text', text_color: 'grey', text_size: 'notation', content: '💭 Thinking' },
        icon: { tag: 'standard_icon', token: 'right_outlined', color: 'grey' },
        icon_position: 'right', icon_expanded_angle: 90,
      },
      elements: [{ tag: 'markdown', content: thinking, text_size: 'notation' }],
    });
    elements.push({ tag: 'hr' });
  }
  elements.push({ tag: 'markdown', content: text });
  if (stats) {
    elements.push({ tag: 'hr' });
    elements.push({ tag: 'markdown', content: `*${stats}*` });
  }
  return { schema: '2.0', config: { wide_screen_mode: true }, body: { elements } };
}

function formatToolStep(name: string, input?: Record<string, unknown>): string {
  const i = input ?? {};
  switch (name) {
    case 'WebSearch': return `🔍 Search "${i['query'] ?? ''}"`;
    case 'WebFetch': return `🌐 Fetch ${i['url'] ?? ''}`;
    case 'Read': return `📄 Read ${i['file_path'] ?? ''}`;
    case 'Write': return `✏️ Write ${i['file_path'] ?? ''}`;
    case 'Edit': return `✏️ Edit ${i['file_path'] ?? ''}`;
    case 'Bash': return `💻 ${(i['description'] as string) || (i['command'] as string) || 'Run command'}`;
    case 'Glob': return `🔎 Glob ${i['pattern'] ?? ''}`;
    case 'Grep': return `🔎 Grep "${i['pattern'] ?? ''}"`;
    default: return `🔧 ${name}`;
  }
}

function formatStats(r: RunResponse): string | null {
  const parts: string[] = [];
  if (r.model) parts.push(`🤖 ${r.model}`);
  if (r.elapsedMs != null) parts.push(`⏱ ${(r.elapsedMs / 1000).toFixed(1)}s`);
  if (r.inputTokens != null || r.outputTokens != null) {
    parts.push(`📊 ${r.inputTokens ?? 0} → ${r.outputTokens ?? 0} tokens`);
  }
  return parts.length > 0 ? parts.join('  ') : null;
}

// ── Feishu API wrappers ──────────────────────────────────────

async function sendMessage(
  client: Lark.Client,
  target: string,
  msgType: string,
  content: string,
  replyTo?: string,
) {
  const c = client as any;
  if (replyTo) {
    return c.im.message.reply({
      path: { message_id: replyTo },
      data: { msg_type: msgType, content },
    });
  }
  return c.im.message.create({
    params: { receive_id_type: idType(target) },
    data: { receive_id: target, msg_type: msgType, content },
  });
}

async function sendCard(client: Lark.Client, target: string, card: Record<string, unknown>, replyTo?: string) {
  return sendMessage(client, target, 'interactive', JSON.stringify(card), replyTo);
}

async function addReaction(client: Lark.Client, messageId: string, emoji: string): Promise<string | null> {
  try {
    const res = await (client as any).im.messageReaction.create({
      path: { message_id: messageId },
      data: { reaction_type: { emoji_type: emoji } },
    });
    return res?.data?.reaction_id ?? null;
  } catch {
    return null;
  }
}

async function removeReaction(client: Lark.Client, messageId: string, reactionId: string) {
  try {
    await (client as any).im.messageReaction.delete({
      path: { message_id: messageId, reaction_id: reactionId },
    });
  } catch {}
}

async function downloadAttachment(client: Lark.Client, messageId: string, fileKey: string, kind: 'image' | 'file'): Promise<Buffer> {
  const res = await (client as any).im.messageResource.get({
    path: { message_id: messageId, file_key: fileKey },
    params: { type: kind },
  });
  if (Buffer.isBuffer(res)) return res;
  if (res instanceof ArrayBuffer) return Buffer.from(res);
  if (Buffer.isBuffer(res?.data)) return res.data as Buffer;
  if (res?.data instanceof ArrayBuffer) return Buffer.from(res.data as ArrayBuffer);
  if (typeof res?.getReadableStream === 'function') {
    const chunks: Buffer[] = [];
    for await (const chunk of res.getReadableStream()) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as ArrayBuffer));
    }
    return Buffer.concat(chunks);
  }
  throw new Error('Unsupported media response format');
}

// ── FeishuGateway ────────────────────────────────────────────

export interface FeishuConfig {
  appId: string;
  appSecret: string;
  verificationToken?: string;
  encryptKey?: string;
  domain?: string;
  groupAutoReply?: string[];
}

export class FeishuGateway implements Gateway {
  readonly kind = 'feishu';
  private _stopped = false;
  private _handler: MessageHandler | null = null;
  private _client: Lark.Client;

  constructor(private readonly _config: FeishuConfig) {
    this._client = new Lark.Client({
      appId: _config.appId,
      appSecret: _config.appSecret,
      appType: Lark.AppType.SelfBuild,
      domain: larkDomain(_config.domain),
    });
  }

  async start(handler: MessageHandler): Promise<void> {
    if (!this._config.appId || !this._config.appSecret) {
      throw new Error('Feishu: appId and appSecret are required');
    }
    this._handler = handler;

    // Resolve bot open_id for @mention detection
    let botOpenId: string | undefined;
    try {
      const res = await (this._client as any).request({ method: 'GET', url: '/open-apis/bot/v3/info', data: {} });
      const bot = res?.bot ?? res?.data?.bot;
      botOpenId = bot?.open_id;
      log.info(`Bot: ${bot?.bot_name ?? 'unknown'} (${botOpenId ?? 'no id'})`);
    } catch (err) {
      log.warn(`Could not resolve bot info: ${err}`);
    }

    // Start WebSocket connection
    const dispatcher = new Lark.EventDispatcher({
      verificationToken: this._config.verificationToken ?? '',
      encryptKey: this._config.encryptKey ?? '',
    });

    dispatcher.register({
      'im.message.receive_v1': async (data) => {
        if (this._stopped) return;
        try {
          await this._handleEvent(data as unknown as RawEvent, botOpenId);
        } catch (err) {
          log.error(`Message handler error: ${err}`);
        }
      },
    } as Parameters<typeof dispatcher.register>[0]);

    const ws = new Lark.WSClient({
      appId: this._config.appId,
      appSecret: this._config.appSecret,
      domain: larkDomain(this._config.domain),
      loggerLevel: Lark.LoggerLevel.info,
    });
    ws.start({ eventDispatcher: dispatcher });
    log.info('WebSocket started');

    // Keep alive until stop()
    return new Promise<void>(() => {});
  }

  async stop() {
    this._stopped = true;
    this._handler = null;
    log.info('Gateway stopped');
  }

  async send(chatId: string, response: RunResponse) {
    await sendCard(this._client, chatId, buildCard(response.text, response.thinking, formatStats(response)));
  }

  // ── Message handling ─────────────────────────────────────

  private async _handleEvent(event: RawEvent, botOpenId?: string) {
    if (!this._handler) return;
    const msgId = event.message.message_id;
    if (!markSeen(msgId)) return;

    const chatId = event.message.chat_id;
    const chatType = event.message.chat_type;
    const senderId = event.sender.sender_id.open_id ?? '';
    const mentionedBot = botOpenId ? (event.message.mentions ?? []).some((m) => m.id.open_id === botOpenId) : false;
    const isAutoReply = this._config.groupAutoReply?.includes(chatId) ?? false;

    // In groups, only respond when @mentioned or in auto-reply list
    if (chatType === 'group' && !mentionedBot && !isAutoReply) return;

    // Extract text
    let text = extractText(event.message.content, event.message.message_type);

    // Fetch attachments for media messages
    const attachments: Attachment[] = [];
    const mediaTypes = ['image', 'file', 'audio', 'video', 'sticker'];
    if (mediaTypes.includes(event.message.message_type)) {
      const { key, kind, fileName } = extractMediaKey(event.message.content, event.message.message_type);
      if (key) {
        try {
          const buffer = await downloadAttachment(this._client, msgId, key, kind);
          attachments.push({ buffer, mediaType: event.message.message_type, fileName });
          text += ` <media:${event.message.message_type}>`;
        } catch (err) {
          log.warn(`Failed to download media: ${err}`);
        }
      }
    }

    // Add sender context in group chats
    if (chatType === 'group' && !isAutoReply) text = `${senderId}: ${text}`;

    log.info(`Message ${msgId}: chat=${chatId} type=${chatType} text="${text.slice(0, 100)}"`);

    const msg: InboundMessage = {
      id: msgId,
      text,
      chatId,
      threadRootId: event.message.thread_id,
      authorId: senderId,
      gatewayKind: this.kind,
      attachments,
    };

    const reply: ReplyFn = (r) => this._sendReply(chatId, r, msgId);
    const streamHandler: StreamHandler = (stream) => this._streamReply(chatId, stream, msgId);

    // Add ⏳ reaction while processing
    const reactionId = await addReaction(this._client, msgId, 'OneSecond');
    try {
      await this._handler(msg, reply, streamHandler);
    } catch (err) {
      log.error(`Failed to process ${msgId}: ${err}`);
      await sendCard(this._client, chatId, buildCard(`**Error:** ${String(err)}`), msgId);
    } finally {
      if (reactionId) await removeReaction(this._client, msgId, reactionId);
    }
  }

  /** Non-streaming reply (for slash commands). */
  private async _sendReply(chatId: string, response: RunResponse, replyTo: string) {
    await sendCard(this._client, chatId, buildCard(response.text, response.thinking, formatStats(response)), replyTo);
  }

  /**
   * Streaming reply via im.message.patch() — full card replacement on each update.
   * Feishu client animates text diffs with streaming_mode: true.
   */
  private async _streamReply(chatId: string, stream: AsyncIterable<AgentStreamEvent>, replyTo: string) {
    let messageId: string | null = null;
    let thinkingText = '';
    let mainText = '';
    const toolSteps: string[] = [];
    let lastFlush = 0;
    const FLUSH_MS = 200;

    const buildCurrentCard = (streaming: boolean, stats?: string | null) => {
      const elements: Record<string, unknown>[] = [];

      // Thinking panel
      if (thinkingText) {
        elements.push({
          tag: 'collapsible_panel', expanded: streaming,
          border: { color: 'grey-300', corner_radius: '6px' },
          header: {
            title: {
              tag: 'plain_text', text_color: 'grey', text_size: 'notation',
              content: streaming ? '💭 Thinking...' : '💭 Thinking',
            },
            icon: { tag: 'standard_icon', token: 'right_outlined', color: 'grey' },
            icon_position: 'right', icon_expanded_angle: 90,
          },
          elements: [{ tag: 'markdown', content: thinkingText, text_size: 'notation' }],
        });
        elements.push({ tag: 'hr' });
      }

      // Tool steps panel
      if (toolSteps.length > 0) {
        elements.push({
          tag: 'collapsible_panel', expanded: streaming,
          border: { color: 'grey-300', corner_radius: '6px' },
          header: {
            title: {
              tag: 'plain_text', text_color: 'grey', text_size: 'notation',
              content: streaming ? `Working on it (${toolSteps.length} steps)` : `${toolSteps.length} steps`,
            },
            icon: { tag: 'standard_icon', token: 'right_outlined', color: 'grey' },
            icon_position: 'right', icon_expanded_angle: 90,
          },
          elements: [{ tag: 'markdown', content: toolSteps.join('\n'), text_size: 'notation' }],
        });
        elements.push({ tag: 'hr' });
      }

      // Main text
      elements.push({ tag: 'markdown', content: mainText || (streaming ? '...' : '') });

      // Stats footer
      if (stats) {
        elements.push({ tag: 'hr' });
        elements.push({ tag: 'markdown', content: `*${stats}*` });
      }

      return {
        schema: '2.0',
        config: { wide_screen_mode: true, streaming_mode: streaming },
        body: { elements },
      };
    };

    const patchCard = async (streaming: boolean, stats?: string | null) => {
      if (!messageId) return;
      const card = buildCurrentCard(streaming, stats);
      await (this._client as any).im.message.patch({
        path: { message_id: messageId },
        data: { content: JSON.stringify(card) },
      }).catch((e: unknown) => log.warn(`patchCard failed: ${e}`));
    };

    // Send initial card
    const initCard = buildCurrentCard(true);
    const msgRes = await sendCard(this._client, chatId, initCard, replyTo);
    messageId = msgRes?.data?.message_id ?? null;
    log.info(`Streaming card sent (msg: ${messageId})`);

    for await (const event of stream) {
      const now = Date.now();

      if (event.type === 'thinking_delta') {
        thinkingText += event.text;
        if (now - lastFlush >= FLUSH_MS) {
          await patchCard(true);
          lastFlush = now;
        }
      } else if (event.type === 'tool_use') {
        toolSteps.push(formatToolStep(event.name, event.input));
        await patchCard(true);
        lastFlush = Date.now();
      } else if (event.type === 'text_delta') {
        mainText += event.text;
        if (now - lastFlush >= FLUSH_MS) {
          await patchCard(true);
          lastFlush = now;
        }
      } else if (event.type === 'done') {
        const r = event.response;
        mainText = r.text || mainText;
        await patchCard(false, formatStats(r));
      }
    }
  }
}
