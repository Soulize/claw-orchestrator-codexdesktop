import { EventEmitter, getEventListeners } from 'node:events';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CodexAppClient, type CodexAppClientOptions } from '../codex-app-client.js';
import {
  bootstrapDesktopExecutorThread,
  DEFAULT_RELAY_EXECUTOR_TITLE,
  resolveDesktopCodexBin,
  type BootstrapDesktopExecutorOptions,
  type DesktopBootstrapClient,
  type ResolveDesktopCodexBinOptions,
} from '../codex-desktop-bootstrap.js';

const STORE_KEY =
  'HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';

function filesystem(files: Record<string, number> = {}, directories: Record<string, string[]> = {}) {
  const normalize = (value: string): string => value.replaceAll('\\', '/').toLowerCase();
  const entries = new Map(Object.entries(files).map(([file, modified]) => [normalize(file), modified]));
  return {
    existsSync: vi.fn((file: string) => entries.has(normalize(file))),
    statSync: vi.fn((file: string) => {
      const modified = entries.get(normalize(file));
      if (modified === undefined) throw new Error('ENOENT');
      return { isFile: () => true, mtimeMs: modified };
    }),
    readdirSync: vi.fn((directory: string) => directories[directory] ?? []),
  };
}

function resolverOptions(
  files: Record<string, number> = {},
  overrides: ResolveDesktopCodexBinOptions = {},
): ResolveDesktopCodexBinOptions {
  return {
    platform: 'win32',
    homeDir: 'C:\\Users\\tester',
    env: {},
    ...filesystem(files),
    execFile: vi.fn(async () => ''),
    ...overrides,
  };
}

class FakeClient extends EventEmitter implements DesktopBootstrapClient {
  handler?: (method: string, params: unknown) => unknown | Promise<unknown>;
  readonly close = vi.fn();
  readonly notify = vi.fn<(method: string, params?: unknown) => void>();
  readonly request = vi.fn(async (method: string, params: unknown, _timeoutMs?: number): Promise<unknown> => {
    if (this.handler) return this.handler(method, params);
    if (method === 'thread/start') return { thread: { id: 'executor-1' } };
    if (method === 'thread/unsubscribe') {
      this.emit('notification', 'thread/closed', { threadId: 'executor-1' });
      return { status: 'unsubscribed' };
    }
    return {};
  });
}

function clientScope(
  client: DesktopBootstrapClient,
  opened: CodexAppClientOptions[] = [],
): NonNullable<BootstrapDesktopExecutorOptions['withClient']> {
  return async <T>(options: CodexAppClientOptions, fn: (client: DesktopBootstrapClient) => Promise<T>): Promise<T> => {
    opened.push(options);
    try {
      return await fn(client);
    } finally {
      client.close();
    }
  };
}

