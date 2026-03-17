/**
 * ClaudeCodeAgent — calls Claude Code CLI as a long-running subprocess.
 *
 * Each conversation gets its own subprocess. Messages flow as JSONL
 * on stdin; responses stream back as JSONL on stdout.
 *
 * Process lifecycle:
 *   1. First message → spawn `claude` with --input-format stream-json
 *   2. Subsequent messages → reuse the same process (multi-turn)
 *   3. Idle for 20 min → process is reaped, session ID is preserved
 *   4. Next message after reap → new process resumes the saved session
 */

import type { FileSink, Subprocess } from 'bun';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { RUNCLAW_HOME, loadConfig } from './config.js';
import type { McpServerConfig } from './config.js';
import type { Agent, AgentStreamEvent, Attachment, RunRequest, RunResponse } from './types.js';
import { consolidate, readGlobalMemory, readRecentSummaries } from './memory/index.js';
import { debouncedFlush, logger, Mutex } from './utils.js';

const log = logger('agent');

// These files are symlinked to global copies so edits in any workspace are shared.
// MEMORY.md is included because long-term memory should be consistent across all conversations.
const SHARED_FILES = ['IDENTITY.md', 'SOUL.md', 'USER.md', 'MEMORY.md'];

// ── JSONL protocol types (Claude CLI) ────────────────────────

type TextBlock = { type: 'text'; text: string };
type ImageBlock = { type: 'image'; source: { type: 'base64'; media_type: string; data: string } };

type ContentBlock = { type: string; name?: string; input?: Record<string, unknown>; text?: string; thinking?: string };

type CliEvent =
  | { type: 'system'; subtype: 'init'; session_id: string; model: string }
  | { type: 'assistant'; message: { content: ContentBlock[] } }
  | { type: 'content_block_delta'; delta: { type: string; text?: string; thinking?: string } }
  | {
      type: 'result';
      result: string;
      session_id: string;
      cost_usd: number | null;
      model: string;
      is_error: boolean;
      duration_ms: number | null;
      usage?: { input_tokens?: number; output_tokens?: number };
    };

// ── ClaudeProcess: one long-running CLI subprocess ───────────

class ClaudeProcess {
  private _proc: Subprocess | null = null;
  private _sessionId: string | null = null;
  private _mutex = new Mutex();
  private _reader: ReadableStreamDefaultReader<string> | null = null;
  private _buffer = '';

  constructor(
    private readonly opts: {
      model: string;
      allowedTools: string[];
      systemPrompt: string;
      cwd: string;
      resumeSessionId?: string | null;
    },
  ) {}

  get isRunning() {
    return this._proc !== null && !this._proc.killed;
  }
  get sessionId() {
    return this._sessionId;
  }

  async start(): Promise<void> {
    const args = [
      'claude',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
    ];
    if (this.opts.resumeSessionId) args.push('--resume', this.opts.resumeSessionId);
    if (this.opts.model) args.push('--model', this.opts.model);
    if (this.opts.allowedTools.length > 0) {
      args.push('--allowedTools', this.opts.allowedTools.join(','));
    } else {
      args.push('--dangerously-skip-permissions');
    }
    args.push('--append-system-prompt', this.opts.systemPrompt);

    // Clean env to prevent nested Claude Code issues
    const env = { ...process.env };
    delete env['CLAUDECODE'];
    delete env['CLAUDE_CODE_ENTRYPOINT'];

    this._proc = Bun.spawn(args, {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      cwd: this.opts.cwd,
      env,
    });

    const decoder = new TextDecoderStream();
    (this._proc.stdout as ReadableStream<Uint8Array>)
      .pipeTo(decoder.writable as WritableStream<Uint8Array>)
      .catch(() => {});
    this._reader = decoder.readable.getReader() as ReadableStreamDefaultReader<string>;
    this._buffer = '';
  }

