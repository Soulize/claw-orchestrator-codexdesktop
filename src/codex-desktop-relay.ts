/**
 * A client of Codex Desktop's own native tools pipe for all task execution.
 *
 * The wire format is a four-byte little-endian UTF-8 byte length followed by
 * JSON-RPC 2.0. This private Desktop protocol may change independently of the
 * CLI. A dedicated executor is reused or initialized once by a short-lived
 * app-server: never borrow a user conversation or change identity after refusal.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';

import {
  bootstrapDesktopExecutorThread,
  type BootstrapDesktopExecutorOptions,
  type BootstrapDesktopExecutorResult,
} from './codex-desktop-bootstrap.js';
import { withFileLock } from './kernel/file-lock.js';

export type JsonRecord = Record<string, unknown>;

export interface DesktopTool {
  name?: string;
  tool?: string;
  namespace?: string;
  inputSchema?: JsonRecord;
  description?: string;
}

export interface DesktopProject {
  projectId: string;
  projectKind?: string;
  path?: string;
  label?: string;
  hostId?: string;
  isGitRepository?: boolean;
}

export interface DesktopToolCallOptions {
  targetThreadId?: string;
  contextThreadId?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface CodexDesktopRelayOptions {
  pipePath?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  codexHome?: string;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  connectTimeoutMs?: number;
  /** Opt in to normal OS activation; no app process is killed or replaced. */
  autoLaunch?: boolean;
  /** Create an internal executor with a short-lived app-server on first tool call. */
  autoBootstrap?: boolean;
  codexBin?: string;
  bootstrapExecutor?: (options: BootstrapDesktopExecutorOptions) => Promise<BootstrapDesktopExecutorResult>;
  /** Injection seams for in-process tests, without touching a live Desktop. */
  connectSocket?: (pipePath: string) => Duplex;
  discoverPipePaths?: () => string[];
  launchDesktop?: () => Promise<void>;
}

export class CodexDesktopRelayError extends Error {
  readonly code: string | number;
  /** True once a write was attempted: a mutation must not be replayed. */
  readonly dispatched: boolean;

  constructor(message: string, code: string | number, dispatched = false) {
    super(message);
    this.name = 'CodexDesktopRelayError';
    this.code = code;
    this.dispatched = dispatched;
  }
}

export const CODEX_DESKTOP_MAX_FRAME_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const SELF_SCOPED_TOOLS = new Set([
  'list_attachments',
  'create_attachment',
  'remove_attachment',
  'read_thread_terminal',
]);
// Several native tools default to their calling thread. On a relay that would
// be the private executor, so never allow an omitted target for these tools.
const CROSS_THREAD_TOOLS = new Set([
  'read_thread',
  'send_message_to_thread',
  'fork_thread',
  'set_thread_title',
  'set_thread_archived',
  'move_thread_to_project',
  'navigate_to_codex_page',
  'open_in_codex',
]);
// Unknown tools are mutations for replay purposes, regardless of their name.
const READ_TOOLS = new Set([
  'list_projects',
  'list_threads',
  'read_thread',
  'wait_threads',
  'get_usage_limits',
  'list_attachments',
  'read_thread_terminal',
]);
const TRANSPORT_ERRORS = new Set([
  'NATIVE_PIPE_UNAVAILABLE',
  'NATIVE_CONNECTION_CLOSED',
  'NATIVE_DELIVERY_UNCONFIRMED',
]);

interface PendingRequest {
  socket: Duplex;
  dispatched: boolean;
  resolve: (value: unknown) => void;
  reject: (error: CodexDesktopRelayError) => void;
}