function bootstrapOptions(
  client: DesktopBootstrapClient,
  overrides: BootstrapDesktopExecutorOptions = {},
): BootstrapDesktopExecutorOptions {
  return {
    platform: 'linux',
    homeDir: '/home/tester',
    codexBin: '/installed/codex',
    env: {},
    ...filesystem({ '/installed/codex': 1 }),
    withClient: clientScope(client),
    timeoutMs: 20,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('resolveDesktopCodexBin', () => {
  it('honors an explicit binary before environment overrides and discovery', async () => {
    const execFile = vi.fn(async () => '');
    const options = resolverOptions(
      { 'D:/explicit/codex.exe': 1 },
      {
        codexBin: 'D:/explicit/codex.exe',
        env: { CODEX_BIN: 'D:/other/codex.exe', CODEX_CLI_PATH: 'D:/third/codex.exe' },
        execFile,
      },
    );
    expect(await resolveDesktopCodexBin(options)).toBe('D:/explicit/codex.exe');
    expect(execFile).not.toHaveBeenCalled();
  });

  it('uses CODEX_BIN before CODEX_CLI_PATH, case-insensitively on Windows', async () => {
    const options = resolverOptions(
      { 'D:/bin.exe': 1, 'D:/cli.exe': 2 },
      {
        env: { codex_bin: 'D:/bin.exe', CODEX_CLI_PATH: 'D:/cli.exe' },
      },
    );
    expect(await resolveDesktopCodexBin(options)).toBe('D:/bin.exe');
    expect(await resolveDesktopCodexBin({ ...options, env: { CODEX_CLI_PATH: 'D:/cli.exe' } })).toBe('D:/cli.exe');
  });

  it('leaves an explicit bare command authoritative without filesystem or Store queries', async () => {
    const options = resolverOptions({}, { codexBin: 'custom', env: { Path: 'D:\\tools' } });
    expect(await resolveDesktopCodexBin(options)).toBe('custom');
    expect(options.existsSync).not.toHaveBeenCalled();
    expect(options.execFile).not.toHaveBeenCalled();
  });

  it('does not silently replace a missing explicit override', async () => {
    const options = resolverOptions(
      { 'D:/tools/codex.exe': 1 },
      { codexBin: 'D:/missing.exe', env: { PATH: 'D:/tools' } },
    );
    expect(await resolveDesktopCodexBin(options)).toBeUndefined();
    expect(options.execFile).not.toHaveBeenCalled();
  });

  it('reads known Store package registry keys, ignoring localized text and ordering numeric versions', async () => {
    const older = `${STORE_KEY}\\OpenAI.Codex_26.9.12.0_x64__publisher`;
    const newer = `${STORE_KEY}\\OpenAI.Codex_26.1123.12889.0_x64__publisher`;
    const oldRoot = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.9.12.0_x64__publisher';
    const newRoot = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1123.12889.0_x64__publisher';
    const bin = path.win32.join(newRoot, 'app', 'resources', 'codex.exe');
    const execFile = vi.fn(async (_file: string, args: readonly string[]) => {
      if (args.includes('/f')) return `搜索结果: 2 项\r\n${older}\r\n${newer}\r\n搜索结束。`;
      if (args[1] === newer) return `\r\n${newer}\r\n    PackageRootFolder    REG_SZ    ${newRoot}\r\n操作成功完成。`;
      return `    PackageRootFolder    REG_SZ    ${oldRoot}`;
    });
    const options = resolverOptions(
      { [bin]: 1, [path.win32.join(oldRoot, 'app/resources/codex.exe')]: 2 },
      { execFile },
    );
    expect(await resolveDesktopCodexBin(options)).toBe(bin);
    expect(execFile.mock.calls.map((call) => call[1][1])).toEqual([expect.stringContaining('HKCU\\'), newer]);
    expect(execFile.mock.calls[0]).toEqual([
      'reg.exe',
      ['query', expect.stringContaining('AppModel\\Repository\\Packages'), '/f', 'OpenAI.Codex_', '/k'],
    ]);
    expect(options.readdirSync).not.toHaveBeenCalled();
  });

  it('skips stale registry packages before an installed older package', async () => {
    const newest = `${STORE_KEY}\\OpenAI.Codex_27.1.0.0_x64__publisher`;
    const installed = `${STORE_KEY}\\OpenAI.Codex_26.12.0.0_x64__publisher`;
    const root = 'C:\\Store\\installed';
    const bin = path.win32.join(root, 'app/resources/codex.exe');
    const execFile = vi.fn(async (_file: string, args: readonly string[]) => {
      if (args.includes('/f')) return `${installed}\n${newest}`;
      if (args[1] === newest) throw new Error('package not registered');
      return `PackageRootFolder    REG_SZ    ${root}`;
    });
    expect(await resolveDesktopCodexBin(resolverOptions({ [bin]: 1 }, { execFile }))).toBe(bin);
    expect(execFile).toHaveBeenCalledTimes(3);
  });

  it('falls back to Get-AppxPackage without scanning WindowsApps', async () => {
    const root = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_27.2.0.0_x64__publisher';
    const bin = path.win32.join(root, 'app/resources/codex.exe');
    const execFile = vi.fn(async (file: string) => {
      if (file === 'reg.exe') throw new Error('reg unavailable');
      return `应用包信息\r\n${root}\r\n`;
    });
    const options = resolverOptions({ [bin]: 1 }, { execFile });
    expect(await resolveDesktopCodexBin(options)).toBe(bin);
    expect(execFile).toHaveBeenLastCalledWith('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      expect.stringContaining('Get-AppxPackage -Name OpenAI.Codex'),
    ]);
    expect(options.readdirSync).not.toHaveBeenCalled();
  });

  it('selects the newest existing local native installation after Store discovery fails', async () => {
    const root = 'C:\\Users\\tester\\AppData\\Local\\Programs\\Codex';
    const older = path.win32.join(root, 'resources/codex.exe');
    const newer = path.win32.join(root, 'app-27.2.0/resources/codex.exe');
    const disk = filesystem({ [older]: 1, [newer]: 10 }, { [root]: ['app-27.2.0', 'unrelated'] });
    const execFile = vi.fn(async () => {
      throw new Error('not installed from Store');
    });
    expect(await resolveDesktopCodexBin(resolverOptions({}, { ...disk, execFile }))).toBe(newer);
    expect(disk.readdirSync.mock.calls.every(([directory]) => !directory.includes('WindowsApps'))).toBe(true);
  });

  it('finds versioned OpenAI local bins and the non-versioned Programs install', async () => {
    const root = 'C:\\Users\\tester\\AppData\\Local\\OpenAI\\Codex\\bin';
    const older = path.win32.join(root, '26.9', 'codex.exe');
    const newer = path.win32.join(root, '26.10', 'codex.exe');
    const disk = filesystem({ [older]: 1, [newer]: 10 }, { [root]: ['26.9', '26.10'] });
    expect(await resolveDesktopCodexBin(resolverOptions({}, disk))).toBe(newer);
    const programs = 'C:\\Users\\tester\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe';
    expect(await resolveDesktopCodexBin(resolverOptions({ [programs]: 1 }))).toBe(programs);
  });

  it('defers ProgramFiles nodejs cmd shims until native PATH search is complete', async () => {
    const shim = 'C:\\Program Files\\nodejs\\codex.cmd';
    const native = 'C:\\tools\\codex.exe';
    const env = { ProgramFiles: 'C:\\Program Files', PATH: 'C:\\tools' };
    expect(await resolveDesktopCodexBin(resolverOptions({ [shim]: 10, [native]: 1 }, { env }))).toBe(native);
    expect(await resolveDesktopCodexBin(resolverOptions({ [shim]: 10 }, { env }))).toBe(shim);
  });

  it('prefers native PATH binaries to earlier cmd shims', async () => {
    const options = resolverOptions(
      { 'C:/first/codex.cmd': 1, 'C:/second/codex.exe': 1 },
      {
        env: { PATH: 'C:\\first;C:\\second' },
      },
    );
    expect(await resolveDesktopCodexBin(options)).toBe('C:\\second\\codex.exe');
  });

  it('uses a cmd shim only after all native candidates are missing', async () => {
    const options = resolverOptions({ 'C:/first/codex.cmd': 1 }, { env: { PATH: 'C:\\first' } });
    expect(await resolveDesktopCodexBin(options)).toBe('C:\\first\\codex.cmd');
  });

  it('returns undefined when no binary is installed or the candidate is a directory', async () => {
    expect(await resolveDesktopCodexBin(resolverOptions())).toBeUndefined();
    const options = resolverOptions(
      { 'C:/not-a-file': 1 },
      {
        codexBin: 'C:/not-a-file',
        statSync: () => ({ isFile: () => false, mtimeMs: 1 }),
      },
    );
    expect(await resolveDesktopCodexBin(options)).toBeUndefined();
  });

  it.each([
    ['/Applications/ChatGPT.app/Contents/Resources/codex', 'darwin'],
    ['/home/tester/.npm-global/bin/codex', 'linux'],
    ['/opt/homebrew/bin/codex', 'darwin'],
    ['/home/tester/.volta/bin/codex', 'linux'],
    ['/home/tester/.bun/bin/codex', 'linux'],
  ] as const)('finds the known Unix install %s', async (bin, platform) => {
    expect(await resolveDesktopCodexBin(resolverOptions({ [bin]: 1 }, { platform, homeDir: '/home/tester' }))).toBe(
      bin,
    );
  });

  it('supports standard macOS app and Linux PATH locations without Windows commands', async () => {
    const mac = '/Applications/Codex.app/Contents/Resources/codex';
    const macOptions = resolverOptions({ [mac]: 1 }, { platform: 'darwin', homeDir: '/Users/tester' });
    expect(await resolveDesktopCodexBin(macOptions)).toBe(mac);
    expect(macOptions.execFile).not.toHaveBeenCalled();
    const linuxOptions = resolverOptions(
      { '/custom/bin/codex': 1 },
      {
        platform: 'linux',
        homeDir: '/home/tester',
        env: { PATH: '/missing:/custom/bin' },
      },
    );
    expect(await resolveDesktopCodexBin(linuxOptions)).toBe('/custom/bin/codex');
    expect(linuxOptions.execFile).not.toHaveBeenCalled();
  });
});

describe('bootstrapDesktopExecutorThread', () => {
  it('requests full access for an empty executor, names it, observes release, and closes the client', async () => {
    const client = new FakeClient();
    const opened: CodexAppClientOptions[] = [];
    const signal = new AbortController().signal;
    const result = await bootstrapDesktopExecutorThread(
      bootstrapOptions(client, {
        codexHome: '/native/codex-home',
        env: { KEEP: 'value', OMIT: undefined, CODEX_HOME: '/wrong' },
        signal,
        withClient: clientScope(client, opened),
      }),
    );
    expect(result).toEqual({ threadId: 'executor-1', bin: '/installed/codex', released: true });
    expect(opened).toEqual([
      {
        bin: '/installed/codex',
        cwd: '/home/tester',
        env: { KEEP: 'value', CODEX_HOME: '/native/codex-home' },
        startTimeoutMs: 20,
      },
    ]);
    expect(client.notify).toHaveBeenCalledExactlyOnceWith('initialized', {});
    expect(client.request.mock.calls).toEqual([
      ['thread/start', { cwd: '/home/tester', approvalPolicy: 'never', sandbox: 'danger-full-access' }, 20],
      ['thread/name/set', { threadId: 'executor-1', name: DEFAULT_RELAY_EXECUTOR_TITLE }, 20],
      ['thread/unsubscribe', { threadId: 'executor-1' }, 20],
    ]);
    expect(DEFAULT_RELAY_EXECUTOR_TITLE).toBe('Native Relay (internal executor, do not open)');
    expect(client.notify.mock.invocationCallOrder[0]).toBeLessThan(client.request.mock.invocationCallOrder[0]);
    expect(client.close).toHaveBeenCalledTimes(1);
    expect(client.listenerCount('notification')).toBe(0);
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });

  it('caps cosmetic naming at ten seconds and unsubscribe at five seconds', async () => {
    const client = new FakeClient();
    await bootstrapDesktopExecutorThread(bootstrapOptions(client, { timeoutMs: 30_000 }));
    expect(client.request.mock.calls.map(([method, _params, timeout]) => [method, timeout])).toEqual([
      ['thread/start', 30_000],
      ['thread/name/set', 10_000],
      ['thread/unsubscribe', 5_000],
    ]);
  });

  it('uses the existing withCodexAppClient scope by default', async () => {
    const client = new FakeClient();
    const open = vi.spyOn(CodexAppClient, 'open').mockResolvedValue(client as unknown as CodexAppClient);
    await bootstrapDesktopExecutorThread(bootstrapOptions(client, { withClient: undefined }));
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ bin: '/installed/codex', cwd: '/home/tester' }));
    expect(client.close).toHaveBeenCalledExactlyOnceWith();
  });

  it('defaults CODEX_HOME to the environment, then the supplied home directory', async () => {
    const opened: CodexAppClientOptions[] = [];
    const client = new FakeClient();
    await bootstrapDesktopExecutorThread(
      bootstrapOptions(client, { env: { CODEX_HOME: '/existing/home' }, withClient: clientScope(client, opened) }),
    );
    await bootstrapDesktopExecutorThread(bootstrapOptions(client, { withClient: clientScope(client, opened) }));
    expect(opened.map((options) => options.env?.CODEX_HOME)).toEqual(['/existing/home', '/home/tester/.codex']);
  });

  it('accepts the thread/started notification id when the response omits it', async () => {
    const client = new FakeClient();
    client.handler = (method) => {
      if (method === 'thread/start') {
        client.emit('notification', 'thread/started', { thread: { id: 'notification-id' } });
        return {};
      }
      return { status: 'notLoaded' };
    };
    expect(await bootstrapDesktopExecutorThread(bootstrapOptions(client))).toEqual({
      threadId: 'notification-id',
      bin: '/installed/codex',
      released: true,
    });
  });

  it('treats notLoaded as release proof without waiting for a notification', async () => {
    const client = new FakeClient();
    client.handler = (method) =>
      method === 'thread/start' ? { thread: { id: 'executor-1' } } : { status: 'notLoaded' };
    expect((await bootstrapDesktopExecutorThread(bootstrapOptions(client))).released).toBe(true);
  });

  it('does not mistake an unsubscribe acknowledgement or another closed thread for release', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.handler = (method) => {
      if (method === 'thread/start') return { thread: { id: 'executor-1' } };
      if (method === 'thread/unsubscribe')
        client.emit('notification', 'thread/closed', { threadId: 'some-other-thread' });
      return { status: 'unsubscribed' };
    };
    const pending = bootstrapDesktopExecutorThread(bootstrapOptions(client));
    await vi.advanceTimersByTimeAsync(20);
    expect((await pending).released).toBe(false);
    expect(client.close).toHaveBeenCalledTimes(1);
    expect(client.listenerCount('notification')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('observes a matching thread/closed notification after the unsubscribe acknowledgement', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.handler = (method) => {
      if (method === 'thread/start') return { thread: { id: 'executor-1' } };
      if (method === 'thread/unsubscribe')
        setTimeout(() => client.emit('notification', 'thread/closed', { threadId: 'executor-1' }), 5);
      return { status: 'unsubscribed' };
    };
    const pending = bootstrapDesktopExecutorThread(bootstrapOptions(client));
    await vi.advanceTimersByTimeAsync(5);
    expect((await pending).released).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('treats naming and unsubscribe failures as best-effort and still closes', async () => {
    const client = new FakeClient();
    client.handler = (method) => {
      if (method === 'thread/start') return { thread: { id: 'executor-1' } };
      throw new Error('method unavailable');
    };
    expect((await bootstrapDesktopExecutorThread(bootstrapOptions(client))).released).toBe(false);
    expect(client.request.mock.calls.map(([method]) => method)).toEqual([
      'thread/start',
      'thread/name/set',
      'thread/unsubscribe',
    ]);
    expect(client.close).toHaveBeenCalledTimes(1);
    expect(client.listenerCount('notification')).toBe(0);
  });

  it('throws an explicit error for a missing binary without opening a client', async () => {
    const client = new FakeClient();
    const withClient = vi.fn(clientScope(client)) as NonNullable<BootstrapDesktopExecutorOptions['withClient']>;
    await expect(
      bootstrapDesktopExecutorThread(
        bootstrapOptions(client, {
          ...filesystem(),
          withClient,
        }),
      ),
    ).rejects.toThrow('no Codex executable found');
    expect(withClient).not.toHaveBeenCalled();
  });

  it('fails explicitly and closes when no id is provided by either response or notification', async () => {
    const client = new FakeClient();
    client.handler = () => ({});
    const signal = new AbortController().signal;
    await expect(bootstrapDesktopExecutorThread(bootstrapOptions(client, { signal }))).rejects.toThrow('no thread id');
    expect(client.request.mock.calls.map(([method]) => method)).toEqual(['thread/start']);
    expect(client.close).toHaveBeenCalledTimes(1);
    expect(client.listenerCount('notification')).toBe(0);
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });

  it('does not retry a rejected thread/start and cleans up the scope', async () => {
    const client = new FakeClient();
    client.handler = () => {
      throw new Error('permission denied');
    };
    await expect(bootstrapDesktopExecutorThread(bootstrapOptions(client))).rejects.toThrow('permission denied');
    expect(client.request).toHaveBeenCalledTimes(1);
    expect(client.close).toHaveBeenCalledTimes(1);
    expect(client.listenerCount('notification')).toBe(0);
  });

  it('closes and cleans up if sending initialized fails', async () => {
    const client = new FakeClient();
    client.notify.mockImplementation(() => {
      throw new Error('not writable');
    });
    await expect(bootstrapDesktopExecutorThread(bootstrapOptions(client))).rejects.toThrow('not writable');
    expect(client.request).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalledTimes(1);
    expect(client.listenerCount('notification')).toBe(0);
  });

  it('rejects an already-aborted signal before binary discovery or spawn', async () => {
    const client = new FakeClient();
    const controller = new AbortController();
    controller.abort();
    const withClient = vi.fn(clientScope(client)) as NonNullable<BootstrapDesktopExecutorOptions['withClient']>;
    const existsSync = vi.fn(() => true);
    await expect(
      bootstrapDesktopExecutorThread(bootstrapOptions(client, { signal: controller.signal, withClient, existsSync })),
    ).rejects.toMatchObject({ name: 'AbortError', code: 'ABORTED' });
    expect(existsSync).not.toHaveBeenCalled();
    expect(withClient).not.toHaveBeenCalled();
  });

  it('checks for abort again after resolution and before spawn', async () => {
    const client = new FakeClient();
    const controller = new AbortController();
    const withClient = vi.fn(clientScope(client)) as NonNullable<BootstrapDesktopExecutorOptions['withClient']>;
    const disk = filesystem({ '/installed/codex': 1 });
    const existsSync = (file: string): boolean => {
      controller.abort();
      return disk.existsSync(file);
    };
    await expect(
      bootstrapDesktopExecutorThread(bootstrapOptions(client, { signal: controller.signal, withClient, existsSync })),
    ).rejects.toMatchObject({ name: 'AbortError', code: 'ABORTED' });
    expect(withClient).not.toHaveBeenCalled();
  });

  it('closes a client if cancellation occurs while it is opening', async () => {
    const client = new FakeClient();
    const controller = new AbortController();
    const withClient: NonNullable<BootstrapDesktopExecutorOptions['withClient']> = async <T>(
      _options: CodexAppClientOptions,
      fn: (client: DesktopBootstrapClient) => Promise<T>,
    ): Promise<T> => {
      controller.abort();
      try {
        return await fn(client);
      } finally {
        client.close();
      }
    };
    await expect(
      bootstrapDesktopExecutorThread(bootstrapOptions(client, { signal: controller.signal, withClient })),
    ).rejects.toMatchObject({ name: 'AbortError', code: 'ABORTED' });
    expect(client.close).toHaveBeenCalled();
    expect(client.notify).not.toHaveBeenCalled();
    expect(client.request).not.toHaveBeenCalled();
    expect(client.listenerCount('notification')).toBe(0);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('immediately closes on abort during a request and never sends another mutation', async () => {
    const client = new FakeClient();
    const controller = new AbortController();
    client.handler = () => {
      controller.abort();
      return new Promise<never>(() => {});
    };
    await expect(
      bootstrapDesktopExecutorThread(bootstrapOptions(client, { signal: controller.signal })),
    ).rejects.toMatchObject({ name: 'AbortError', code: 'ABORTED' });
    expect(client.request.mock.calls.map(([method]) => method)).toEqual(['thread/start']);
    expect(client.close).toHaveBeenCalled();
    expect(client.listenerCount('notification')).toBe(0);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });
});

describe('CodexAppClient.notify', () => {
  it('writes initialized as a JSON-RPC notification without a request id', () => {
    const write = vi.fn();
    const client = { closed: false, proc: { stdin: { writable: true, write } } } as unknown as CodexAppClient;
    CodexAppClient.prototype.notify.call(client, 'initialized');
    expect(write).toHaveBeenCalledExactlyOnceWith('{"jsonrpc":"2.0","method":"initialized","params":{}}\n');
  });

  it('refuses to notify a closed or non-writable client', () => {
    for (const state of [
      { closed: true, writable: true },
      { closed: false, writable: false },
    ]) {
      const write = vi.fn();
      const client = {
        closed: state.closed,
        proc: { stdin: { writable: state.writable, write } },
      } as unknown as CodexAppClient;
      expect(() => CodexAppClient.prototype.notify.call(client, 'initialized')).toThrow('not running');
      expect(write).not.toHaveBeenCalled();
    }
  });
});
