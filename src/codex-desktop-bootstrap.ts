/**
 * Create the dedicated, empty native relay executor once, then release it.
 * Full access is requested only for the empty executor. Bootstrap starts no
 * model turn and leaves application settings and existing threads untouched.
 */
import { execFile as nodeExecFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { withCodexAppClient, type CodexAppClientOptions } from './codex-app-client.js';

export const DEFAULT_RELAY_EXECUTOR_TITLE = 'Native Relay (internal executor, do not open)';

export interface ResolveDesktopCodexBinOptions {
  codexBin?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  /** Test seams: discovery remains read-only and never scans WindowsApps. */
  execFile?: (file: string, args: readonly string[]) => Promise<string>;
  existsSync?: (file: string) => boolean;
  statSync?: (file: string) => { isFile(): boolean; mtimeMs: number };
  readdirSync?: (directory: string) => string[];
}

export interface DesktopBootstrapClient {
  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown>;
  notify(method: string, params?: unknown): void;
  on(event: 'notification', listener: (method: string, params: unknown) => void): this;
  off(event: 'notification', listener: (method: string, params: unknown) => void): this;
  close(): void;
}

export interface BootstrapDesktopExecutorOptions extends ResolveDesktopCodexBinOptions {
  codexHome?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** A short-lived app-server scope, injectable without starting a real process. */
  withClient?: <T>(options: CodexAppClientOptions, fn: (client: DesktopBootstrapClient) => Promise<T>) => Promise<T>;
}

export interface BootstrapDesktopExecutorResult {
  threadId: string;
  bin: string;
  /** Proven unloaded by thread/closed or a notLoaded unsubscribe result. */
  released: boolean;
}

const STORE_PACKAGES_KEY =
  'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';
const DEFAULT_TIMEOUT_MS = 30_000;
const RELEASE_WAIT_MS = 1_000;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function environmentValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  const key =
    platform === 'win32' ? Object.keys(env).find((entry) => entry.toLowerCase() === name.toLowerCase()) : name;
  return key ? text(env[key]) : undefined;
}

function execute(file: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    nodeExecFile(
      file,
      [...args],
      { windowsHide: true, timeout: file === 'powershell.exe' ? 10_000 : 5_000, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });
}