  /** Send a user message and yield CLI events until the result arrives. */
  async *exchange(text: string, attachments?: Attachment[]): AsyncGenerator<CliEvent> {
    await this._mutex.acquire();
    try {
      if (!this.isRunning) throw new Error('Process not running');

      const content = this._buildContent(text, attachments);
      await this._writeln(
        JSON.stringify({ type: 'user', message: { role: 'user', content } }),
      );

      while (true) {
        const line = await this._readLine();
        if (line === null) break;

        let evt: CliEvent;
        try {
          evt = JSON.parse(line) as CliEvent;
        } catch {
          continue;
        }

        if (evt.type === 'system' && 'subtype' in evt && evt.subtype === 'init') {
          this._sessionId = evt.session_id;
          continue;
        }
        if (evt.type === 'result') {
          if ('session_id' in evt && evt.session_id) this._sessionId = evt.session_id;
          yield evt;
          return;
        }
        yield evt;
      }
    } finally {
      this._mutex.release();
    }
  }

  async terminate(): Promise<void> {
    if (!this._proc) return;
    this._reader?.cancel().catch(() => {});
    this._reader = null;
    if (this.isRunning) {
      try {
        (this._proc.stdin as FileSink).end();
        await Promise.race([this._proc.exited, new Promise((r) => setTimeout(r, 5000))]);
      } catch {}
      if (!this._proc.killed) {
        this._proc.kill();
        try { await this._proc.exited; } catch {}
      }
    }
    this._proc = null;
  }

  private _buildContent(text: string, attachments?: Attachment[]): string | Array<TextBlock | ImageBlock> {
    const images = attachments?.filter((a) => a.mediaType === 'image') ?? [];
    if (images.length === 0) return text;
    const blocks: Array<TextBlock | ImageBlock> = [{ type: 'text', text }];
    for (const img of images) {
      blocks.push({
        type: 'image',
        source: { type: 'base64', media_type: detectMime(img.buffer), data: img.buffer.toString('base64') },
      });
    }
    return blocks;
  }

  private async _writeln(data: string): Promise<void> {
    const stdin = this._proc?.stdin as FileSink | undefined;
    if (!stdin) throw new Error('stdin not available');
    stdin.write(data + '\n');
    await stdin.flush();
  }

  private async _readLine(): Promise<string | null> {
    if (!this._reader) return null;
    try {
      while (true) {
        const nl = this._buffer.indexOf('\n');
        if (nl !== -1) {
          const line = this._buffer.slice(0, nl).trim();
          this._buffer = this._buffer.slice(nl + 1);
          if (line) return line;
          continue;
        }
        const { value, done } = await this._reader.read();
        if (done) return null;
        this._buffer += value;
      }
    } catch {
      return null;
    }
  }
}

function detectMime(buf: Buffer): string {
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (buf[0] === 0x47 && buf[1] === 0x49) return 'image/gif';
  return 'image/jpeg';
}

// ── ClaudeCodeAgent ──────────────────────────────────────────

const IDLE_TIMEOUT_MS = 20 * 60 * 1000;
const SESSIONS_PATH = join(RUNCLAW_HOME, 'cache', 'sessions.json');

export class ClaudeCodeAgent implements Agent {
  readonly kind = 'claude_code';
  readonly model: string;

  private _pool = new Map<string, ClaudeProcess>();
  private _lastUsed = new Map<string, number>();
  private _sessionIds = new Map<string, string>();
  private _lastActiveDate = new Map<string, string>();
  private _cleanupTimer: ReturnType<typeof setInterval> | null = null;

  private _flushSessions = debouncedFlush(() => {
    try {
      const dir = join(RUNCLAW_HOME, 'cache');
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      writeFileSync(SESSIONS_PATH, JSON.stringify(Object.fromEntries(this._sessionIds), null, 2));
    } catch (err) {
      log.warn(`Failed to flush sessions: ${err}`);
    }
  }, 2000);