function record(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function systemCode(error: unknown): string | undefined {
  return record(error) && typeof error.code === 'string' ? error.code : undefined;
}

function readConfig(file: string): JsonRecord | undefined {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return record(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function frame(message: JsonRecord): Buffer {
  let payload: Buffer;
  try {
    payload = Buffer.from(JSON.stringify(message), 'utf8');
  } catch (error) {
    throw new CodexDesktopRelayError(`Cannot encode Desktop request: ${errorMessage(error)}`, 'RELAY_BAD_REQUEST');
  }
  if (payload.length === 0 || payload.length > CODEX_DESKTOP_MAX_FRAME_BYTES) {
    throw new CodexDesktopRelayError('Codex Desktop request exceeds the 8 MiB frame limit', 'RELAY_MESSAGE_TOO_LARGE');
  }
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

function decodeToolResult(value: unknown): unknown {
  if (!record(value)) return value;
  if (value.success === false || value.isError === true) {
    const items = value.contentItems ?? value.content;
    const detail = Array.isArray(items)
      ? items
          .filter(record)
          .map((item) => (typeof item.text === 'string' ? item.text : ''))
          .join('\n')
          .slice(0, 2000)
      : '';
    throw new CodexDesktopRelayError(detail || 'Codex Desktop rejected the tool call', 'NATIVE_DISPATCH_FAILED', true);
  }
  let decoded: unknown = value.structuredContent;
  if (decoded === undefined) {
    const items = value.contentItems ?? value.content;
    if (Array.isArray(items)) {
      const content = items
        .filter(record)
        .filter((item) => item.type === 'inputText' || item.type === 'text')
        .map((item) => (typeof item.text === 'string' ? item.text : ''))
        .join('\n');
      if (content) {
        try {
          decoded = JSON.parse(content) as unknown;
        } catch {
          decoded = { text: content };
        }
      }
    }
  }
  decoded ??= value;
  if (record(decoded) && (decoded.isError === true || decoded.success === false)) {
    throw new CodexDesktopRelayError('Codex Desktop rejected the tool call', 'NATIVE_DISPATCH_FAILED', true);
  }
  return decoded;
}

/** Only the known tools namespace is considered; ambiguity is an error, not a guess. */
function windowsPipePaths(): string[] {
  const prefix = '\\\\.\\pipe\\';
  return fs
    .readdirSync(prefix)
    .filter((entry) => /^codex-app-tools-[a-z0-9-]+$/i.test(entry))
    .map((entry) => `${prefix}${entry}`);
}

/** Normal activation of the registered Codex Desktop Store app, with no custom launch flags. */
function activateWindowsDesktop(): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('explorer.exe', ['shell:AppsFolder\\OpenAI.Codex_2p2nqsd0c76g0!App'], { windowsHide: true }, (error) => {
      if (error)
        reject(
          new CodexDesktopRelayError(`Could not activate Codex Desktop: ${error.message}`, 'DESKTOP_LAUNCH_FAILED'),
        );
      else resolve();
    });
  });
}

export class CodexDesktopRelay {
  private readonly options: CodexDesktopRelayOptions;
  private readonly env: NodeJS.ProcessEnv;
  private readonly configFile: string;
  private readonly codexConfigFile: string;
  private readonly homeDir: string;
  private readonly codexHome: string;
  private bootstrapping?: Promise<JsonRecord>;
  private socket?: Duplex;
  private connectingSocket?: Duplex;
  private connecting?: Promise<void>;
  private pipePath?: string;
  private generation = 0;
  private nextId = 1;
  private disposed = false;
  private launched = false;
  private readonly pending = new Map<number, PendingRequest>();
  private tools?: DesktopTool[];
  private listingTools?: Promise<DesktopTool[]>;
  private lastError?: CodexDesktopRelayError;

  constructor(options: CodexDesktopRelayOptions = {}) {
    this.options = options;
    this.env = options.env ?? process.env;
    this.homeDir = options.homeDir ?? os.homedir();
    this.codexHome = options.codexHome ?? this.env.CODEX_HOME ?? path.join(this.homeDir, '.codex');
    this.configFile = path.join(this.homeDir, '.claw-orchestrator', 'codex-desktop-relay.json');
    this.codexConfigFile = path.join(this.codexHome, 'native-relay.json');
  }

  configuredExecutor(): { threadId: string; source: string } | undefined {
    for (const name of ['CLAWO_CODEX_DESKTOP_EXECUTOR_THREAD', 'CODEX_RELAY_ID']) {
      const threadId = text(this.env[name]);
      if (threadId) return { threadId, source: name };
    }
    for (const file of [this.configFile, this.codexConfigFile]) {
      const config = readConfig(file);
      const threadId = text(config?.relayThreadId) ?? text(config?.executorThreadId);
      if (threadId) return { threadId, source: file };
    }
    return undefined;
  }

  /** Persist only an explicitly supplied executor; no thread is discovered or created here. */
  setConfiguredExecutorThread(id: string): void {
    const threadId = text(id);
    if (!threadId) throw new CodexDesktopRelayError('An explicit executor thread id is required', 'RELAY_BAD_REQUEST');
    const config = readConfig(this.configFile) ?? {};
    fs.mkdirSync(path.dirname(this.configFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.configFile, JSON.stringify({ ...config, relayThreadId: threadId }, null, 2) + '\n', {
      mode: 0o600,
    });
  }

  isAutoBootstrapEnabled(): boolean {
    if (this.options.autoBootstrap !== undefined) return this.options.autoBootstrap;
    if (/^(1|true)$/i.test(this.env.CLAWO_CODEX_DESKTOP_NO_BOOTSTRAP ?? '')) return false;
    return !/^(0|false)$/i.test(this.env.CLAWO_CODEX_DESKTOP_AUTO_BOOTSTRAP ?? '');
  }

  /** Create only the internal calling context; user tasks never run on this app-server. */
  async bootstrapExecutor(
    options: { force?: boolean; signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<JsonRecord> {
    if (this.disposed) throw new CodexDesktopRelayError('Codex Desktop relay is disposed', 'RELAY_DISPOSED');
    if (options.signal?.aborted) throw new CodexDesktopRelayError('Relay bootstrap aborted before starting', 'ABORTED');
    if (!options.force && this.configuredExecutor()) return { ...this.status(), bootstrapped: false, reused: true };
    if (!options.force && this.bootstrapping) return this.bootstrapping;
    const operation = (async (): Promise<JsonRecord> => {
      const result = await (this.options.bootstrapExecutor ?? bootstrapDesktopExecutorThread)({
        homeDir: this.homeDir,
        codexHome: this.codexHome,
        env: this.env,
        codexBin: this.options.codexBin,
        platform: this.options.platform,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      });
      if (this.disposed) throw new CodexDesktopRelayError('Codex Desktop relay is disposed', 'RELAY_DISPOSED');
      if (options.signal?.aborted) throw new CodexDesktopRelayError('Relay bootstrap aborted', 'ABORTED');
      const threadId = text(result.threadId);
      if (!threadId) throw new Error('Codex app-server created no relay executor thread id');
      const persisted = withFileLock(
        `${this.configFile}.lock`,
        () => {
          const existing = readConfig(this.configFile) ?? {};
          if (!options.force && (text(existing.relayThreadId) ?? text(existing.executorThreadId))) return false;
          fs.writeFileSync(
            this.configFile,
            JSON.stringify(
              {
                ...existing,
                relayThreadId: threadId,
                bootstrappedAt: new Date().toISOString(),
                bootstrappedBy: 'claw-orchestrator',
              },
              null,
              2,
            ) + '\n',
            { mode: 0o600 },
          );
          return true;
        },
        { createParent: true },
      );
      if (!persisted.ok) throw new Error(`Could not persist Relay executor: ${persisted.error}`);
      this.lastError = undefined;
      return {
        ...this.status(),
        bootstrapped: persisted.value,
        reused: !persisted.value,
        bootstrapBin: result.bin,
        released: result.released,
      };
    })();
    this.bootstrapping = operation;
    try {
      return await operation;
    } catch (error) {
      const code = error instanceof Error && error.name === 'AbortError' ? 'ABORTED' : systemCode(error);
      const failure = new CodexDesktopRelayError(
        errorMessage(error),
        code === 'ABORTED' || code === 'RELAY_DISPOSED' ? code : 'RELAY_BOOTSTRAP_FAILED',
        false,
      );
      this.lastError = failure;
      throw failure;
    } finally {
      if (this.bootstrapping === operation) this.bootstrapping = undefined;
    }
  }

  status(): JsonRecord {
    const executor = this.configuredExecutor();
    return {
      connected: !!this.socket && !this.socket.destroyed,
      disposed: this.disposed,
      pipePath: this.pipePath ?? this.explicitPipePath(),
      executorThreadId: executor?.threadId,
      executorSource: executor?.source,
      configured: !!executor,
      autoBootstrap: this.isAutoBootstrapEnabled(),
      cachedToolCount: this.tools?.length ?? 0,
      ...(this.lastError
        ? { code: this.lastError.code, error: this.lastError.message, dispatched: this.lastError.dispatched }
        : {}),
    };
  }

  async connect(): Promise<void> {
    // Connecting and reading the advertised catalog never bootstrap an executor.
    // Only tools/call may initialize the internal context before native dispatch.
    if (this.disposed) throw new CodexDesktopRelayError('Codex Desktop relay is disposed', 'RELAY_DISPOSED');
    if (this.socket && !this.socket.destroyed) return;
    if (this.connecting) return this.connecting;
    const generation = this.generation;
    const operation = this.open(generation);
    this.connecting = operation;
    try {
      await operation;
      this.lastError = undefined;
    } catch (error) {
      const failure =
        error instanceof CodexDesktopRelayError
          ? error
          : new CodexDesktopRelayError(errorMessage(error), systemCode(error) ?? 'NATIVE_PIPE_UNAVAILABLE');
      this.lastError = failure;
      throw failure;
    } finally {
      if (this.connecting === operation) this.connecting = undefined;
    }
  }

  async listTools(): Promise<DesktopTool[]> {
    if (this.disposed) throw new CodexDesktopRelayError('Codex Desktop relay is disposed', 'RELAY_DISPOSED');
    if (this.tools && this.socket && !this.socket.destroyed) return structuredClone(this.tools);
    if (!this.listingTools) {
      this.listingTools = (async () => {
        const response = await this.request('tools/list', { threadStartKind: 'all' }, {}, true);
        const raw = Array.isArray(response) ? response : record(response) ? response.tools : undefined;
        if (!Array.isArray(raw) || !raw.every(record)) {
          throw new CodexDesktopRelayError(
            'Codex Desktop returned an invalid tool catalog',
            'NATIVE_BAD_RESPONSE',
            true,
          );
        }
        const tools: DesktopTool[] = [];
        for (const tool of raw) {
          if (tool.namespace !== undefined && tool.namespace !== 'codex_app') continue;
          const name = text(tool.name);
          const nativeTool = text(tool.tool);
          if ((!name && !nativeTool) || (tool.inputSchema !== undefined && !record(tool.inputSchema))) {
            throw new CodexDesktopRelayError(
              'Codex Desktop returned an invalid tool descriptor',
              'NATIVE_BAD_RESPONSE',
              true,
            );
          }
          tools.push({
            ...(name ? { name } : {}),
            ...(nativeTool ? { tool: nativeTool } : {}),
            ...(typeof tool.namespace === 'string' ? { namespace: tool.namespace } : {}),
            ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
            ...(record(tool.inputSchema) ? { inputSchema: tool.inputSchema } : {}),
          });
        }
        this.tools = structuredClone(tools);
        return tools;
      })();
    }
    const operation = this.listingTools;
    try {
      return structuredClone(await operation);
    } finally {
      if (this.listingTools === operation) this.listingTools = undefined;
    }
  }

  async callTool<T = JsonRecord>(tool: string, args: JsonRecord, options: DesktopToolCallOptions = {}): Promise<T> {
    if (this.disposed) throw new CodexDesktopRelayError('Codex Desktop relay is disposed', 'RELAY_DISPOSED');
    if (options.signal?.aborted)
      throw new CodexDesktopRelayError('Codex Desktop call aborted before dispatch', 'ABORTED');
    const name = text(tool)?.replace(/^codex_app\./, '');
    if (!name || !record(args))
      throw new CodexDesktopRelayError('A tool name and argument object are required', 'RELAY_BAD_REQUEST');
    try {
      // Validate and dispatch the same argument snapshot across async discovery.
      args = structuredClone(args);
    } catch (error) {
      throw new CodexDesktopRelayError(`Cannot copy Desktop arguments: ${errorMessage(error)}`, 'RELAY_BAD_REQUEST');
    }
    if (!this.configuredExecutor()) {
      if (!this.isAutoBootstrapEnabled()) this.requireExecutor();
      // A disconnected/unavailable Desktop must not cause an orphan bootstrap.
      await this.connect();
      await this.bootstrapExecutor({ signal: options.signal, timeoutMs: options.timeoutMs });
      if (!this.configuredExecutor())
        throw new CodexDesktopRelayError('Relay bootstrap did not configure an executor', 'RELAY_BOOTSTRAP_FAILED');
    }
    const executorThreadId = this.requireExecutor();
    if (options.signal?.aborted)
      throw new CodexDesktopRelayError('Codex Desktop call aborted before dispatch', 'ABORTED');
    const selfScoped = SELF_SCOPED_TOOLS.has(name);
    let contextThreadId = executorThreadId;
    if (selfScoped) {
      contextThreadId = text(options.contextThreadId) ?? '';
      if (
        !contextThreadId ||
        (options.targetThreadId && options.targetThreadId !== contextThreadId) ||
        (text(args.threadId) && args.threadId !== contextThreadId)
      ) {
        throw new CodexDesktopRelayError(
          'This self-scoped tool requires an explicit matching contextThreadId',
          'RELAY_CONTEXT_REQUIRED',
        );
      }
    } else {
      if (options.contextThreadId && options.contextThreadId !== executorThreadId) {
        throw new CodexDesktopRelayError('Cross-thread tools must run on the configured executor', 'RELAY_BAD_REQUEST');
      }
      if (CROSS_THREAD_TOOLS.has(name) && !text(args.threadId)) {
        throw new CodexDesktopRelayError(
          'An explicit target threadId is required for this cross-thread tool',
          'RELAY_TARGET_REQUIRED',
        );
      }
      const targets = [options.targetThreadId, text(args.threadId)];
      if (Array.isArray(args.targets)) {
        targets.push(...args.targets.filter(record).map((target) => text(target.threadId)));
      }
      if (targets.includes(executorThreadId)) {
        throw new CodexDesktopRelayError(
          'The dedicated relay executor cannot be a cross-thread target',
          'RELAY_EXECUTOR_IS_TARGET',
        );
      }
    }
    let catalog: DesktopTool[];
    try {
      catalog = await this.catalogForCall(options.signal);
    } catch (error) {
      // A catalog write is not dispatch of the caller's requested mutation.
      throw new CodexDesktopRelayError(
        errorMessage(error),
        error instanceof CodexDesktopRelayError ? error.code : 'NATIVE_PIPE_UNAVAILABLE',
        false,
      );
    }
    if (this.requireExecutor() !== executorThreadId) {
      throw new CodexDesktopRelayError('The configured executor changed before dispatch', 'RELAY_EXECUTOR_CHANGED');
    }
    if (!catalog.some((entry) => (entry.tool ?? entry.name)?.replace(/^codex_app\./, '') === name)) {
      throw new CodexDesktopRelayError(
        `Codex Desktop does not advertise codex_app.${name}`,
        'DESKTOP_TOOL_UNAVAILABLE',
      );
    }
    const result = await this.request(
      'tools/call',
      {
        namespace: 'codex_app',
        tool: name,
        arguments: args,
        callerSource: 'codex',
        threadId: contextThreadId,
        turnId: `clawo-codex-desktop-turn-${randomUUID()}`,
        callId: `clawo-codex-desktop-${randomUUID()}`,
      },
      options,
      READ_TOOLS.has(name),
    );
    return decodeToolResult(result) as T;
  }

  listProjects(): Promise<{ projects: DesktopProject[] }> {
    return this.callTool('list_projects', {});
  }

  listThreads(options: JsonRecord = {}): Promise<JsonRecord> {
    return this.optionTool('list_threads', options);
  }

  readThread(options: JsonRecord & { threadId: string }): Promise<JsonRecord> {
    return this.optionTool('read_thread', options);
  }

  createThread(options: JsonRecord): Promise<JsonRecord> {
    return this.optionTool('create_thread', options);
  }

  sendMessageToThread(options: JsonRecord & { threadId: string }): Promise<JsonRecord> {
    return this.optionTool('send_message_to_thread', options);
  }

  forkThread(options: JsonRecord & { threadId: string }): Promise<JsonRecord> {
    return this.optionTool('fork_thread', options);
  }

  waitThreads(targets: readonly JsonRecord[], timeoutMs: number, signal?: AbortSignal): Promise<JsonRecord> {
    return this.callTool(
      'wait_threads',
      { targets, timeoutMs },
      { signal, timeoutMs: Math.max(timeoutMs + 5000, this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS) },
    );
  }

  setThreadTitle(threadId: string, title: string): Promise<JsonRecord> {
    return this.callTool('set_thread_title', { threadId, title }, { targetThreadId: threadId });
  }

  setThreadArchived(threadId: string, archived: boolean): Promise<JsonRecord> {
    return this.callTool('set_thread_archived', { threadId, archived }, { targetThreadId: threadId });
  }

  moveThreadToProject(threadId: string, projectId: string | null): Promise<JsonRecord> {
    return this.callTool('move_thread_to_project', { threadId, projectId }, { targetThreadId: threadId });
  }

  navigateToThread(threadId: string): Promise<JsonRecord> {
    return this.callTool('navigate_to_codex_page', { threadId }, { targetThreadId: threadId });
  }

  openInCodex(options: JsonRecord): Promise<JsonRecord> {
    return this.optionTool('open_in_codex', options);
  }

  getUsageLimits(): Promise<JsonRecord> {
    return this.callTool('get_usage_limits', {});
  }

  listAttachments(threadId: string): Promise<JsonRecord> {
    return this.callTool('list_attachments', {}, { contextThreadId: threadId });
  }

  createAttachment(threadId: string, payload: JsonRecord): Promise<JsonRecord> {
    return this.callTool('create_attachment', payload, { contextThreadId: threadId });
  }

  removeAttachment(threadId: string, payload: JsonRecord): Promise<JsonRecord> {
    return this.callTool('remove_attachment', payload, { contextThreadId: threadId });
  }

  readThreadTerminal(threadId: string): Promise<JsonRecord> {
    return this.callTool('read_thread_terminal', {}, { contextThreadId: threadId });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation++;
    this.tools = undefined;
    for (const pending of [...this.pending.values()]) {
      pending.reject(
        new CodexDesktopRelayError(
          'Codex Desktop relay disposed before confirmation',
          'RELAY_DISPOSED',
          pending.dispatched,
        ),
      );
    }
    const socket = this.socket;
    this.socket = undefined;
    socket?.destroy();
    this.connectingSocket?.destroy();
  }

  private catalogForCall(signal?: AbortSignal): Promise<DesktopTool[]> {
    if (!signal) return this.listTools();
    if (signal.aborted)
      return Promise.reject(new CodexDesktopRelayError('Codex Desktop call aborted before dispatch', 'ABORTED'));
    return new Promise((resolve, reject) => {
      const abort = (): void => {
        signal.removeEventListener('abort', abort);
        reject(new CodexDesktopRelayError('Codex Desktop call aborted before dispatch', 'ABORTED'));
      };
      signal.addEventListener('abort', abort, { once: true });
      // A shared catalog request is not this caller's tool call. Abort its wait,
      // not the catalog that another caller may still be using.
      this.listTools().then(
        (tools) => {
          signal.removeEventListener('abort', abort);
          resolve(tools);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', abort);
          reject(error);
        },
      );
    });
  }

  private optionTool(tool: string, options: JsonRecord): Promise<JsonRecord> {
    const { signal, timeoutMs, ...args } = options;
    return this.callTool(tool, args, {
      targetThreadId: text(args.threadId),
      signal: signal as AbortSignal | undefined,
      timeoutMs: typeof timeoutMs === 'number' ? timeoutMs : undefined,
    });
  }

  private requireExecutor(): string {
    const executor = this.configuredExecutor();
    if (executor) return executor.threadId;
    throw new CodexDesktopRelayError(
      'No dedicated Codex Desktop executor is configured. Set CLAWO_CODEX_DESKTOP_EXECUTOR_THREAD or CODEX_RELAY_ID, or explicitly configure relayThreadId in the relay configuration file.',
      'RELAY_THREAD_UNCONFIGURED',
    );
  }

  private explicitPipePath(): string | undefined {
    return (
      text(this.options.pipePath) ??
      text(this.env.CLAWO_CODEX_DESKTOP_PIPE) ??
      text(this.env.CLAWO_CODEX_DESKTOP_PIPE_PATH) ??
      text(this.env.CODEX_APP_TOOLS_PIPE) ??
      text(this.env.CODEX_APP_TOOLS_PIPE_PATH)
    );
  }

  private resolvePipePath(): string {
    const explicit = this.explicitPipePath();
    if (explicit) return explicit;
    if ((this.options.platform ?? process.platform) !== 'win32') {
      throw new CodexDesktopRelayError(
        'Set CODEX_APP_TOOLS_PIPE_PATH to the authorized Codex Desktop native tools pipe',
        'NATIVE_PIPE_UNAVAILABLE',
      );
    }
    let paths: string[];
    try {
      paths = [...new Set((this.options.discoverPipePaths ?? windowsPipePaths)())];
    } catch (error) {
      throw new CodexDesktopRelayError(
        `Cannot discover the Codex Desktop pipe: ${errorMessage(error)}`,
        systemCode(error) ?? 'NATIVE_PIPE_UNAVAILABLE',
      );
    }
    if (paths.length !== 1) {
      throw new CodexDesktopRelayError(
        paths.length
          ? 'Multiple Codex Desktop native tools pipes exist; configure the authorized pipe explicitly'
          : 'No Codex Desktop native tools pipe is available; open Desktop or configure its pipe explicitly',
        paths.length ? 'NATIVE_PIPE_AMBIGUOUS' : 'NATIVE_PIPE_UNAVAILABLE',
      );
    }
    return paths[0];
  }

  private async open(generation: number): Promise<void> {
    try {
      this.pipePath = this.resolvePipePath();
    } catch (error) {
      if (
        !(error instanceof CodexDesktopRelayError) ||
        error.code !== 'NATIVE_PIPE_UNAVAILABLE' ||
        !this.options.autoLaunch ||
        this.launched ||
        (this.options.platform ?? process.platform) !== 'win32'
      )
        throw error;
      this.launched = true;
      await (this.options.launchDesktop ?? activateWindowsDesktop)();
      this.pipePath = this.resolvePipePath();
    }
    if (this.disposed || generation !== this.generation) {
      throw new CodexDesktopRelayError('Codex Desktop relay disposed while connecting', 'RELAY_DISPOSED');
    }
    const socket = (this.options.connectSocket ?? ((pipePath) => net.createConnection({ path: pipePath })))(
      this.pipePath,
    );
    this.connectingSocket = socket;
    let buffer: Buffer = Buffer.alloc(0);
    let connected = false;
    let failed = false;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => fail(new CodexDesktopRelayError('Timed out connecting to Codex Desktop', 'NATIVE_PIPE_UNAVAILABLE')),
        this.options.connectTimeoutMs ?? this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      );
      timer.unref?.();
      const fail = (error: CodexDesktopRelayError): void => {
        if (failed) return;
        failed = true;
        clearTimeout(timer);
        this.lastError = error;
        if (this.socket === socket) {
          this.socket = undefined;
          this.tools = undefined;
        }
        if (this.connectingSocket === socket) this.connectingSocket = undefined;
        for (const entry of [...this.pending.values()]) {
          if (entry.socket === socket)
            entry.reject(new CodexDesktopRelayError(error.message, error.code, entry.dispatched));
        }
        if (!connected) reject(error);
        socket.destroy();
      };
      socket.once('connect', () => {
        if (failed) return;
        if (this.disposed || generation !== this.generation) {
          fail(new CodexDesktopRelayError('Codex Desktop relay disposed while connecting', 'RELAY_DISPOSED'));
          return;
        }
        connected = true;
        clearTimeout(timer);
        this.socket = socket;
        this.connectingSocket = undefined;
        resolve();
      });
      socket.on('data', (chunk: Buffer) => {
        if (failed) return;
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 4) {
          const length = buffer.readUInt32LE(0);
          if (!length || length > CODEX_DESKTOP_MAX_FRAME_BYTES) {
            fail(
              new CodexDesktopRelayError(
                'Invalid Codex Desktop frame length (limit: 8 MiB)',
                'NATIVE_BAD_RESPONSE',
                true,
              ),
            );
            return;
          }
          if (buffer.length < length + 4) return;
          let response: unknown;
          try {
            response = JSON.parse(
              new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(4, length + 4)),
            ) as unknown;
          } catch {
            fail(new CodexDesktopRelayError('Malformed Codex Desktop JSON frame', 'NATIVE_BAD_RESPONSE', true));
            return;
          }
          buffer = buffer.subarray(length + 4);
          if (!record(response) || response.jsonrpc !== '2.0') {
            fail(new CodexDesktopRelayError('Invalid Codex Desktop JSON-RPC response', 'NATIVE_BAD_RESPONSE', true));
            return;
          }
          if (!Object.hasOwn(response, 'id') && typeof response.method === 'string') continue;
          if (typeof response.id !== 'number' || !Number.isSafeInteger(response.id)) {
            fail(new CodexDesktopRelayError('Invalid Codex Desktop response id', 'NATIVE_BAD_RESPONSE', true));
            return;
          }
          const entry = this.pending.get(response.id);
          if (!entry || entry.socket !== socket) continue;
          if (record(response.error)) {
            entry.reject(
              new CodexDesktopRelayError(
                text(response.error.message) ?? 'Codex Desktop rejected the request',
                typeof response.error.code === 'number' || typeof response.error.code === 'string'
                  ? response.error.code
                  : 'NATIVE_DISPATCH_FAILED',
                entry.dispatched,
              ),
            );
          } else if (Object.hasOwn(response, 'result')) entry.resolve(response.result);
          else
            entry.reject(
              new CodexDesktopRelayError(
                'Codex Desktop response has no result',
                'NATIVE_BAD_RESPONSE',
                entry.dispatched,
              ),
            );
        }
      });
      socket.on('error', (error: Error) => {
        const code = systemCode(error);
        fail(
          new CodexDesktopRelayError(
            `Codex Desktop pipe failed: ${error.message}`,
            code === 'EACCES' || code === 'EPERM'
              ? code
              : connected
                ? 'NATIVE_CONNECTION_CLOSED'
                : 'NATIVE_PIPE_UNAVAILABLE',
          ),
        );
      });
      socket.on('close', () =>
        fail(
          new CodexDesktopRelayError(
            'Codex Desktop pipe closed before confirming delivery',
            connected ? 'NATIVE_CONNECTION_CLOSED' : 'NATIVE_PIPE_UNAVAILABLE',
          ),
        ),
      );
    });
  }

  private async request(
    method: string,
    params: JsonRecord,
    options: DesktopToolCallOptions,
    safeRead: boolean,
  ): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.requestOnce(method, params, options);
      } catch (error) {
        if (
          !(error instanceof CodexDesktopRelayError) ||
          !safeRead ||
          attempt !== 0 ||
          !TRANSPORT_ERRORS.has(String(error.code)) ||
          options.signal?.aborted ||
          this.disposed
        )
          throw error;
        // Only known reads get one reconnect. Never replay a possibly delivered mutation.
      }
    }
  }

  private async requestOnce(method: string, params: JsonRecord, options: DesktopToolCallOptions): Promise<unknown> {
    const id = this.nextId++;
    const payload = frame({ jsonrpc: '2.0', id, method, params });
    if (options.signal?.aborted)
      throw new CodexDesktopRelayError('Codex Desktop call aborted before dispatch', 'ABORTED');
    await this.connect();
    if (options.signal?.aborted)
      throw new CodexDesktopRelayError('Codex Desktop call aborted before dispatch', 'ABORTED');
    const socket = this.socket;
    if (!socket || socket.destroyed || !socket.writable) {
      throw new CodexDesktopRelayError('Codex Desktop pipe closed before dispatch', 'NATIVE_PIPE_UNAVAILABLE');
    }
    return new Promise((resolve, reject) => {
      let finished = false;
      const finish = (error?: CodexDesktopRelayError, value?: unknown): void => {
        if (finished) return;
        finished = true;
        this.pending.delete(id);
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
        if (error) {
          this.lastError = error;
          reject(error);
        } else {
          this.lastError = undefined;
          resolve(value);
        }
      };
      const cancel = (): void => {
        // Native cancellation uses the original request id on this exact socket.
        if (entry.dispatched && !socket.destroyed && socket.writable) {
          try {
            socket.write(frame({ id, method: 'tools/cancel', jsonrpc: '2.0' }), () => {});
          } catch {
            // Cancellation is best effort, not proof that delivery did not occur.
          }
        }
      };
      const abort = (): void => {
        // Remove the pending call before cancel can elicit a same-id response.
        finish(
          new CodexDesktopRelayError(
            'Codex Desktop call aborted; delivery may have occurred',
            'ABORTED',
            entry.dispatched,
          ),
        );
        cancel();
      };
      const timeoutMs = options.timeoutMs ?? this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const timer = setTimeout(() => {
        finish(
          new CodexDesktopRelayError(
            'Codex Desktop call timed out; delivery may have occurred',
            'NATIVE_TIMEOUT',
            entry.dispatched,
          ),
        );
        cancel();
      }, timeoutMs);
      timer.unref?.();
      const entry: PendingRequest = {
        socket,
        dispatched: false,
        resolve: (value) => finish(undefined, value),
        reject: (error) => finish(error),
      };
      this.pending.set(id, entry);
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.signal?.aborted) {
        abort();
        return;
      }
      const writeFailed = (error: unknown): void => {
        // Never retry on a half-failed socket. A known read may reconnect once;
        // a mutation remains unconfirmed and is not replayed.
        if (this.socket === socket) {
          this.socket = undefined;
          this.tools = undefined;
        }
        finish(
          new CodexDesktopRelayError(
            `Codex Desktop write failed: ${errorMessage(error)}`,
            systemCode(error) === 'EACCES' || systemCode(error) === 'EPERM'
              ? systemCode(error)!
              : 'NATIVE_DELIVERY_UNCONFIRMED',
            true,
          ),
        );
        socket.destroy();
      };
      try {
        // Set before write: even a throwing/failed write can have delivered bytes.
        entry.dispatched = true;
        socket.write(payload, (error) => {
          if (error) writeFailed(error);
        });
      } catch (error) {
        writeFailed(error);
      }
    });
  }
}

let defaultRelay: CodexDesktopRelay | undefined;
let optionRelays = new WeakMap<CodexDesktopRelayOptions, CodexDesktopRelay>();
const relays = new Set<CodexDesktopRelay>();

/** Lazy, reusable clients; importing this module never connects or launches Desktop. */
export function getCodexDesktopRelay(options?: CodexDesktopRelayOptions): CodexDesktopRelay {
  let relay = options ? optionRelays.get(options) : defaultRelay;
  if (!relay || relay.status().disposed === true) {
    relay = new CodexDesktopRelay(options);
    if (options) optionRelays.set(options, relay);
    else defaultRelay = relay;
    relays.add(relay);
  }
  return relay;
}

export function disposeCodexDesktopRelays(): void {
  for (const relay of relays) relay.dispose();
  relays.clear();
  defaultRelay = undefined;
  optionRelays = new WeakMap();
}
