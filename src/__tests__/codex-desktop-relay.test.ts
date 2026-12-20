/** Pure in-process native-pipe fakes: never connect to a running Desktop. */
import { Duplex } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CODEX_DESKTOP_MAX_FRAME_BYTES,
  CodexDesktopRelay,
  CodexDesktopRelayError,
  disposeCodexDesktopRelays,
  getCodexDesktopRelay,
  type CodexDesktopRelayOptions,
  type JsonRecord,
} from '../codex-desktop-relay.js';

const TOOLS = [
  'list_projects',
  'list_threads',
  'read_thread',
  'wait_threads',
  'get_usage_limits',
  'create_thread',
  'send_message_to_thread',
  'fork_thread',
  'set_thread_title',
  'set_thread_archived',
  'move_thread_to_project',
  'navigate_to_codex_page',
  'open_in_codex',
  'list_attachments',
  'create_attachment',
  'remove_attachment',
  'read_thread_terminal',
];

function encode(value: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(value), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length);
  return Buffer.concat([header, payload]);
}

class FakePipe extends Duplex {
  readonly messages: JsonRecord[] = [];
  constructor(
    private readonly receive: (message: JsonRecord, pipe: FakePipe) => void,
    connectError?: string,
  ) {
    super();
    queueMicrotask(() => {
      if (connectError) this.destroy(Object.assign(new Error('refused'), { code: connectError }));
      else this.emit('connect');
    });
  }

  _read(): void {
    // Replies are pushed by receive(), not by a real OS pipe.
  }

  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    const length = chunk.readUInt32LE(0);
    expect(length).toBe(chunk.length - 4);
    const message = JSON.parse(chunk.subarray(4).toString('utf8')) as JsonRecord;
    this.messages.push(message);
    this.receive(message, this);
    callback();
  }

  reply(request: JsonRecord, result: unknown): void {
    this.push(encode({ jsonrpc: '2.0', id: request.id, result }));
  }
}

const owned: CodexDesktopRelay[] = [];
const temporaryHomes: string[] = [];
function isolatedHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-relay-bootstrap-'));
  temporaryHomes.push(home);
  return home;
}
function client(
  handler: (request: JsonRecord, pipe: FakePipe, index: number) => void = (request, pipe) => {
    pipe.reply(request, { success: true, structuredContent: { ok: true } });
  },
  overrides: CodexDesktopRelayOptions = {},
): { relay: CodexDesktopRelay; pipes: FakePipe[]; requests: JsonRecord[] } {
  const pipes: FakePipe[] = [];
  const requests: JsonRecord[] = [];
  const relay = new CodexDesktopRelay({
    env: { CLAWO_CODEX_DESKTOP_EXECUTOR_THREAD: 'dedicated-executor' },
    pipePath: 'fake-in-process-pipe',
    homeDir: path.resolve('nonexistent-relay-test-home'),
    timeoutMs: 1000,
    connectSocket: () => {
      const index = pipes.length;
      const pipe = new FakePipe((request, socket) => {
        requests.push(request);
        if (request.method === 'tools/list') {
          socket.reply(request, {
            tools: TOOLS.map((name) => ({ namespace: 'codex_app', name, inputSchema: { type: 'object' } })),
          });
        } else handler(request, socket, index);
      });
      pipes.push(pipe);
      return pipe;
    },
    ...overrides,
  });
  owned.push(relay);
  return { relay, pipes, requests };
}

function params(request: JsonRecord): JsonRecord {
  return request.params as JsonRecord;
}