/** Numeric package versions, not lexical order (26.10 is newer than 26.9). */
function newestPackageFirst(left: string, right: string): number {
  const version = (value: string): number[] => {
    const match = /OpenAI\.Codex_(\d+(?:\.\d+)*)_/i.exec(value);
    return match ? match[1].split('.').map(Number) : [];
  };
  const a = version(left);
  const b = version(right);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (b[index] ?? 0) - (a[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return left.localeCompare(right);
}

/**
 * Locate an installed CLI without assuming the Store package version. Store
 * metadata is queried by its known package key, never by enumerating the
 * protected WindowsApps directory. Native binaries win over .cmd/.bat shims.
 */
export async function resolveDesktopCodexBin(options: ResolveDesktopCodexBinOptions = {}): Promise<string | undefined> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const exists = options.existsSync ?? fs.existsSync;
  const stat = options.statSync ?? fs.statSync;
  const readdir = options.readdirSync ?? ((directory: string) => fs.readdirSync(directory));
  const execFile = options.execFile ?? execute;
  const fileExists = (file: string): boolean => {
    try {
      return exists(file) && stat(file).isFile();
    } catch {
      return false;
    }
  };
  const pathEntries = (environmentValue(env, 'PATH', platform) ?? '')
    .split(platform === 'win32' ? ';' : ':')
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  const explicit =
    text(options.codexBin) ??
    environmentValue(env, 'CODEX_BIN', platform) ??
    environmentValue(env, 'CODEX_CLI_PATH', platform);
  if (explicit) {
    // Bare commands are authoritative and left to the process launcher. A path
    // override must exist, and never silently selects a different installation.
    if (!/[\\/]/.test(explicit)) return explicit;
    return fileExists(explicit) ? explicit : undefined;
  }

  if (platform === 'win32') {
    const packageBinary = (root: string): string | undefined => {
      for (const relative of ['app/resources/codex.exe', 'resources/codex.exe']) {
        const candidate = paths.join(root, relative);
        if (fileExists(candidate)) return candidate;
      }
      return undefined;
    };
    try {
      const output = await execFile('reg.exe', ['query', STORE_PACKAGES_KEY, '/f', 'OpenAI.Codex_', '/k']);
      const keys = output
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^HKEY_CURRENT_USER\\.*\\OpenAI\.Codex_\d+(?:\.\d+)*_[^\\]+$/i.test(line))
        .sort(newestPackageFirst);
      for (const key of keys) {
        try {
          const metadata = await execFile('reg.exe', ['query', key, '/v', 'PackageRootFolder']);
          const root = /^\s*PackageRootFolder\s+REG_(?:SZ|EXPAND_SZ)\s+(.+?)\s*$/im.exec(metadata)?.[1];
          if (!root) continue;
          const candidate = packageBinary(root.trim().replace(/^"(.*)"$/, '$1'));
          if (candidate) return candidate;
        } catch {
          // A stale package registration does not prevent reading another installed package.
        }
      }
    } catch {
      // Some installations expose package metadata only through Get-AppxPackage.
    }
    try {
      const output = await execFile('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -ExpandProperty InstallLocation',
      ]);
      for (const line of output.split(/\r?\n/)) {
        const root = line.trim();
        // Ignore headings, diagnostics and localized status lines.
        if (!/^[a-z]:[\\/]/i.test(root)) continue;
        const candidate = packageBinary(root);
        if (candidate) return candidate;
      }
    } catch {
      // Store installation is optional; normal local installs are considered below.
    }
  }

  const local: string[] = [];
  const add = (root: string | undefined, ...parts: string[]): void => {
    if (root) local.push(paths.join(root, ...parts));
  };
  const addVersioned = (root: string, entryPattern: RegExp, relative: string[]): void => {
    try {
      for (const entry of readdir(root)) {
        if (entryPattern.test(entry)) add(root, entry, ...relative);
      }
    } catch {
      // Missing local install directories are normal; no permissions are changed.
    }
  };
  if (platform === 'win32') {
    const localAppData = environmentValue(env, 'LOCALAPPDATA', platform) ?? paths.join(homeDir, 'AppData', 'Local');
    const appData = environmentValue(env, 'APPDATA', platform) ?? paths.join(homeDir, 'AppData', 'Roaming');
    addVersioned(paths.join(localAppData, 'OpenAI', 'Codex', 'bin'), /^[^\\/]+$/, ['codex.exe']);
    add(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe');
    for (const root of [paths.join(localAppData, 'Programs', 'Codex'), paths.join(localAppData, 'Codex')]) {
      add(root, 'resources', 'codex.exe');
      add(root, 'app', 'resources', 'codex.exe');
      addVersioned(root, /^app-[\d.]+$/i, ['resources', 'codex.exe']);
    }
    add(homeDir, '.local', 'bin', 'codex.exe');
    add(homeDir, '.cargo', 'bin', 'codex.exe');
    add(appData, 'npm', 'codex.cmd');
    add(environmentValue(env, 'ProgramFiles', platform), 'nodejs', 'codex.cmd');
  } else {
    if (platform === 'darwin') {
      add('/Applications', 'Codex.app', 'Contents', 'Resources', 'codex');
      add('/Applications', 'ChatGPT.app', 'Contents', 'Resources', 'codex');
      add(homeDir, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex');
    } else {
      add('/opt', 'Codex', 'resources', 'codex');
      add('/opt', 'codex', 'resources', 'codex');
    }
    add(homeDir, '.local', 'bin', 'codex');
    add(homeDir, '.cargo', 'bin', 'codex');
    add(homeDir, '.npm-global', 'bin', 'codex');
    add(homeDir, '.volta', 'bin', 'codex');
    add(homeDir, '.bun', 'bin', 'codex');
    add('/opt/homebrew', 'bin', 'codex');
    add('/usr/local', 'bin', 'codex');
    add('/usr', 'bin', 'codex');
  }
  const shims: string[] = [];
  const nativeLocal = local.filter((candidate) => {
    if (/\.(?:cmd|bat)$/i.test(candidate)) {
      shims.push(candidate);
      return false;
    }
    return fileExists(candidate);
  });
  nativeLocal.sort((left, right) => {
    try {
      return stat(right).mtimeMs - stat(left).mtimeMs;
    } catch {
      return 0;
    }
  });
  if (nativeLocal[0]) return nativeLocal[0];
  for (const directory of pathEntries) {
    for (const name of platform === 'win32' ? ['codex.exe', 'codex'] : ['codex']) {
      const candidate = paths.join(directory, name);
      if (fileExists(candidate)) return candidate;
    }
    if (platform === 'win32') shims.push(paths.join(directory, 'codex.cmd'), paths.join(directory, 'codex.bat'));
  }
  return shims.find(fileExists);
}

function threadIdFrom(value: unknown): string | undefined {
  if (!record(value)) return undefined;
  return (record(value.thread) ? text(value.thread.id) : undefined) ?? text(value.threadId) ?? text(value.id);
}

function abortError(): Error {
  const error = new Error('Codex Desktop executor bootstrap was aborted');
  error.name = 'AbortError';
  return Object.assign(error, { code: 'ABORTED' });
}

function checkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError();
}