  constructor(
    private readonly opts: {
      model: string;
      allowedTools: string[];
      systemPrompt: string;
      workspacesDir: string;
      skillsDir: string;
      mcpServers?: Record<string, McpServerConfig>;
    },
  ) {
    this.model = opts.model;
    this._loadSessions();
  }

  // ── Agent interface ────────────────────────────────────────

  async run(request: RunRequest): Promise<RunResponse> {
    let response: RunResponse | null = null;
    for await (const event of this.stream(request)) {
      if (event.type === 'done') response = event.response;
    }
    if (!response) throw new Error('Stream ended without done event');
    return response;
  }

  async *stream(request: RunRequest): AsyncGenerator<AgentStreamEvent> {
    const t0 = Date.now();
    const textParts: string[] = [];
    const thinkingParts: string[] = [];
    let resultEvt: CliEvent & { type: 'result' } | null = null;

    const proc = await this._getOrCreate(request.conversationId);

    for await (const evt of proc.exchange(request.text, request.attachments)) {
      if (evt.type === 'assistant') {
        for (const block of evt.message.content) {
          if (block.type === 'tool_use' && block.name) {
            yield { type: 'tool_use', name: block.name, input: block.input };
          } else if (block.type === 'thinking' && block.thinking) {
            thinkingParts.push(block.thinking);
            yield { type: 'thinking_delta', text: block.thinking };
          }
        }
      } else if (evt.type === 'content_block_delta') {
        const d = evt.delta;
        if (d.type === 'text_delta' && d.text) {
          textParts.push(d.text);
          yield { type: 'text_delta', text: d.text };
        } else if (d.type === 'thinking_delta' && d.thinking) {
          thinkingParts.push(d.thinking);
          yield { type: 'thinking_delta', text: d.thinking };
        }
      } else if (evt.type === 'result') {
        resultEvt = evt as CliEvent & { type: 'result' };
      }
    }

    // Persist session ID for resume after idle reap
    if (resultEvt?.session_id) {
      this._sessionIds.set(request.conversationId, resultEvt.session_id);
      this._flushSessions();
    }

    yield {
      type: 'done',
      response: {
        text: resultEvt?.result || textParts.join(''),
        thinking: thinkingParts.length > 0 ? thinkingParts.join('') : null,
        sessionId: resultEvt?.session_id ?? null,
        costUsd: resultEvt?.cost_usd ?? null,
        inputTokens: resultEvt?.usage?.input_tokens ?? null,
        outputTokens: resultEvt?.usage?.output_tokens ?? null,
        elapsedMs: Date.now() - t0,
        model: resultEvt?.model ?? null,
      },
    };
  }

  getWorkspaceDir(conversationId: string): string {
    const dirName = conversationId.replace(/:/g, '_');
    return join(this.opts.workspacesDir, dirName);
  }

  async clearConversation(conversationId: string): Promise<void> {
    const proc = this._pool.get(conversationId);
    if (proc) {
      await proc.terminate();
      this._pool.delete(conversationId);
      this._lastUsed.delete(conversationId);
    }
    this._sessionIds.delete(conversationId);
    this._flushSessions();
    log.info(`Conversation cleared: "${conversationId}"`);
  }

  async dispose(): Promise<void> {
    if (this._cleanupTimer) clearInterval(this._cleanupTimer);
    await Promise.all([...this._pool.values()].map((p) => p.terminate()));
    this._pool.clear();
    log.info('Agent disposed');
  }

  // ── Internals ──────────────────────────────────────────────

  private _loadSessions() {
    try {
      if (!existsSync(SESSIONS_PATH)) return;
      const data = JSON.parse(readFileSync(SESSIONS_PATH, 'utf-8')) as Record<string, string>;
      for (const [id, sid] of Object.entries(data)) {
        this._sessionIds.set(id, sid);
      }
      log.info(`Loaded ${this._sessionIds.size} session(s)`);
    } catch {}
  }

