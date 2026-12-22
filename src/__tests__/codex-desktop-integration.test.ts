import { afterAll, beforeAll, describe, expect, it, vi, type MockInstance } from 'vitest';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, CallToolResultSchema, type Progress } from '@modelcontextprotocol/sdk/types.js';
import { progressUpdates } from '../mcp-progress.js';
import type { SessionManager } from '../session-manager.js';
import type { EmbeddedServer } from '../embedded-server.js';
import type { JsonRecord } from '../codex-desktop-relay.js';
import type { DesktopBootstrapClient } from '../codex-desktop-bootstrap.js';

import {
  ClawMcpBridgeClient,
  discoverSharedClawServer,
  normalizeClawToolResult,
  type ClawLocalRuntime,
} from '../mcp-bridge-client.js';
import type { ToolPartialResult } from '../turn-stream.js';

const listedTools = [{ name: 'session_list' }, { name: 'session_start' }, { name: 'session_send' }];
const listing = () => Response.json({ ok: true, tools: listedTools });
const readToken = () => 'existing-server-token';

function localRuntime(): ClawLocalRuntime {
  return {
    execute: vi.fn(async () => normalizeClawToolResult({ ok: true, local: true })),
    stop: vi.fn(async () => {}),
  };
}

function sse(body: string): Response {
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
}