/** Create an empty executor, name it best-effort, and unload it without any turn/start. */
export async function bootstrapDesktopExecutorThread(
  options: BootstrapDesktopExecutorOptions = {},
): Promise<BootstrapDesktopExecutorResult> {
  checkAborted(options.signal);
  const bin = await resolveDesktopCodexBin(options);
  checkAborted(options.signal);
  if (!bin) {
    throw new Error(
      'Cannot bootstrap Codex Desktop executor: no Codex executable found; set codexBin, CODEX_BIN or CODEX_CLI_PATH',
    );
  }
  const platform = options.platform ?? process.platform;
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const homeDir = options.homeDir ?? os.homedir();
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env ?? process.env)) {
    if (typeof value === 'string') env[key] = value;
  }
  env.CODEX_HOME = options.codexHome ?? environmentValue(env, 'CODEX_HOME', platform) ?? paths.join(homeDir, '.codex');
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const withClient = options.withClient ?? withCodexAppClient;
  // This is the last check before withClient may spawn the app-server.
  checkAborted(options.signal);
  return withClient({ bin, cwd: homeDir, env, startTimeoutMs: timeoutMs }, async (client) => {
    let startedThreadId: string | undefined;
    let threadId: string | undefined;
    const closedThreadIds = new Set<string>();
    let resolveClosed: (() => void) | undefined;
    let releaseTimer: ReturnType<typeof setTimeout> | undefined;
    let rejectAbort: (error: Error) => void = () => {};
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    const onNotification = (method: string, params: unknown): void => {
      if (method === 'thread/started') startedThreadId ??= threadIdFrom(params);
      if (method === 'thread/closed') {
        const id = threadIdFrom(params);
        if (id) closedThreadIds.add(id);
        if (id && id === threadId) resolveClosed?.();
      }
    };
    const onAbort = (): void => {
      client.close();
      rejectAbort(abortError());
    };
    client.on('notification', onNotification);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const create = async (): Promise<BootstrapDesktopExecutorResult> => {
      // Also handles an abort between process spawn and listener registration.
      if (options.signal?.aborted) {
        client.close();
        throw abortError();
      }
      client.notify('initialized', {});
      checkAborted(options.signal);
      const started = await client.request(
        'thread/start',
        { cwd: homeDir, approvalPolicy: 'never', sandbox: 'danger-full-access' },
        timeoutMs,
      );
      checkAborted(options.signal);
      threadId = threadIdFrom(started) ?? startedThreadId;
      if (!threadId) throw new Error('Cannot bootstrap Codex Desktop executor: thread/start returned no thread id');
      try {
        await client.request(
          'thread/name/set',
          { threadId, name: DEFAULT_RELAY_EXECUTOR_TITLE },
          timeoutMs > 0 ? Math.min(timeoutMs, 10_000) : 10_000,
        );
      } catch {
        // Naming is cosmetic, but cancellation must not be mistaken for success.
      }
      checkAborted(options.signal);
      let released = closedThreadIds.has(threadId);
      try {
        const result = await client.request(
          'thread/unsubscribe',
          { threadId },
          timeoutMs > 0 ? Math.min(timeoutMs, 5_000) : 5_000,
        );
        checkAborted(options.signal);
        released ||= record(result) && result.status === 'notLoaded';
        released ||= closedThreadIds.has(threadId);
        if (!released) {
          await new Promise<void>((resolve) => {
            resolveClosed = resolve;
            releaseTimer = setTimeout(resolve, Math.max(0, Math.min(timeoutMs, RELEASE_WAIT_MS)));
          });
          released = closedThreadIds.has(threadId);
        }
      } catch {
        // Older servers may lack unsubscribe; closing the scope still releases it.
        released ||= closedThreadIds.has(threadId);
      }
      checkAborted(options.signal);
      return { threadId, bin, released };
    };
    const task = create();
    void task.catch(() => {});
    try {
      return await Promise.race([task, aborted]);
    } finally {
      if (releaseTimer) clearTimeout(releaseTimer);
      resolveClosed?.();
      client.off('notification', onNotification);
      options.signal?.removeEventListener('abort', onAbort);
    }
  });
}