  private async _getOrCreate(conversationId: string): Promise<ClaudeProcess> {
    // On date change, consolidate the previous day's log
    const today = new Date().toISOString().slice(0, 10);
    const prevDate = this._lastActiveDate.get(conversationId);
    this._lastActiveDate.set(conversationId, today);
    if (prevDate && prevDate !== today) {
      const wsDir = this.getWorkspaceDir(conversationId);
      consolidate(wsDir, this.model, prevDate).catch((err) =>
        log.warn(`Previous-day consolidation failed: ${err}`),
      );
    }

    const existing = this._pool.get(conversationId);
    if (existing?.isRunning) {
      this._lastUsed.set(conversationId, Date.now());
      return existing;
    }

    const cwd = this._prepareWorkspace(conversationId);
    const proc = new ClaudeProcess({
      model: this.opts.model,
      allowedTools: this.opts.allowedTools,
      systemPrompt: this._buildSystemPrompt(cwd),
      cwd,
      resumeSessionId: this._sessionIds.get(conversationId),
    });
    await proc.start();
    this._pool.set(conversationId, proc);
    this._lastUsed.set(conversationId, Date.now());
    this._scheduleCleanup();

    const resumeNote = this._sessionIds.has(conversationId) ? ' [resuming]' : '';
    log.info(`Started process for "${conversationId}"${resumeNote} (pool: ${this._pool.size})`);
    return proc;
  }

  /** Create workspace dir, copy templates, init memory, sync skills. */
  private _prepareWorkspace(conversationId: string): string {
    const dirName = conversationId.replace(/:/g, '_');
    const cwd = join(this.opts.workspacesDir, dirName);
    mkdirSync(cwd, { recursive: true });

    // Sync shared files as symlinks to global copies (shared across all workspaces)
    this._syncSharedFiles(cwd);

    // Copy non-personality templates as independent copies per workspace
    const templatesDir = join(import.meta.dir, '..', 'templates');
    if (existsSync(templatesDir)) {
      for (const file of readdirSync(templatesDir)) {
        if (!file.endsWith('.md')) continue;
        // Personality files are handled by _syncPersonalityFiles
        if (SHARED_FILES.includes(file)) continue;
        const dest = join(cwd, file);
        if (!existsSync(dest)) {
          writeFileSync(dest, readFileSync(join(templatesDir, file), 'utf-8'));
        }
      }
    }

    // Initialize memory directory with starter files
    this._initMemory(cwd);

    // Sync MCP server config (hot-reload from config file)
    this._syncMcpServers(cwd);

    // Sync skill symlinks
    this._syncSkills(cwd);
    return cwd;
  }

  /** Build a dynamic system prompt: base + global memory + recent conversation summaries. */
  private _buildSystemPrompt(cwd: string): string {
    const parts = [this.opts.systemPrompt];

    const globalMemory = readGlobalMemory();
    if (globalMemory.trim()) {
      parts.push(`## Long-term Memory\n${globalMemory}`);
    }

    const summaries = readRecentSummaries(cwd, 7);
    if (summaries.trim()) {
      parts.push(`## Recent Conversation Context (last 7 days)\n${summaries}`);
    }

    return parts.join('\n\n');
  }

  /**
   * Symlink shared files (IDENTITY.md, SOUL.md, USER.md, MEMORY.md) from
   * RUNCLAW_HOME into the workspace. Edits in any conversation are immediately
   * visible everywhere.
   */
  private _syncSharedFiles(cwd: string) {
    const templatesDir = join(import.meta.dir, '..', 'templates');

    for (const file of SHARED_FILES) {
      const globalPath = join(RUNCLAW_HOME, file);
      const dest = join(cwd, file);

      // Ensure global copy exists (initialize from template if needed)
      if (!existsSync(globalPath)) {
        const tmpl = join(templatesDir, file);
        if (existsSync(tmpl)) {
          writeFileSync(globalPath, readFileSync(tmpl, 'utf-8'));
        } else {
          continue;
        }
      }

      // Create or fix symlink
      try {
        const stat = lstatSync(dest);
        if (stat.isSymbolicLink() && readlinkSync(dest) === globalPath) continue;
        unlinkSync(dest);
      } catch {}

      try {
        symlinkSync(globalPath, dest);
      } catch (err) {
        log.warn(`Failed to link ${file}: ${err}`);
      }
    }
  }