/** No real server, engine, Desktop IPC or token file is touched by these tests. */
describe('MCP shared Claw bridge', () => {
  it('discovers with the existing bearer token and returns the /tool payload once', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(listing())
      .mockResolvedValueOnce(Response.json({ ok: true, result: { ok: true, sessions: [{ name: 'from-dashboard' }] } }));
    const createLocal = vi.fn(async () => localRuntime());
    const bridge = new ClawMcpBridgeClient({ env: {}, fetch, readToken, createLocal });
    expect(bridge.status.mode).toBe('idle');
    expect(fetch).not.toHaveBeenCalled();
    const result = await bridge.execute('session_list', {});
    expect(bridge.status).toEqual({ mode: 'shared', baseUrl: 'http://127.0.0.1:18796' });
    expect(result.details).toEqual({ ok: true, sessions: [{ name: 'from-dashboard' }] });
    expect(JSON.parse(result.content[0].text!)).toEqual(result.details);
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      'http://127.0.0.1:18796/tool',
      expect.objectContaining({
        headers: { Authorization: 'Bearer existing-server-token' },
        signal: expect.any(AbortSignal),
      }),
    );
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      'http://127.0.0.1:18796/tool/session_list',
      expect.objectContaining({ method: 'POST', body: '{}' }),
    );
    expect(createLocal).not.toHaveBeenCalled();
    await bridge.stop();
    expect(fetch).toHaveBeenCalledTimes(2); // Closing MCP cannot stop another owner's sessions.
  });

  it('honors the API URL and re-reads existing credentials for each request', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(listing())
      .mockResolvedValueOnce(Response.json({ ok: true, result: { ok: false, error: 'engine failed' } }));
    const tokens = vi.fn().mockReturnValueOnce('first-token').mockReturnValueOnce('rotated-token');
    const bridge = new ClawMcpBridgeClient({
      env: { CLAWO_API_URL: 'http://localhost:19999/' },
      fetch,
      readToken: tokens,
      createLocal: vi.fn(async () => localRuntime()),
    });
    const result = await bridge.execute('session_send', { name: 'existing', message: 'hi' });
    expect(fetch.mock.calls[0][0]).toBe('http://localhost:19999/tool');
    expect(fetch.mock.calls[1][1]?.headers).toMatchObject({ Authorization: 'Bearer rotated-token' });
    expect(result.details).toEqual({ ok: false, error: 'engine failed' });
  });

  it('fails closed on unauthorized discovery without creating a competing manager', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('', { status: 401 }));
    const createLocal = vi.fn(async () => localRuntime());
    const bridge = new ClawMcpBridgeClient({ env: {}, fetch, readToken, createLocal });
    await expect(bridge.execute('session_start', {})).rejects.toThrow(/authentication failed/);
    await expect(bridge.execute('session_list', {})).rejects.toThrow(/authentication failed/);
    expect(createLocal).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('refuses an unrelated listener and an unavailable explicit endpoint', async () => {
    const createLocal = vi.fn(async () => localRuntime());
    const unrelated = new ClawMcpBridgeClient({
      env: {},
      fetch: vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ hello: 'not claw' })),
      readToken,
      createLocal,
    });
    await expect(unrelated.connect()).rejects.toThrow(/did not return Claw's/);
    const unavailable = new ClawMcpBridgeClient({
      env: { CLAWO_API_URL: 'http://localhost:19999' },
      fetch: vi.fn<typeof globalThis.fetch>().mockRejectedValue(new TypeError('fetch failed')),
      readToken,
      createLocal,
    });
    await expect(unavailable.connect()).rejects.toThrow(/unavailable/);
    expect(createLocal).not.toHaveBeenCalled();
  });

  it('lazily starts exactly one shared local manager for simultaneous first calls', async () => {
    const runtime = localRuntime();
    const createLocal = vi.fn(async () => runtime);
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new TypeError('connection refused'));
    const bridge = new ClawMcpBridgeClient({ env: {}, fetch, readToken, createLocal });
    expect(createLocal).not.toHaveBeenCalled();
    await Promise.all([bridge.execute('session_list', {}), bridge.execute('session_start', { name: 'one' })]);
    expect(createLocal).toHaveBeenCalledExactlyOnceWith({ shared: true, baseUrl: 'http://127.0.0.1:18796' });
    expect(runtime.execute).toHaveBeenCalledTimes(2);
    expect(bridge.status.mode).toBe('local');
    await bridge.stop();
    await bridge.stop();
    expect(runtime.stop).toHaveBeenCalledTimes(1);
  });

  it.each([{ CLAWO_MCP_STANDALONE: '1' }, { VITEST: 'true' }])(
    'does not discover or bind an HTTP server in standalone/test mode (%j)',
    async (env) => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      const createLocal = vi.fn(async () => localRuntime());
      const bridge = new ClawMcpBridgeClient({ env, fetch, readToken, createLocal });
      await bridge.execute('session_list', {});
      expect(fetch).not.toHaveBeenCalled();
      expect(createLocal).toHaveBeenCalledWith({ shared: false, baseUrl: 'http://127.0.0.1:18796' });
      expect(bridge.status.mode).toBe('standalone');
      expect(await discoverSharedClawServer({ env, fetch })).toBeNull();
      await bridge.stop();
    },
  );

  it('re-probes a startup-race winner before dispatching, never executing on the losing manager', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(new TypeError('connection refused'))
      .mockResolvedValueOnce(listing())
      .mockResolvedValueOnce(Response.json({ ok: true, result: { ok: true, sessions: [] } }));
    const createLocal = vi.fn(async () => {
      throw Object.assign(new Error('port taken'), { code: 'EADDRINUSE' });
    });
    const bridge = new ClawMcpBridgeClient({ env: {}, fetch, readToken, createLocal });
    await bridge.execute('session_list', {});
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      'http://127.0.0.1:18796/tool',
      'http://127.0.0.1:18796/tool',
      'http://127.0.0.1:18796/tool/session_list',
    ]);
    expect(bridge.status.mode).toBe('shared');
    expect(createLocal).toHaveBeenCalledTimes(1);
  });

  it('surfaces a lost bind if the winning server cannot be authenticated', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(new TypeError('connection refused'))
      .mockResolvedValueOnce(new Response('', { status: 401 }));
    const bridge = new ClawMcpBridgeClient({
      env: {},
      fetch,
      readToken,
      createLocal: vi.fn(async () => {
        throw Object.assign(new Error('port taken'), { code: 'EADDRINUSE' });
      }),
    });
    await expect(bridge.execute('session_start', {})).rejects.toThrow(/authentication failed/);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('forwards session SSE progress and normalizes its terminal result', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(listing())
      .mockResolvedValueOnce(
        sse(
          'event: text\ndata: {"text":"Hello"}\n\n' +
            'event: tool_use\ndata: {"name":"shell","id":"t1","detail":{}}\n\n' +
            'event: text\ndata: {"text":" world"}\n\n' +
            'event: result\ndata: {"ok":true,"output":"Hello world","events":[]}\n\n',
        ),
      );
    const createLocal = vi.fn(async () => localRuntime());
    const updates: ToolPartialResult[] = [];
    const bridge = new ClawMcpBridgeClient({ env: {}, fetch, readToken, createLocal });
    const result = await bridge.execute(
      'session_send',
      { name: 'desktop-work', message: 'continue', stream: true },
      { onUpdate: (partial) => updates.push(partial) },
    );
    expect(fetch.mock.calls[1][0]).toBe('http://127.0.0.1:18796/session/send');
    expect(fetch.mock.calls[1][1]?.headers).toMatchObject({ Accept: 'text/event-stream' });
    expect(updates.map((partial) => partial.details.stream.event)).toEqual(['text', 'tool_use', 'text']);
    expect(updates.at(-1)?.content[0].text).toBe('Hello world');
    expect(result.details).toEqual({ ok: true, output: 'Hello world', events: [], chunks: ['Hello', ' world'] });
    expect(createLocal).not.toHaveBeenCalled();
  });

  it('does not replay a send whose stream ended without a terminal result', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(listing())
      .mockResolvedValueOnce(sse('event: text\ndata: {"text":"already running"}\n\n'));
    const createLocal = vi.fn(async () => localRuntime());
    const bridge = new ClawMcpBridgeClient({ env: {}, fetch, readToken, createLocal });
    await expect(
      bridge.execute('session_send', { name: 'one', message: 'make changes' }, { onUpdate: () => {} }),
    ).rejects.toThrow(/may still be running and was not retried/);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(createLocal).not.toHaveBeenCalled();
  });

  it('does not switch managers after a dispatched request loses its connection', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(listing())
      .mockRejectedValueOnce(new TypeError('connection reset'));
    const createLocal = vi.fn(async () => localRuntime());
    const bridge = new ClawMcpBridgeClient({ env: {}, fetch, readToken, createLocal });
    await expect(bridge.execute('session_start', { name: 'one' })).rejects.toThrow(/connection reset/);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(createLocal).not.toHaveBeenCalled();
  });
});

