/**
 * Shared type definitions for RunClaw.
 *
 * Core abstractions:
 * - Agent: AI backend (Claude Code CLI)
 * - Gateway: Messaging platform adapter (Feishu)
 * - Dispatcher: Routes messages between Gateway and Agent
 */

// ── Agent types ──────────────────────────────────────────────

export interface Attachment {
  buffer: Buffer;
  mediaType: string; // 'image' | 'file' | 'audio' | 'video'
  fileName?: string;
}

export interface RunRequest {
  text: string;
  conversationId: string;
  chatId: string;
  attachments?: Attachment[];
}

export interface RunResponse {
  text: string;
  thinking?: string | null;
  sessionId?: string | null;
  costUsd?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  elapsedMs?: number | null;
  model?: string | null;
}

export type AgentStreamEvent =
  | { type: 'thinking_delta'; text: string }
  | { type: 'text_delta'; text: string }
  | { type: 'tool_use'; name: string; input?: Record<string, unknown> }
  | { type: 'done'; response: RunResponse };

export interface Agent {
  readonly kind: string;
  readonly model: string;
  run(request: RunRequest): Promise<RunResponse>;
  stream(request: RunRequest): AsyncGenerator<AgentStreamEvent>;
  getWorkspaceDir(conversationId: string): string;
  clearConversation(conversationId: string): Promise<void>;
  dispose(): Promise<void>;
}

// ── Gateway types ────────────────────────────────────────────

export interface InboundMessage {
  id: string;
  text: string;
  chatId: string;
  threadRootId?: string;
  authorId?: string;
  authorName?: string;
  gatewayKind: string;
  attachments?: Attachment[];
}

export type ReplyFn = (response: RunResponse) => Promise<void>;
export type StreamHandler = (stream: AsyncIterable<AgentStreamEvent>) => Promise<void>;
export type MessageHandler = (
  msg: InboundMessage,
  reply: ReplyFn,
  streamHandler?: StreamHandler,
) => Promise<void>;

export interface Gateway {
  readonly kind: string;
  start(handler: MessageHandler): Promise<void>;
  stop(): Promise<void>;
  send(chatId: string, response: RunResponse): Promise<void>;
}