  /** Write .mcp.json to workspace. Always includes the built-in memory server. */
  private _syncMcpServers(cwd: string) {
    // Re-read config so changes take effect without restarting
    let mcpServers: Record<string, McpServerConfig>;
    try {
      mcpServers = { ...loadConfig().mcpServers };
    } catch {
      mcpServers = { ...(this.opts.mcpServers ?? {}) };
    }

    // Auto-inject the built-in MCP server (memory + scheduler tools)
    const mcpServerPath = join(import.meta.dir, 'mcp', 'server.ts');
    mcpServers['runclaw'] = {
      type: 'stdio',
      command: 'bun',
      args: ['run', mcpServerPath],
      env: { RUNCLAW_WORKSPACES_DIR: this.opts.workspacesDir },
    };

    const mcpPath = join(cwd, '.mcp.json');
    writeFileSync(mcpPath, JSON.stringify({ mcpServers }, null, 2));
    log.info(`Wrote .mcp.json (${Object.keys(mcpServers).length} server(s))`);
  }

  /** Create memory/ dir for daily conversation logs. */
  private _initMemory(cwd: string) {
    mkdirSync(join(cwd, 'memory'), { recursive: true });
  }

  /**
   * Symlink the entire skills directory into workspace/.claude/skills.
   * This way all workspaces share the same skills, and any skill
   * installed by the agent (writing to .claude/skills/) goes to the
   * project-level directory through the symlink.
   */
  private _syncSkills(cwd: string) {
    const { skillsDir } = this.opts;
    mkdirSync(skillsDir, { recursive: true });

    const dest = join(cwd, '.claude', 'skills');
    mkdirSync(join(cwd, '.claude'), { recursive: true });

    try {
      const stat = lstatSync(dest);
      if (stat.isSymbolicLink()) {
        if (readlinkSync(dest) === skillsDir) return; // Already correct
        unlinkSync(dest);
      } else if (stat.isDirectory()) {
        // Real directory exists — skip to avoid data loss
        log.warn(`Skills dir is a real directory, skipping symlink: ${dest}`);
        return;
      }
    } catch {}

    try {
      symlinkSync(skillsDir, dest);
      log.debug(`Linked skills: ${dest} → ${skillsDir}`);
    } catch (err) {
      log.warn(`Failed to link skills dir: ${err}`);
    }
  }

  private _scheduleCleanup() {
    if (this._cleanupTimer) return;
    this._cleanupTimer = setInterval(() => this._reapIdle(), 60_000);
    if (typeof this._cleanupTimer.unref === 'function') this._cleanupTimer.unref();
  }

  private async _reapIdle() {
    const cutoff = Date.now() - IDLE_TIMEOUT_MS;
    for (const [id, ts] of this._lastUsed) {
      if (ts < cutoff) {
        log.info(`Reaping idle process: "${id}"`);
        // Trigger memory consolidation before reaping
        const wsDir = this.getWorkspaceDir(id);
        consolidate(wsDir, this.model).catch((err) =>
          log.warn(`Consolidation on reap failed: ${err}`),
        );
        await this._pool.get(id)?.terminate();
        this._pool.delete(id);
        this._lastUsed.delete(id);
      }
    }
    if (this._pool.size === 0 && this._cleanupTimer) {
      clearInterval(this._cleanupTimer);
      this._cleanupTimer = null;
    }
  }
}