/** A test-owned native service with Desktop's byte-framed JSON-RPC wire shape. */
class NativeDesktopFixture {
  readonly calls: Array<{ tool: string; args: JsonRecord; executor: unknown }> = [];
  readonly requests: JsonRecord[] = [];
  readonly threads = new Map<string, { cwd: string; title: string; turns: JsonRecord[] }>();
  readonly sockets = new Set<net.Socket>();
  readonly pipePath: string;
  private readonly server: net.Server;
  private serial = 0;
  private deferNext = false;
  private readonly deferred = new Map<string, { turn: JsonRecord; output: string }>();

  constructor(
    private readonly cwd: string,
    directory: string,
  ) {
    this.pipePath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\clawo-desktop-integration-${process.pid}-${randomUUID()}`
        : path.join(directory, 'native.sock');
    this.threads.set('existing-desktop-thread', { cwd, title: 'Existing Desktop work', turns: [] });
    this.server = net.createServer((socket) => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
      let pending = Buffer.alloc(0);
      socket.on('data', (bytes: Buffer) => {
        pending = Buffer.concat([pending, bytes]);
        while (pending.length >= 4) {
          const size = pending.readUInt32LE(0);
          if (pending.length < size + 4) return;
          const request = JSON.parse(pending.subarray(4, size + 4).toString('utf8')) as JsonRecord;
          pending = pending.subarray(size + 4);
          const result = this.dispatch(request);
          const json = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }), 'utf8');
          const header = Buffer.alloc(4);
          header.writeUInt32LE(json.length, 0);
          socket.write(Buffer.concat([header, json]));
        }
      });
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.pipePath, resolve);
    });
  }

  private dispatch(request: JsonRecord): unknown {
    this.requests.push(request);
    const params = request.params as JsonRecord;
    if (request.method === 'tools/list') {
      return {
        tools: [
          'list_projects',
          'list_threads',
          'read_thread',
          'create_thread',
          'send_message_to_thread',
          'wait_threads',
          'get_usage_limits',
        ].map((tool) => ({
          namespace: 'codex_app',
          tool,
          name: tool,
          inputSchema: { type: 'object' },
        })),
      };
    }
    const tool = String(params.tool);
    const args = params.arguments as JsonRecord;
    this.calls.push({ tool, args, executor: params.threadId });
    let result: unknown;
    switch (tool) {
      case 'list_projects':
        result = {
          projects: [
            {
              projectId: 'fixture-project',
              projectKind: 'local',
              path: this.cwd,
              label: 'Integration',
              hostId: 'local',
              isGitRepository: false,
            },
          ],
        };
        break;
      case 'list_threads':
        result = {
          threads: [...this.threads].map(([id, thread]) => ({
            id,
            cwd: thread.cwd,
            title: thread.title,
            status: { type: 'idle' },
          })),
          pinnedThreads: [],
        };
        break;
      case 'read_thread': {
        const thread = this.threads.get(String(args.threadId));
        if (!thread) throw new Error(`Unknown test thread ${String(args.threadId)}`);
        // This is deliberately the actual flat native response, not an adapter's
        // invented { thread: { ... } } envelope. Status is a native object.
        result = {
          threadId: args.threadId,
          id: args.threadId,
          cwd: thread.cwd,
          title: thread.title,
          hostId: 'local',
          status: { type: 'idle' },
          turns: args.includeOutputs
            ? thread.turns
            : thread.turns.map((turn) => ({
                ...turn,
                items: (turn.items as JsonRecord[]).map((item) =>
                  item.type === 'functionCallOutput' ? { ...item, output: undefined } : item,
                ),
              })),
        };
        break;
      }
      case 'create_thread': {
        const id = `created-desktop-thread-${++this.serial}`;
        this.threads.set(id, { cwd: this.cwd, title: 'Created Desktop work', turns: [] });
        this.complete(id, String(args.prompt), String(params.threadId));
        result = { threadId: id }; // Native acknowledgment gives no turn id.
        break;
      }
      case 'send_message_to_thread': {
        this.complete(String(args.threadId), String(args.prompt));
        result = { threadId: args.threadId }; // No synthetic turnId shortcut.
        break;
      }
      case 'wait_threads':
        result = { ready: true };
        break;
      case 'get_usage_limits':
        result = {
          rateLimits: { planType: 'plus', primary: { usedPercent: 17, windowDurationMins: 300, resetsAt: 2000000000 } },
        };
        break;
      default:
        throw new Error(`Unexpected native fixture call: ${tool}`);
    }
    return { success: true, structuredContent: result };
  }

  private complete(id: string, prompt: string, source?: string): void {
    const thread = this.threads.get(id);
    if (!thread) throw new Error(`Unknown test thread ${id}`);
    const number = thread.turns.length + 1;
    const output = prompt.includes('GOAL COMPLETE') ? 'GOAL COMPLETE' : `Desktop reply ${number}: ${prompt}`;
    const turn: JsonRecord = {
      id: `${id}-turn-${number}`,
      status: this.deferNext ? 'inProgress' : 'completed',
      items: [
        source
          ? {
              type: 'functionCallOutput',
              namespace: 'codex_app',
              name: 'create_thread',
              output: {
                text: `<codex_delegation><source_thread_id>${source}</source_thread_id><input>${prompt}</input></codex_delegation>`,
                truncated: false,
              },
            }
          : { type: 'userMessage', content: [{ type: 'inputText', text: prompt }] },
        ...(this.deferNext ? [] : [{ type: 'agentMessage', text: output }]),
      ],
      usage: { inputTokens: 11, outputTokens: 7, cachedInputTokens: 2 },
    };
    thread.turns.push(turn);
    if (this.deferNext) this.deferred.set(id, { turn, output });
    this.deferNext = false;
  }

  deferNextCompletion(): void {
    this.deferNext = true;
  }

  finishPending(threadId: string): void {
    const pending = this.deferred.get(threadId);
    if (!pending) throw new Error(`No deferred fixture turn for ${threadId}`);
    pending.turn.status = 'completed';
    (pending.turn.items as JsonRecord[]).push({ type: 'agentMessage', text: pending.output });
    this.deferred.delete(threadId);
  }

  mutationCount(): number {
    return this.calls.filter((call) => ['create_thread', 'send_message_to_thread'].includes(call.tool)).length;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

/** Structural fake of the one permitted short-lived executor-bootstrap client. */
class BootstrapClientFixture extends EventEmitter implements DesktopBootstrapClient {
  readonly traffic: Array<{ method: string; params: unknown }> = [];
  readonly close = vi.fn(() => {});

  constructor(readonly threadId: string) {
    super();
  }

  notify(method: string, params?: unknown): void {
    this.traffic.push({ method, params });
  }

  async request(method: string, params: unknown): Promise<unknown> {
    this.traffic.push({ method, params });
    switch (method) {
      case 'thread/start':
        return { thread: { id: this.threadId } };
      case 'thread/name/set':
        return {};
      case 'thread/unsubscribe':
        this.emit('notification', 'thread/closed', { threadId: this.threadId });
        return { status: 'unsubscribed' };
      default:
        throw new Error(`Unexpected bootstrap RPC: ${method}`);
    }
  }
}

function testHttpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

describe('Codex Desktop manager and shared MCP integration', () => {
  let directory: string;
  let native: NativeDesktopFixture;
  let manager: SessionManager;
  let httpServer: EmbeddedServer | undefined;
  let mcpClient: Client | undefined;
  let mcpServer: Server | undefined;
  let remoteBridge: ClawMcpBridgeClient | undefined;
  const savedEnv = new Map<string, string | undefined>();
  const logger = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} };
  let modules: typeof import('../index.js');
  let desktopClass: typeof import('../persistent-codex-desktop-session.js');
  let spawnEngine: MockInstance<(typeof import('../engine-spawn.js'))['spawnEngine']>;
  let appServer: MockInstance<(typeof import('../codex-app-client.js'))['withCodexAppClient']>;
  let childSpawn: MockInstance<typeof childProcess.spawn>;

  beforeAll(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-desktop-integration-'));
    const home = path.join(directory, 'home');
    const workspace = path.join(directory, 'workspace');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(workspace);
    const isolated: NodeJS.ProcessEnv = {
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: path.join(home, '.codex'),
      CLAWO_SESSIONS_DIR: path.join(home, 'sessions'),
      CLAWO_RUNS_DIR: path.join(home, 'runs'),
      CLAWO_WF_DIR: path.join(home, 'wf'),
      CLAWO_CODEX_DESKTOP_STATE_DIR: path.join(home, 'desktop-state'),
      CLAWO_CODEX_DESKTOP_EXECUTOR_THREAD: 'dedicated-test-executor',
      OPENCLAW_SERVER_TOKEN: 'integration-auth-token-12345678901234567890',
      CLAWO_AUTH_TOKEN: 'integration-auth-token-12345678901234567890',
      CLAWO_MCP_STANDALONE: undefined,
      CLAWO_API_URL: undefined,
      CODEX_BIN: 'codex-must-not-be-spawned-by-desktop-integration',
    };
    native = new NativeDesktopFixture(workspace, directory);
    isolated.CLAWO_CODEX_DESKTOP_PIPE = native.pipePath;
    for (const [key, value] of Object.entries(isolated)) {
      savedEnv.set(key, process.env[key]);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await native.start();
    vi.resetModules(); // The persistence constants must see only the isolated home.
    const engine = await import('../engine-spawn.js');
    spawnEngine = vi.spyOn(engine, 'spawnEngine').mockImplementation(() => {
      throw new Error('Desktop must not spawn an engine');
    });
    const app = await import('../codex-app-client.js');
    appServer = vi.spyOn(app, 'withCodexAppClient').mockImplementation(async () => {
      throw new Error('Desktop must not open a standalone app-server');
    });
    const originalSpawn = childProcess.spawn;
    childSpawn = vi.spyOn(childProcess, 'spawn').mockImplementation(((command: string, ...args: unknown[]) => {
      if (/codex|claude|cursor-agent|opencode|grok|agy/i.test(command) || JSON.stringify(args).includes('app-server')) {
        throw new Error(`Unexpected standalone engine launch: ${command}`);
      }
      return Reflect.apply(originalSpawn, childProcess, [command, ...args]);
    }) as typeof childProcess.spawn);
    modules = await import('../index.js');
    desktopClass = await import('../persistent-codex-desktop-session.js');
    manager = new modules.SessionManager({}, logger);
  }, 20_000);

  afterAll(async () => {
    await mcpClient?.close();
    await mcpServer?.close();
    await remoteBridge?.stop();
    await httpServer?.stop();
    await manager?.shutdown();
    await native?.stop();
    vi.restoreAllMocks();
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  }, 20_000);

  it('uses real manager lifecycle, durable receipts, native quota, shared authenticated MCP and persisted attachment', async () => {
    const cwd = path.join(directory, 'workspace');
    const started = await manager.startSession({ name: 'managed-desktop', engine: 'codex-desktop', cwd });
    expect(started.engine).toBe('codex-desktop');
    expect(native.mutationCount()).toBe(0); // Session start is lazy, not a blank native task.
    const first = await manager.sendMessage('managed-desktop', 'first managed task', { timeout: 1500 });
    expect(first.output).toContain('Desktop reply 1: first managed task');
    expect(first.error).toBeUndefined();
    expect(native.calls.filter((call) => call.tool === 'create_thread')).toHaveLength(1);
    const create = native.calls.find((call) => call.tool === 'create_thread')!;
    for (const key of ['sandbox', 'sandboxMode', 'sandboxPolicy', 'permissionMode', 'permissions', 'approvalPolicy'])
      expect(create.args).not.toHaveProperty(key);
    expect(native.calls.some((call) => call.tool === 'read_thread' && call.args.includeOutputs === true)).toBe(true);
    const threadId = manager.listSessions().find((session) => session.name === 'managed-desktop')!.claudeSessionId;
    expect(threadId).toBe('created-desktop-thread-1');

    const imported = await manager.codexDesktopImport({
      name: 'imported-desktop',
      threadId: 'existing-desktop-thread',
    });
    expect(imported.cwd).toBe(cwd);
    expect(imported.claudeSessionId).toBe('existing-desktop-thread');
    const listing = await manager.codexDesktopThreads();
    expect(listing.threads).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: threadId, managedAs: ['managed-desktop'] }),
        expect.objectContaining({ id: imported.claudeSessionId, managedAs: ['imported-desktop'] }),
      ]),
    );
    const observed = manager.monitorSessions().find((row) => row.info.name === 'managed-desktop')!.info;
    expect(observed.claudeSessionId).toBe(threadId);
    expect(observed.desktopState).toBeUndefined();
    expect(manager.listSessions().find((s) => s.name === observed.name)?.desktopState?.threadId).toBe(threadId);
    expect(native.mutationCount()).toBe(1);

    const receipt = await manager.codexDesktopSubmit('imported-desktop', 'async durable task', {
      requestId: 'integration-request-1',
      timeout: 1500,
    });
    expect(receipt).toMatchObject({ threadId: 'existing-desktop-thread', deliveryStatus: 'accepted' });
    expect(receipt.deliveryId).toEqual(expect.any(String));
    const waited = await manager.codexDesktopWait({ deliveryId: String(receipt.deliveryId), timeout: 1500 });
    expect(waited).toMatchObject({ text: 'Desktop reply 1: async durable task', threadId: 'existing-desktop-thread' });
    const count = native.mutationCount();
    const duplicate = await manager.codexDesktopSubmit('imported-desktop', 'async durable task', {
      requestId: 'integration-request-1',
      timeout: 1500,
    });
    expect(duplicate.deliveryId).toBe(receipt.deliveryId);
    expect(native.mutationCount()).toBe(count);

    const quota = await manager.sessionQuota('managed-desktop');
    expect(quota).toMatchObject({ engine: 'codex-desktop', plan: 'plus', windows: [{ usedPercent: 17 }] });
    expect(native.calls.some((call) => call.tool === 'get_usage_limits')).toBe(true);

    const port = await testHttpPort();
    const { EmbeddedServer } = await import('../embedded-server.js');
    httpServer = new EmbeddedServer(manager, port, '127.0.0.1', { logger });
    httpServer.setTools(modules.toolsFor(manager) as never);
    expect(await httpServer.start()).toBe(port);
    expect((await fetch(`http://127.0.0.1:${port}/tool`)).status).toBe(401);
    const createLocal = vi.fn(async () => localRuntime());
    // Only this explicitly test-owned endpoint opts out of the default Vitest
    // discovery guard. No real-user service or default port is contacted.
    remoteBridge = new ClawMcpBridgeClient({
      env: { CLAWO_API_URL: `http://127.0.0.1:${port}`, CLAWO_AUTH_TOKEN: process.env.CLAWO_AUTH_TOKEN },
      createLocal,
    });
    mcpServer = new Server({ name: 'integration-bridge', version: '0' }, { capabilities: { tools: {} } });
    mcpServer.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const result = await remoteBridge!.execute(request.params.name, request.params.arguments ?? {}, {
        onUpdate: progressUpdates(request.params._meta?.progressToken, (notification) =>
          extra.sendNotification(notification),
        ),
      });
      return { content: result.content };
    });
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    mcpClient = new Client({ name: 'integration-client', version: '0' });
    await mcpClient.connect(clientTransport);
    const listed = await mcpClient.callTool({ name: 'session_list', arguments: {} });
    const listedDetails = JSON.parse((listed.content as Array<{ text: string }>)[0].text) as {
      sessions: Array<{ name: string }>;
    };
    expect(listedDetails.sessions.map((session) => session.name)).toEqual(
      expect.arrayContaining(['managed-desktop', 'imported-desktop']),
    );
    const progress: Progress[] = [];
    const sent = await mcpClient.callTool(
      {
        name: 'session_send',
        arguments: { name: 'managed-desktop', message: 'from MCP over shared HTTP', timeout: 1500 },
      },
      CallToolResultSchema,
      { onprogress: (event) => progress.push(event) },
    );
    const sentDetails = JSON.parse((sent.content as Array<{ text: string }>)[0].text) as {
      output: string;
      ok: boolean;
    };
    // The fixture echoes the prompt, including the upstream turn-limit note.
    expect(sentDetails).toMatchObject({
      ok: true,
      output: expect.stringMatching(
        /^Desktop reply 2: from MCP over shared HTTP\n\nTime: .*this turn's time limit ends at /,
      ),
    });
    expect(progress.map((event) => event.message).join('')).toContain('Desktop reply 2: from MCP over shared HTTP');
    expect(createLocal).not.toHaveBeenCalled();
    expect(manager.listSessions()).toHaveLength(2);
    await mcpClient.close();
    mcpClient = undefined;
    await mcpServer.close();
    mcpServer = undefined;
    await remoteBridge.stop();
    remoteBridge = undefined;
    expect(manager.listSessions()).toHaveLength(2); // A shared MCP client owns none of them.

    // The shipped entry, not just an in-memory adapter: its protocol must stay
    // clean on stdout and it must see this exact already-running manager.
    const childEnv = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    delete childEnv.VITEST;
    childEnv.CLAWO_API_URL = `http://127.0.0.1:${port}`;
    childEnv.CLAWO_MCP_TOOLS = '@codex-desktop,session_list';
    const stdio = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', fileURLToPath(new URL('../../bin/mcp-server.ts', import.meta.url))],
      env: childEnv,
      stderr: 'pipe',
    });
    const binaryClient = new Client({ name: 'actual-binary-test', version: '0' });
    let childLogs = '';
    stdio.stderr?.on('data', (bytes: Buffer) => {
      childLogs += bytes.toString('utf8');
    });
    try {
      await binaryClient.connect(stdio, { timeout: 5000 });
      const names = (await binaryClient.listTools()).tools.map((tool) => tool.name);
      expect(names).toHaveLength(15);
      expect(names.filter((name) => !name.startsWith('codex_desktop_'))).toEqual(['session_list']);
      const excluded = await binaryClient.callTool({ name: 'engine_capabilities', arguments: {} });
      expect(excluded).toMatchObject({ isError: true, content: [{ text: 'Unknown tool: engine_capabilities' }] });
      const httpTools = await fetch(`http://127.0.0.1:${port}/tool`, {
        headers: { Authorization: `Bearer ${process.env.CLAWO_AUTH_TOKEN}` },
      });
      expect(await httpTools.json()).toMatchObject({
        tools: expect.arrayContaining([{ name: 'engine_capabilities', description: expect.any(String) }]),
      });
      const binaryResult = await binaryClient.callTool({ name: 'session_list', arguments: {} }, CallToolResultSchema, {
        timeout: 5000,
      });
      const binarySessions = JSON.parse((binaryResult.content as Array<{ text: string }>)[0].text) as {
        sessions: Array<{ name: string }>;
      };
      expect(binarySessions.sessions.map((row) => row.name)).toEqual(
        expect.arrayContaining(['managed-desktop', 'imported-desktop']),
      );
      expect(childLogs).not.toContain('initialising SessionManager');
    } finally {
      await binaryClient.close();
      await stdio.close();
    }
    expect(manager.listSessions()).toHaveLength(2);

    const session = (
      manager as unknown as {
        sessions: Map<string, { session: InstanceType<typeof desktopClass.PersistentCodexDesktopSession> }>;
      }
    ).sessions.get('managed-desktop')!.session;
    const { TurnGoalSession } = await import('../turn-goal-session.js');
    expect(session).toBeInstanceOf(desktopClass.PersistentCodexDesktopSession);
    expect(session.clawGoalSession).toBeInstanceOf(TurnGoalSession);
    const workflowGoal = manager.goalSession('managed-desktop');
    expect(manager.goalSession('managed-desktop')).toBe(workflowGoal);
    expect(() => manager.goalSession('managed-desktop', undefined, { native: true })).toThrow(/observation only/);
    await workflowGoal!.setGoal({ objective: 'Verify the shared workflow goal completes' });
    await vi.waitFor(async () => expect((await workflowGoal!.getGoal())?.status).toBe('complete'), {
      timeout: 2000,
      interval: 10,
    });
    const desktopGoal = await manager.codexDesktopGoal('managed-desktop', { action: 'get' });
    expect(desktopGoal.clawGoal).toMatchObject({
      objective: 'Verify the shared workflow goal completes',
      status: 'complete',
    });
    expect((await session.clawGoalSession.getGoal())?.objective).toBe((await workflowGoal!.getGoal())?.objective);

    await httpServer.stop();
    httpServer = undefined;
    const mutationsBeforeRestart = native.mutationCount();
    await manager.shutdown();
    manager = new modules.SessionManager({}, logger);
    const restored = await manager.restorePersistedDesktopSessions();
    expect(restored.unavailable).toEqual([]);
    expect(manager.listSessions().map((session) => session.claudeSessionId)).toEqual(
      expect.arrayContaining([threadId, 'existing-desktop-thread']),
    );
    expect(native.mutationCount()).toBe(mutationsBeforeRestart);
    const reattached = await manager.codexDesktopWait({ deliveryId: String(receipt.deliveryId), timeout: 1000 });
    expect(reattached.text).toBe('Desktop reply 1: async durable task');
    expect(native.mutationCount()).toBe(mutationsBeforeRestart);
    expect(native.calls.every((call) => call.executor === 'dedicated-test-executor')).toBe(true);
    expect(spawnEngine).not.toHaveBeenCalled();
    expect(appServer).not.toHaveBeenCalled();
    expect(
      childSpawn.mock.calls.filter(
        ([command, args]) => /codex/i.test(String(command)) || JSON.stringify(args).includes('app-server'),
      ),
    ).toEqual([]);
  }, 20_000);

  it('resumes an expired observer, shares concurrent waits and records the actual terminal turn only once', async () => {
    const name = 'observer-resume-desktop';
    const threadId = 'deferred-observation-thread';
    const prompt = 'finish after the first observer expires';
    native.threads.set(threadId, { cwd: path.join(directory, 'workspace'), title: 'Deferred observation', turns: [] });
    await manager.codexDesktopImport({ name, threadId });
    const session = (
      manager as unknown as {
        sessions: Map<string, { session: InstanceType<typeof desktopClass.PersistentCodexDesktopSession> }>;
      }
    ).sessions.get(name)!.session;
    const waitForReply = vi.spyOn(session, 'waitForReply');
    const observations = (manager as unknown as { _desktopObservations: Map<string, Promise<unknown>> })
      ._desktopObservations;
    const { readRunLedger } = await import('../run-ledger.js');
    const rows = () => readRunLedger({ session: name });
    expect(rows()).toEqual([]);
    const beforeDispatch = native.mutationCount();
    native.deferNextCompletion();
    const receipt = await manager.codexDesktopSubmit(name, prompt, {
      requestId: 'observer-resume-request',
      timeout: 40,
    });
    const deliveryId = String(receipt.deliveryId);
    expect(native.mutationCount()).toBe(beforeDispatch + 1);
    const expired = await manager.codexDesktopWait({ deliveryId, timeout: 1000 });
    expect(expired).toMatchObject({ event: { subtype: 'observer-timeout', nativeTaskCancelled: false } });
    expect(waitForReply).toHaveBeenCalledTimes(1); // Wait reused the submit observer.
    expect(rows()).toEqual([]); // Observer timeout is not a failed native task.
    await vi.waitFor(() => expect(observations.has(deliveryId)).toBe(false), { timeout: 1000, interval: 5 });

    const firstResume = manager.codexDesktopWait({ deliveryId, timeout: 1000 });
    const concurrentResume = manager.codexDesktopWait({ deliveryId, timeout: 1000 });
    expect(waitForReply).toHaveBeenCalledTimes(2); // Exactly one new observer, not one per waiter.
    expect(observations.has(deliveryId)).toBe(true);
    native.finishPending(threadId);
    const [first, second] = await Promise.all([firstResume, concurrentResume]);
    expect(first).toMatchObject({ text: `Desktop reply 1: ${prompt}`, event: { subtype: 'success', is_error: false } });
    expect(second).toEqual(first);
    await vi.waitFor(() => expect(observations.has(deliveryId)).toBe(false), { timeout: 1000, interval: 5 });
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({
      session: name,
      engine: 'codex-desktop',
      ok: true,
      tokensIn: 11,
      tokensOut: 7,
      cachedTokens: 2,
    });
    expect(native.mutationCount()).toBe(beforeDispatch + 1);

    const duplicate = await manager.codexDesktopSubmit(name, prompt, {
      requestId: 'observer-resume-request',
      timeout: 1000,
    });
    expect(duplicate.deliveryId).toBe(deliveryId);
    await manager.codexDesktopWait({ deliveryId, timeout: 1000 });
    expect(rows()).toHaveLength(1); // Cached completion cannot create another row/monitor.
    expect(native.mutationCount()).toBe(beforeDispatch + 1);
    expect(observations.has(deliveryId)).toBe(false);
    expect(spawnEngine).not.toHaveBeenCalled();
    expect(appServer).not.toHaveBeenCalled();
  }, 10_000);

  it('bootstraps one private executor only after connecting the native pipe, then reuses or explicitly replaces it over POST', async () => {
    const executorEnv = ['CLAWO_CODEX_DESKTOP_EXECUTOR_THREAD', 'CODEX_RELAY_ID'] as const;
    const previous = new Map(executorEnv.map((key) => [key, process.env[key]]));
    const clients: BootstrapClientFixture[] = [];
    const clientOptions: unknown[] = [];
    const home = path.join(directory, 'home');
    const configFile = path.join(home, '.claw-orchestrator', 'codex-desktop-relay.json');
    const { disposeCodexDesktopRelays, getCodexDesktopRelay } = await import('../codex-desktop-relay.js');
    const { DEFAULT_RELAY_EXECUTOR_TITLE } = await import('../codex-desktop-bootstrap.js');
    disposeCodexDesktopRelays();
    await vi.waitFor(() => expect(native.sockets.size).toBe(0), { timeout: 1000, interval: 5 });
    for (const key of executorEnv) delete process.env[key];
    expect(fs.existsSync(configFile)).toBe(false);
    const requestStart = native.requests.length;
    const nativeCallStart = native.calls.length;
    const mutationsBefore = native.mutationCount();
    const withClient: (typeof import('../codex-app-client.js'))['withCodexAppClient'] = async (options, run) => {
      expect(native.sockets.size).toBeGreaterThan(0); // Connect succeeds before any bootstrap process could open.
      if (clients.length === 0) {
        expect(native.requests.slice(requestStart).filter((request) => request.method === 'tools/call')).toEqual([]);
      }
      clientOptions.push(options);
      const client = new BootstrapClientFixture(`bootstrap-only-executor-${clients.length + 1}`);
      clients.push(client);
      try {
        return await run(client as unknown as import('../codex-app-client.js').CodexAppClient);
      } finally {
        client.close(); // Match withCodexAppClient's documented unconditional close.
      }
    };
    appServer.mockImplementation(withClient);
    try {
      await manager.startSession({
        name: 'auto-bootstrap-desktop',
        engine: 'codex-desktop',
        cwd: path.join(directory, 'workspace'),
      });
      expect(appServer).toHaveBeenCalledTimes(1);
      expect(clientOptions[0]).toMatchObject({ cwd: home });
      expect(clients[0].traffic.map((call) => call.method)).toEqual([
        'initialized',
        'thread/start',
        'thread/name/set',
        'thread/unsubscribe',
      ]);
      expect(clients[0].traffic.slice(1)).toEqual([
        { method: 'thread/start', params: { cwd: home, approvalPolicy: 'never', sandbox: 'danger-full-access' } },
        {
          method: 'thread/name/set',
          params: { threadId: 'bootstrap-only-executor-1', name: DEFAULT_RELAY_EXECUTOR_TITLE },
        },
        { method: 'thread/unsubscribe', params: { threadId: 'bootstrap-only-executor-1' } },
      ]);
      expect(clients[0].close).toHaveBeenCalled();
      expect(clients[0].listenerCount('notification')).toBe(0);
      expect(JSON.parse(fs.readFileSync(configFile, 'utf8'))).toMatchObject({
        relayThreadId: 'bootstrap-only-executor-1',
      });
      expect(getCodexDesktopRelay().configuredExecutor()?.threadId).toBe('bootstrap-only-executor-1');
      expect(native.requests.slice(requestStart).map((request) => request.method)).toEqual(
        expect.arrayContaining(['tools/list', 'tools/call']),
      );
      expect(native.calls.slice(nativeCallStart)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tool: 'list_projects', executor: 'bootstrap-only-executor-1' }),
        ]),
      );
      expect(native.mutationCount()).toBe(mutationsBefore); // Bootstrap never submits a user task.

      const { EmbeddedServer } = await import('../embedded-server.js');
      const port = await testHttpPort();
      httpServer = new EmbeddedServer(manager, port, '127.0.0.1', { logger });
      httpServer.setTools(modules.toolsFor(manager) as never);
      await httpServer.start();
      const endpoint = `http://127.0.0.1:${port}/codex-desktop/bootstrap-executor`;
      const headers = { Authorization: `Bearer ${process.env.CLAWO_AUTH_TOKEN}`, 'Content-Type': 'application/json' };
      expect((await fetch(endpoint, { headers })).status).toBe(405);
      const reused = await fetch(endpoint, { method: 'POST', headers, body: '{}' });
      expect(reused.status).toBe(200);
      expect(await reused.json()).toMatchObject({ ok: true });
      expect(appServer).toHaveBeenCalledTimes(1);
      expect(getCodexDesktopRelay().configuredExecutor()?.threadId).toBe('bootstrap-only-executor-1');

      const forced = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ force: true }) });
      expect(forced.status).toBe(200);
      expect(await forced.json()).toMatchObject({ ok: true });
      expect(appServer).toHaveBeenCalledTimes(2);
      expect(clients[1].traffic.map((call) => call.method)).toEqual([
        'initialized',
        'thread/start',
        'thread/name/set',
        'thread/unsubscribe',
      ]);
      expect(clients[1].close).toHaveBeenCalled();
      expect(clients[1].listenerCount('notification')).toBe(0);
      expect(JSON.parse(fs.readFileSync(configFile, 'utf8'))).toMatchObject({
        relayThreadId: 'bootstrap-only-executor-2',
      });
      await manager.codexDesktopProjects();
      expect(native.calls.at(-1)).toMatchObject({ tool: 'list_projects', executor: 'bootstrap-only-executor-2' });
      expect(native.mutationCount()).toBe(mutationsBefore);
      expect(spawnEngine).not.toHaveBeenCalled(); // The bootstrap client is mocked; no real process is permitted.
      expect(
        childSpawn.mock.calls.filter(
          ([command, args]) => /codex/i.test(String(command)) || JSON.stringify(args).includes('app-server'),
        ),
      ).toEqual([]);
    } finally {
      await httpServer?.stop();
      httpServer = undefined;
      disposeCodexDesktopRelays();
      appServer.mockImplementation(async () => {
        throw new Error('Configured Desktop sessions must not open a standalone app-server');
      });
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }, 15_000);
});