afterEach(() => {
  for (const relay of owned.splice(0)) relay.dispose();
  disposeCodexDesktopRelays();
  vi.restoreAllMocks();
  for (const home of temporaryHomes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

describe('Codex Desktop native relay', () => {
  it('uses byte framing with fragmented Unicode replies and caches a cloned catalog', async () => {
    const { relay, requests } = client((request, pipe) => {
      const reply = encode({
        jsonrpc: '2.0',
        id: request.id,
        result: { success: true, structuredContent: { title: '你好 🦀' } },
      });
      pipe.push(reply.subarray(0, 2));
      pipe.push(reply.subarray(2, 7));
      pipe.push(reply.subarray(7, reply.length - 2));
      pipe.push(reply.subarray(reply.length - 2));
    });
    const catalog = await relay.listTools();
    catalog.splice(0);
    expect(await relay.listTools()).toHaveLength(TOOLS.length);
    expect(await relay.readThread({ threadId: 'target', turnLimit: 2 })).toEqual({ title: '你好 🦀' });
    expect(requests.filter((request) => request.method === 'tools/list')).toHaveLength(1);
    expect(params(requests[0])).toEqual({ threadStartKind: 'all' });
    expect(params(requests[1])).toMatchObject({
      namespace: 'codex_app',
      tool: 'read_thread',
      arguments: { threadId: 'target', turnLimit: 2 },
      callerSource: 'codex',
      threadId: 'dedicated-executor',
      turnId: expect.any(String),
      callId: expect.any(String),
    });
    expect(relay.status()).toMatchObject({ connected: true, configured: true, executorThreadId: 'dedicated-executor' });
  });

  it('accepts coalesced notifications and responses and correlates concurrent requests', async () => {
    const pending: JsonRecord[] = [];
    const { relay } = client((request, pipe) => {
      pending.push(request);
      if (pending.length === 2) {
        pipe.push(
          Buffer.concat([
            encode({ jsonrpc: '2.0', method: 'notifications/progress', params: {} }),
            encode({
              jsonrpc: '2.0',
              id: pending[1].id,
              result: { success: true, structuredContent: { second: true } },
            }),
            encode({
              jsonrpc: '2.0',
              id: pending[0].id,
              result: { success: true, structuredContent: { first: true } },
            }),
          ]),
        );
      }
    });
    const first = relay.readThread({ threadId: 'one' });
    const second = relay.readThread({ threadId: 'two' });
    expect(await Promise.all([first, second])).toEqual([{ first: true }, { second: true }]);
  });

  it.each([
    ['zero length', Buffer.alloc(4)],
    [
      'oversized length',
      (() => {
        const header = Buffer.alloc(4);
        header.writeUInt32LE(CODEX_DESKTOP_MAX_FRAME_BYTES + 1);
        return header;
      })(),
    ],
    ['malformed JSON', Buffer.concat([Buffer.from([1, 0, 0, 0]), Buffer.from('{')])],
    ['wrong JSON-RPC version', encode({ jsonrpc: '1.0', id: 2, result: {} })],
    ['malformed UTF-8', Buffer.concat([Buffer.from([3, 0, 0, 0]), Buffer.from([0x22, 0xff, 0x22])])],
  ])('rejects %s without retrying a malformed stream', async (_name, bytes) => {
    const { relay, pipes, requests } = client((_request, pipe) => pipe.push(bytes));
    await expect(relay.readThread({ threadId: 'target' })).rejects.toMatchObject({
      code: 'NATIVE_BAD_RESPONSE',
      dispatched: true,
    });
    expect(pipes).toHaveLength(1);
    expect(requests).toHaveLength(2);
  });

  it('fails closed for execution before discovering or connecting when no executor is configured', async () => {
    const discover = vi.fn(() => ['should-not-be-read']);
    const connect = vi.fn(() => new FakePipe(() => {}));
    const { relay } = client(undefined, {
      env: {},
      autoBootstrap: false,
      homeDir: path.resolve('nonexistent-relay-test-home'),
      discoverPipePaths: discover,
      connectSocket: connect,
    });
    expect(relay.configuredExecutor()).toBeUndefined();
    await expect(relay.listProjects()).rejects.toMatchObject({ code: 'RELAY_THREAD_UNCONFIGURED', dispatched: false });
    await expect(relay.sendMessageToThread({ threadId: 'user-chat', prompt: 'hello' })).rejects.toMatchObject({
      code: 'RELAY_THREAD_UNCONFIGURED',
      dispatched: false,
    });
    expect(discover).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it('reads the catalog without impersonating a thread but still refuses tools/call', async () => {
    const { relay, requests } = client(undefined, { env: {}, autoBootstrap: false });
    expect(await relay.listTools()).toHaveLength(TOOLS.length);
    expect(relay.status()).toMatchObject({ connected: true, configured: false });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: 'tools/list', params: { threadStartKind: 'all' } });
    expect(params(requests[0])).not.toHaveProperty('threadId');
    await expect(relay.listProjects()).rejects.toMatchObject({ code: 'RELAY_THREAD_UNCONFIGURED', dispatched: false });
    expect(requests).toHaveLength(1);
  });

  it('resolves explicit executor configuration in priority order and persists only supplied ids', () => {
    const home = path.resolve('configured-relay-test-home');
    const localFile = path.join(home, '.claw-orchestrator', 'codex-desktop-relay.json');
    const codexFile = path.join(home, '.codex', 'native-relay.json');
    const files = new Map([
      [localFile, '{"relayThreadId":"from-clawo","extra":true}'],
      [codexFile, '{"relayThreadId":"from-codex"}'],
    ]);
    vi.spyOn(fs, 'readFileSync').mockImplementation((file) => {
      const value = files.get(String(file));
      if (!value) throw new Error('not found');
      return value;
    });
    const mkdir = vi.spyOn(fs, 'mkdirSync').mockReturnValue(undefined);
    const write = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {});
    const env: NodeJS.ProcessEnv = { CLAWO_CODEX_DESKTOP_EXECUTOR_THREAD: 'first', CODEX_RELAY_ID: 'second' };
    const { relay } = client(undefined, { homeDir: home, env });
    expect(relay.configuredExecutor()).toEqual({ threadId: 'first', source: 'CLAWO_CODEX_DESKTOP_EXECUTOR_THREAD' });
    delete env.CLAWO_CODEX_DESKTOP_EXECUTOR_THREAD;
    expect(relay.configuredExecutor()).toEqual({ threadId: 'second', source: 'CODEX_RELAY_ID' });
    delete env.CODEX_RELAY_ID;
    expect(relay.configuredExecutor()).toEqual({ threadId: 'from-clawo', source: localFile });
    files.delete(localFile);
    expect(relay.configuredExecutor()).toEqual({ threadId: 'from-codex', source: codexFile });
    files.set(localFile, '{"extra":true}');
    relay.setConfiguredExecutorThread(' supplied ');
    expect(mkdir).toHaveBeenCalledWith(path.dirname(localFile), { recursive: true, mode: 0o700 });
    expect(write).toHaveBeenCalledWith(localFile, '{\n  "extra": true,\n  "relayThreadId": "supplied"\n}\n', {
      mode: 0o600,
    });
    expect(() => relay.setConfiguredExecutorThread(' ')).toThrow(CodexDesktopRelayError);
  });

  it('never targets its executor with cross-thread operations', async () => {
    const { relay, requests } = client();
    await expect(relay.sendMessageToThread({ threadId: 'dedicated-executor', prompt: 'no' })).rejects.toMatchObject({
      code: 'RELAY_EXECUTOR_IS_TARGET',
      dispatched: false,
    });
    await expect(relay.waitThreads([{ threadId: 'dedicated-executor' }], 0)).rejects.toMatchObject({
      code: 'RELAY_EXECUTOR_IS_TARGET',
    });
    await expect(relay.readThread({ threadId: 'dedicated-executor' })).rejects.toMatchObject({
      code: 'RELAY_EXECUTOR_IS_TARGET',
    });
    await expect(
      relay.callTool('read_thread', { threadId: 'target' }, { contextThreadId: 'target' }),
    ).rejects.toMatchObject({ code: 'RELAY_BAD_REQUEST' });
    expect(requests).toHaveLength(0);
  });

  it('uses explicit target context, not the executor, for self-scoped attachments and terminal', async () => {
    const { relay, requests } = client();
    await expect(relay.callTool('list_attachments', {})).rejects.toMatchObject({
      code: 'RELAY_CONTEXT_REQUIRED',
      dispatched: false,
    });
    await expect(
      relay.callTool('read_thread_terminal', {}, { contextThreadId: 'one', targetThreadId: 'two' }),
    ).rejects.toMatchObject({ code: 'RELAY_CONTEXT_REQUIRED' });
    await relay.listAttachments('target');
    await relay.createAttachment('target', { attachment_type: 'worktree', path: '/existing' });
    await relay.removeAttachment('target', { attachment_type: 'pull_request', url: 'https://example.invalid/pr/1' });
    await relay.readThreadTerminal('dedicated-executor');
    const calls = requests.filter((request) => request.method === 'tools/call').map(params);
    expect(calls.map((call) => call.threadId)).toEqual(['target', 'target', 'target', 'dedicated-executor']);
    expect(calls.map((call) => call.arguments)).toEqual([
      {},
      { attachment_type: 'worktree', path: '/existing' },
      { attachment_type: 'pull_request', url: 'https://example.invalid/pr/1' },
      {},
    ]);
  });

  it('does not replay a mutation after its bytes were written', async () => {
    const { relay, pipes, requests } = client((_request, pipe) => pipe.destroy());
    await expect(relay.sendMessageToThread({ threadId: 'target', prompt: 'exactly once' })).rejects.toMatchObject({
      code: 'NATIVE_CONNECTION_CLOSED',
      dispatched: true,
    });
    expect(pipes).toHaveLength(1);
    expect(requests.filter((request) => request.method === 'tools/call')).toHaveLength(1);
  });

  it('reconnects and retries a known safe read only once after transport loss', async () => {
    const { relay, pipes, requests } = client((request, pipe, index) => {
      if (index === 0) pipe.destroy();
      else pipe.reply(request, { success: true, structuredContent: { turns: [] } });
    });
    expect(await relay.readThread({ threadId: 'target' })).toEqual({ turns: [] });
    expect(pipes).toHaveLength(2);
    expect(requests.filter((request) => request.method === 'tools/call')).toHaveLength(2);
  });

  it('stops after the second transport loss on a read', async () => {
    const { relay, pipes } = client((_request, pipe) => pipe.destroy());
    await expect(relay.listThreads()).rejects.toMatchObject({ code: 'NATIVE_CONNECTION_CLOSED', dispatched: true });
    expect(pipes).toHaveLength(2);
  });

  it('does not retry an explicit permission denial or change identity', async () => {
    const factory = vi.fn(() => new FakePipe(() => {}, 'EACCES'));
    const { relay } = client(undefined, { connectSocket: factory });
    await expect(relay.listTools()).rejects.toMatchObject({ code: 'EACCES', dispatched: false });
    expect(factory).toHaveBeenCalledTimes(1);
    expect(relay.configuredExecutor()?.threadId).toBe('dedicated-executor');
  });

  it('preserves RPC rejection codes and never retries the rejection', async () => {
    const { relay, pipes } = client((request, pipe) =>
      pipe.push(
        encode({
          jsonrpc: '2.0',
          id: request.id,
          error: { code: -32001, message: 'not permitted' },
        }),
      ),
    );
    await expect(relay.readThread({ threadId: 'target' })).rejects.toMatchObject({
      code: -32001,
      dispatched: true,
      message: 'not permitted',
    });
    expect(pipes).toHaveLength(1);
  });

  it('decodes text tool results and rejects native error envelopes', async () => {
    let count = 0;
    const { relay } = client((request, pipe) => {
      pipe.reply(
        request,
        count++ === 0
          ? { success: true, contentItems: [{ type: 'inputText', text: '{"projects":[]}' }] }
          : { success: false, content: [{ type: 'text', text: 'approval required' }] },
      );
    });
    expect(await relay.listProjects()).toEqual({ projects: [] });
    await expect(relay.listProjects()).rejects.toMatchObject({
      code: 'NATIVE_DISPATCH_FAILED',
      dispatched: true,
      message: 'approval required',
    });
  });

  it('cancels an aborted request on its original socket and reconnects for later requests', async () => {
    let onDispatch: (() => void) | undefined;
    const dispatched = new Promise<void>((resolve) => {
      onDispatch = resolve;
    });
    const { relay, pipes, requests } = client((request, pipe, index) => {
      if (request.method === 'tools/cancel') pipe.destroy();
      else if (index === 0) onDispatch?.();
      else pipe.reply(request, { success: true, structuredContent: { ok: true } });
    });
    const controller = new AbortController();
    const operation = relay.sendMessageToThread({ threadId: 'target', prompt: 'stop me', signal: controller.signal });
    const rejection = expect(operation).rejects.toMatchObject({ code: 'ABORTED', dispatched: true });
    await dispatched;
    const original = requests.find((request) => request.method === 'tools/call')!;
    controller.abort();
    await rejection;
    expect(pipes[0].messages.at(-1)).toEqual({ id: original.id, method: 'tools/cancel', jsonrpc: '2.0' });
    expect(requests.filter((request) => request.method === 'tools/call')).toHaveLength(1);
    expect(await relay.readThread({ threadId: 'target' })).toEqual({ ok: true });
    expect(pipes).toHaveLength(2);
  });

  it('does not send a call for an already-aborted signal', async () => {
    const { relay, requests } = client();
    const controller = new AbortController();
    controller.abort();
    await expect(
      relay.callTool('send_message_to_thread', { threadId: 'target', prompt: 'no' }, { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'ABORTED', dispatched: false });
    expect(requests).toHaveLength(0);
  });

  it('times out with same-socket cancellation and does not replay mutations', async () => {
    vi.useFakeTimers();
    try {
      let onDispatch: (() => void) | undefined;
      const dispatched = new Promise<void>((resolve) => {
        onDispatch = resolve;
      });
      const { relay, requests } = client((request) => {
        if (request.method === 'tools/call') onDispatch?.();
      });
      const operation = relay.callTool(
        'create_thread',
        { prompt: 'new', target: { type: 'projectless' } },
        { timeoutMs: 10 },
      );
      const rejection = expect(operation).rejects.toMatchObject({ code: 'NATIVE_TIMEOUT', dispatched: true });
      await vi.runAllTicks();
      await dispatched;
      await vi.advanceTimersByTimeAsync(11);
      await rejection;
      const original = requests.find((request) => request.method === 'tools/call')!;
      expect(requests.at(-1)).toEqual({ jsonrpc: '2.0', method: 'tools/cancel', id: original.id });
      expect(requests.filter((request) => request.method === 'tools/call')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds outgoing frames before writing the request', async () => {
    const { relay, requests } = client();
    await expect(
      relay.sendMessageToThread({ threadId: 'target', prompt: 'x'.repeat(CODEX_DESKTOP_MAX_FRAME_BYTES) }),
    ).rejects.toMatchObject({ code: 'RELAY_MESSAGE_TOO_LARGE', dispatched: false });
    expect(requests.filter((request) => request.method === 'tools/call')).toHaveLength(0);
  });

  it('refuses unsupported catalog tools without dispatch', async () => {
    const { relay, requests } = client();
    await expect(relay.callTool('unknown_mutation', {})).rejects.toMatchObject({
      code: 'DESKTOP_TOOL_UNAVAILABLE',
      dispatched: false,
    });
    expect(requests).toHaveLength(1);
  });

  it.each(['CLAWO_CODEX_DESKTOP_PIPE', 'CODEX_APP_TOOLS_PIPE', 'CODEX_APP_TOOLS_PIPE_PATH'])(
    'honors the explicit %s pipe override without discovery',
    async (name) => {
      const discover = vi.fn(() => ['should-not-be-selected']);
      const factory = vi.fn(() => new FakePipe(() => {}));
      const { relay } = client(undefined, {
        pipePath: undefined,
        env: { CODEX_RELAY_ID: 'executor', [name]: 'explicit-fake' },
        discoverPipePaths: discover,
        connectSocket: factory,
      });
      await relay.connect();
      expect(factory).toHaveBeenCalledWith('explicit-fake');
      expect(discover).not.toHaveBeenCalled();
    },
  );

  it('refuses ambiguous discovered pipes rather than probing or picking one', async () => {
    const factory = vi.fn(() => new FakePipe(() => {}));
    const { relay } = client(undefined, {
      pipePath: undefined,
      platform: 'win32',
      discoverPipePaths: () => ['fake-one', 'fake-two'],
      connectSocket: factory,
    });
    await expect(relay.connect()).rejects.toMatchObject({ code: 'NATIVE_PIPE_AMBIGUOUS', dispatched: false });
    expect(factory).not.toHaveBeenCalled();
  });

  it('only activates the normal app when explicitly opted in and no pipe exists', async () => {
    const discover = vi.fn().mockReturnValueOnce([]).mockReturnValueOnce(['fake-after-activation']);
    const launch = vi.fn(async () => {});
    const factory = vi.fn(() => new FakePipe(() => {}));
    const { relay } = client(undefined, {
      pipePath: undefined,
      platform: 'win32',
      discoverPipePaths: discover,
      autoLaunch: true,
      launchDesktop: launch,
      connectSocket: factory,
    });
    await relay.connect();
    expect(launch).toHaveBeenCalledTimes(1);
    expect(factory).toHaveBeenCalledWith('fake-after-activation');
  });

  it('disposes pending requests and owns only its socket, not Desktop processes', async () => {
    let onDispatch: (() => void) | undefined;
    const dispatched = new Promise<void>((resolve) => {
      onDispatch = resolve;
    });
    const { relay, pipes } = client(() => onDispatch?.());
    const operation = relay.readThread({ threadId: 'target' });
    const rejection = expect(operation).rejects.toMatchObject({ code: 'RELAY_DISPOSED', dispatched: true });
    await dispatched;
    relay.dispose();
    relay.dispose();
    await rejection;
    expect(pipes[0].destroyed).toBe(true);
    await expect(relay.connect()).rejects.toMatchObject({ code: 'RELAY_DISPOSED' });
    await expect(relay.listTools()).rejects.toMatchObject({ code: 'RELAY_DISPOSED' });
  });

  it('requires explicit cross-thread targets even when native tools default to the caller', async () => {
    const { relay, requests } = client();
    await expect(relay.callTool('set_thread_title', { title: 'do not rename executor' })).rejects.toMatchObject({
      code: 'RELAY_TARGET_REQUIRED',
      dispatched: false,
    });
    await expect(relay.callTool('fork_thread', {})).rejects.toMatchObject({
      code: 'RELAY_TARGET_REQUIRED',
      dispatched: false,
    });
    expect(requests).toHaveLength(0);
  });

  it('does not label a failed catalog read as dispatch of the requested mutation', async () => {
    const messages: JsonRecord[] = [];
    const { relay } = client(undefined, {
      connectSocket: () =>
        new FakePipe((message, pipe) => {
          messages.push(message);
          pipe.destroy();
        }),
    });
    await expect(relay.sendMessageToThread({ threadId: 'target', prompt: 'not sent' })).rejects.toMatchObject({
      code: 'NATIVE_CONNECTION_CLOSED',
      dispatched: false,
    });
    expect(messages).toHaveLength(2);
    expect(messages.every((message) => message.method === 'tools/list')).toBe(true);
  });

  it('aborts catalog preflight promptly without cancelling an undispatched mutation', async () => {
    let onList: (() => void) | undefined;
    const listed = new Promise<void>((resolve) => {
      onList = resolve;
    });
    const messages: JsonRecord[] = [];
    const { relay } = client(undefined, {
      connectSocket: () =>
        new FakePipe((message) => {
          messages.push(message);
          onList?.();
        }),
    });
    const controller = new AbortController();
    const operation = relay.callTool(
      'send_message_to_thread',
      { threadId: 'target', prompt: 'not sent' },
      { signal: controller.signal },
    );
    const rejection = expect(operation).rejects.toMatchObject({ code: 'ABORTED', dispatched: false });
    await listed;
    controller.abort();
    await rejection;
    expect(messages).toHaveLength(1);
    expect(messages[0].method).toBe('tools/list');
  });

  it('does not mistake a same-id cancellation acknowledgement for tool success', async () => {
    let onDispatch: (() => void) | undefined;
    const dispatched = new Promise<void>((resolve) => {
      onDispatch = resolve;
    });
    const { relay } = client((request, pipe) => {
      if (request.method === 'tools/cancel') pipe.reply(request, { success: true });
      else onDispatch?.();
    });
    const controller = new AbortController();
    const operation = relay.callTool(
      'send_message_to_thread',
      { threadId: 'target', prompt: 'stop' },
      { signal: controller.signal },
    );
    const rejection = expect(operation).rejects.toMatchObject({ code: 'ABORTED', dispatched: true });
    await dispatched;
    controller.abort();
    await rejection;
  });

  it('snapshots validated arguments before asynchronous catalog loading', async () => {
    const { relay, requests } = client();
    const args = { threadId: 'target', prompt: 'message' };
    const operation = relay.callTool('send_message_to_thread', args);
    args.threadId = 'dedicated-executor';
    await operation;
    expect(params(requests.find((request) => request.method === 'tools/call')!).arguments).toEqual({
      threadId: 'target',
      prompt: 'message',
    });
  });

  it('reconnects a safe read after a throwing write but never reuses the failed socket', async () => {
    const { relay, pipes } = client((request, pipe, index) => {
      if (index === 0) throw new Error('write failed after dispatch');
      pipe.reply(request, { success: true, structuredContent: { turns: [] } });
    });
    expect(await relay.readThread({ threadId: 'target' })).toEqual({ turns: [] });
    expect(pipes).toHaveLength(2);
    expect(pipes[0].destroyed).toBe(true);
  });

  it('lazily shares clients and resets them on global disposal', () => {
    const factory = vi.fn(() => new FakePipe(() => {}));
    const options: CodexDesktopRelayOptions = {
      env: { CODEX_RELAY_ID: 'executor' },
      pipePath: 'fake',
      connectSocket: factory,
    };
    const first = getCodexDesktopRelay(options);
    expect(getCodexDesktopRelay(options)).toBe(first);
    expect(factory).not.toHaveBeenCalled();
    disposeCodexDesktopRelays();
    expect(first.status().disposed).toBe(true);
    expect(getCodexDesktopRelay(options)).not.toBe(first);
  });
});

describe('Codex Desktop one-time executor bootstrap', () => {
  it('connects first, persists one internal executor and keeps subsequent calls on the native pipe', async () => {
    const home = isolatedHome();
    const bootstrap = vi.fn(async () => {
      expect(relay.status().connected).toBe(true);
      return { threadId: 'created-internal-executor', bin: 'store-codex.exe', released: true };
    });
    const { relay, requests } = client(undefined, { env: {}, homeDir: home, bootstrapExecutor: bootstrap });
    expect(relay.status()).toMatchObject({ autoBootstrap: true, configured: false });
    await relay.listProjects();
    await relay.listThreads();
    expect(bootstrap).toHaveBeenCalledTimes(1);
    expect(bootstrap).toHaveBeenCalledWith(
      expect.objectContaining({ homeDir: home, codexHome: path.join(home, '.codex') }),
    );
    const config = JSON.parse(
      fs.readFileSync(path.join(home, '.claw-orchestrator', 'codex-desktop-relay.json'), 'utf8'),
    );
    expect(config).toMatchObject({
      relayThreadId: 'created-internal-executor',
      bootstrappedBy: 'claw-orchestrator',
      bootstrappedAt: expect.any(String),
    });
    expect(requests.filter((request) => request.method === 'tools/call')).toHaveLength(2);
    for (const request of requests.filter((entry) => entry.method === 'tools/call'))
      expect(params(request).threadId).toBe('created-internal-executor');
    const restarted = client(undefined, { env: {}, homeDir: home, bootstrapExecutor: bootstrap }).relay;
    await restarted.listProjects();
    expect(bootstrap).toHaveBeenCalledTimes(1);
  });

  it('does not bootstrap when the Desktop pipe is unreachable', async () => {
    const bootstrap = vi.fn(async () => ({ threadId: 'must-not-exist', bin: 'codex', released: true }));
    const { relay } = client(undefined, {
      env: {},
      homeDir: isolatedHome(),
      autoLaunch: false,
      bootstrapExecutor: bootstrap,
      connectSocket: () => new FakePipe(() => {}, 'EACCES'),
    });
    await expect(relay.listProjects()).rejects.toMatchObject({ code: 'EACCES', dispatched: false });
    expect(bootstrap).not.toHaveBeenCalled();
  });

  it('shares one bootstrap across concurrent native calls', async () => {
    let started!: () => void;
    let finish!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const bootstrap = vi.fn(async () => {
      started();
      await gate;
      return { threadId: 'shared-executor', bin: 'codex', released: true };
    });
    const { relay } = client(undefined, { env: {}, homeDir: isolatedHome(), bootstrapExecutor: bootstrap });
    const projects = relay.listProjects();
    const threads = relay.listThreads();
    await ready;
    expect(bootstrap).toHaveBeenCalledTimes(1);
    finish();
    await Promise.all([projects, threads]);
    expect(bootstrap).toHaveBeenCalledTimes(1);
  });

  it('never initializes on status, connect or tools/list', async () => {
    const bootstrap = vi.fn(async () => ({ threadId: 'must-not-exist', bin: 'codex', released: true }));
    const { relay } = client(undefined, { env: {}, homeDir: isolatedHome(), bootstrapExecutor: bootstrap });
    relay.status();
    await relay.connect();
    await relay.listTools();
    expect(bootstrap).not.toHaveBeenCalled();
    expect(relay.status()).toMatchObject({ configured: false, connected: true, autoBootstrap: true });
  });

  it.each([{ CLAWO_CODEX_DESKTOP_NO_BOOTSTRAP: '1' }, { CLAWO_CODEX_DESKTOP_AUTO_BOOTSTRAP: '0' }])(
    'honors automatic initialization opt-out %j',
    async (env) => {
      const bootstrap = vi.fn(async () => ({ threadId: 'must-not-exist', bin: 'codex', released: true }));
      const { relay, pipes } = client(undefined, { env, homeDir: isolatedHome(), bootstrapExecutor: bootstrap });
      await expect(relay.listProjects()).rejects.toMatchObject({
        code: 'RELAY_THREAD_UNCONFIGURED',
        dispatched: false,
      });
      expect(relay.status().autoBootstrap).toBe(false);
      expect(pipes).toHaveLength(0);
      expect(bootstrap).not.toHaveBeenCalled();
    },
  );

  it('reuses an explicit executor and recreates only when force is requested', async () => {
    const bootstrap = vi.fn(async () => ({ threadId: 'new-internal-executor', bin: 'codex', released: true }));
    const { relay } = client(undefined, { env: {}, homeDir: isolatedHome(), bootstrapExecutor: bootstrap });
    relay.setConfiguredExecutorThread('operator-executor');
    await expect(relay.bootstrapExecutor()).resolves.toMatchObject({
      reused: true,
      bootstrapped: false,
      executorThreadId: 'operator-executor',
    });
    expect(bootstrap).not.toHaveBeenCalled();
    await expect(relay.bootstrapExecutor({ force: true })).resolves.toMatchObject({
      reused: false,
      bootstrapped: true,
      executorThreadId: 'new-internal-executor',
      released: true,
    });
    expect(bootstrap).toHaveBeenCalledTimes(1);
  });

  it('wraps failures without dispatching a native task and allows later initialization retry', async () => {
    const bootstrap = vi
      .fn()
      .mockRejectedValueOnce(new Error('bootstrap executable unavailable'))
      .mockResolvedValueOnce({ threadId: 'retry-executor', bin: 'codex', released: true });
    const { relay, requests } = client(undefined, { env: {}, homeDir: isolatedHome(), bootstrapExecutor: bootstrap });
    await expect(relay.listProjects()).rejects.toMatchObject({
      code: 'RELAY_BOOTSTRAP_FAILED',
      dispatched: false,
      message: 'bootstrap executable unavailable',
    });
    expect(requests).toHaveLength(0);
    await relay.listProjects();
    expect(bootstrap).toHaveBeenCalledTimes(2);
    expect(relay.status()).toMatchObject({ configured: true, executorThreadId: 'retry-executor' });
  });

  it('preserves AbortError as ABORTED and does not persist it', async () => {
    const home = isolatedHome();
    const bootstrap = vi.fn(async () => {
      throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
    });
    const { relay } = client(undefined, { env: {}, homeDir: home, bootstrapExecutor: bootstrap });
    await expect(relay.bootstrapExecutor()).rejects.toMatchObject({ code: 'ABORTED', dispatched: false });
    expect(fs.existsSync(path.join(home, '.claw-orchestrator', 'codex-desktop-relay.json'))).toBe(false);
  });

  it('rejects invalid arguments and cancelled calls without connecting or bootstrapping', async () => {
    const bootstrap = vi.fn(async () => ({ threadId: 'must-not-exist', bin: 'codex', released: true }));
    const { relay, pipes } = client(undefined, { env: {}, homeDir: isolatedHome(), bootstrapExecutor: bootstrap });
    await expect(relay.callTool('', {})).rejects.toMatchObject({ code: 'RELAY_BAD_REQUEST' });
    await expect(relay.callTool('list_projects', { impossible: () => {} })).rejects.toMatchObject({
      code: 'RELAY_BAD_REQUEST',
    });
    const controller = new AbortController();
    controller.abort();
    await expect(relay.callTool('list_projects', {}, { signal: controller.signal })).rejects.toMatchObject({
      code: 'ABORTED',
    });
    expect(bootstrap).not.toHaveBeenCalled();
    expect(pipes).toHaveLength(0);
  });
});
